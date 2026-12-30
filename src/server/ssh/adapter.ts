import { randomBytes } from "node:crypto";
import { posix as posixPath } from "node:path";
import type { FileEntry, FileStat, WatchEvent, WorkspaceAdapter } from "../../workspace/types";
import { AppError } from "../../shared/errors";
import type { SftpLike } from "./manager";

const MAX_READ_BYTES = 30 * 1024 * 1024;
const LIST_CONCURRENCY = 16;
const MAX_SEEN_CACHE = 1024;

interface SftpCaps {
  posixRename: boolean;
  fsync: boolean;
}

interface SeenStat {
  mtimeSec: number;
  size: number;
}

export interface SftpAdapterDeps {
  getSftp: () => Promise<SftpLike>;
  hostId: string;
  now?: (() => number) | undefined;
  root?: string | undefined;
}

function stripAbsolutePaths(message: string, root: string): string {
  let cleaned = message;
  if (root && root !== "/") {
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(`(^|[\\s("':=,[\\]{}<>])${escaped}/`, "g"), "$1");
    cleaned = cleaned.replace(
      new RegExp(`(^|[\\s("':=,[\\]{}<>])${escaped}(?=$|[\\s)"'\\]{}<>,;])`, "g"),
      "$1.",
    );
  }
  cleaned = cleaned.replace(/(^|[\s("':=,[\]{}<>])\/[^\s)"'[\]{}<>,;]*/g, "$1<remote>");
  return cleaned.trim() || "Remote operation failed";
}

function getErrCode(err: unknown): number | string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "number" || typeof code === "string") return code;
  }  return undefined;
}

const isNotFound = (err: unknown): boolean => {
  const c = getErrCode(err);
  return c === 2 || c === "ENOENT";
};const isAlreadyExists = (err: unknown): boolean => {
  const c = getErrCode(err);
  return c === 11 || c === "EEXIST";
};

const isAccessDenied = (err: unknown): boolean => {
  const c = getErrCode(err);
  return c === 3 || c === "EACCES" || c === "EPERM";
};

function assertSafePathSyntax(raw: string): void {
  if (!raw || raw.includes("\\") || raw.includes("\0")) {
    throw new RemoteError("invalid-path", 400, "Invalid remote path");
  }
  if (raw.split("/").some((seg) => seg === "..")) {
    throw new RemoteError("invalid-path", 400, "Path traversal segments are not allowed");
  }
}

/** Remote SFTP error with HTTP status mapping and sanitized message (no absolute remote paths). */
export class RemoteError extends Error {  readonly code: string;
  readonly http: number;
  readonly msg: string;

  constructor(code: string, http: number, msg: string) {
    const safe = stripAbsolutePaths(msg, "");
    super(safe);
    this.name = "RemoteError";
    this.code = code;
    this.http = http;
    this.msg = safe;
  }
}

/** SFTP-backed WorkspaceAdapter with D4/D5 atomic save ladder and defensive path checks. */
export class SftpWorkspaceAdapter implements WorkspaceAdapter {
  readonly hostId: string;
  private readonly getSftp: () => Promise<SftpLike>;
  private readonly now: () => number;
  private readonly root: string;
  private readonly capsByConn = new WeakMap<SftpLike, SftpCaps>();
  private readonly lastSeen = new Map<string, SeenStat>();
  /** (contract alignment) set by the last write() when the ladder fell to a
   *  non-atomic rung — routes.ts reads + clears it for the save response. */
  lastWriteNonAtomic = false;

  constructor(deps: SftpAdapterDeps) {
    this.getSftp = deps.getSftp;
    this.hostId = deps.hostId;
    this.now = deps.now ?? Date.now;
    if (deps.root) {
      assertSafePathSyntax(deps.root);
      const norm = posixPath.normalize(deps.root);
      this.root = norm === "/" ? "/" : norm.replace(/\/+$/, "");
    } else {      this.root = "";
    }
  }

  /** Lists directory entries via lstat (never following symlinks), concurrency capped at 16. */
  async list(p: string): Promise<FileEntry[]> {
    const target = this.validatePath(p);
    const sftp = await this.getSftp();
    try {
      const raw = (await sftp.readdir(target)) as Array<{ filename: string }>;
      const filtered = raw.filter(
        (e) => e.filename !== "" && e.filename !== "." && e.filename !== ".." && !/[\\/\0]/.test(e.filename),
      );
      const results: FileEntry[] = [];
      for (let i = 0; i < filtered.length; i += LIST_CONCURRENCY) {
        const chunk = filtered.slice(i, i + LIST_CONCURRENCY);
        const batch = await Promise.all(
          chunk.map(async (item): Promise<FileEntry | null> => {
            try {
              const st = await sftp.lstat(posixPath.join(target, item.filename));
              // (contract alignment) FileEntry.kind has no "symlink" — the
              // local adapter classifies by the TARGET; follow with stat,
              // fallback "file" when the link dangles
              let kind: FileEntry["kind"] = "file";
              if (!st.isSymbolicLink()) {
                kind = st.isDirectory() ? "directory" : "file";
              } else {
                try {
                  const tstat = await sftp.stat(posixPath.join(target, item.filename));
                  kind = tstat.isDirectory() ? "directory" : "file";
                } catch {
                  kind = "file"; // dangling symlink
                }
              }
              return { name: item.filename, kind, size: st.size, mtimeMs: st.mtime };
            } catch (err) {
              if (isNotFound(err)) return null;
              throw err;
            }
          }),
        );
        for (const entry of batch) {
          if (entry !== null) results.push(entry);
        }
      }
      return results;
    } catch (err) {
      throw this.toRemoteError(err, "list-failed", 500, target);
    }
  }

  /** Reads a remote file after stat size <= 30MB check; returns an isolated Uint8Array. */
  async read(p: string): Promise<Uint8Array> {
    const target = this.validatePath(p);
    const sftp = await this.getSftp();
    try {
      // (critique F1) lstat + symlink refusal — read() must never follow a
      // symlink out of the workspace root
      const st = await sftp.lstat(target);
      if (st.isSymbolicLink()) {
        throw new RemoteError("symlink-target", 403, `Refusing to read symlink: ${this.relLabel(target)}`);
      }
      if (st.size > MAX_READ_BYTES) {
        throw new RemoteError("too-large", 413, `File exceeds 30MB limit: ${this.relLabel(target)}`);
      }
      // (critique F2) readFile has no bound — a file that grows between the
      // stat and the read would OOM. Open a handle, read at most MAX+1, abort
      // if anything beyond MAX arrived.
      const fh = await sftp.open(target, "r");
      try {
        const out = Buffer.allocUnsafe(Math.min(st.size, MAX_READ_BYTES));
        let read = 0;
        while (read < out.byteLength) {
          const { bytesRead } = await fh.read(out, read, out.byteLength - read, read);
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        if (read > MAX_READ_BYTES) {
          throw new RemoteError("too-large", 413, `File exceeds 30MB limit: ${this.relLabel(target)}`);
        }
        const finalStat = await fh.fstat();
        const finalSize = finalStat.size;
        if (finalSize > MAX_READ_BYTES) {
          throw new RemoteError("too-large", 413, `File exceeds 30MB limit: ${this.relLabel(target)}`);
        }
        this.recordSeen(target, finalStat.mtime, read, true);
        return new Uint8Array(out.subarray(0, read));
      } finally {
        await fh.close().catch(() => {});
      }
    } catch (err) {
      throw this.toRemoteError(err, "read-failed", 500, target);
    }
  }

  /**   * D4/D5 save ladder: symlink/dir guard -> conflict check (1s mtime + size) -> sibling temp ->
   * optional fsync -> (a) posix-rename, (b) plain rename if absent, (c) rename-over-existing,
   * (d) unlink+rename (nonAtomic), (e) in-place writeFile (nonAtomic).
   * Note: promisified SftpLike.writeFile resolves on stream 'close'.
   */
  async write(p: string, data: Uint8Array, expectedMtimeMs?: number): Promise<FileStat> {
    const target = this.validatePath(p);
    try {
      return await this.writeInner(target, data, expectedMtimeMs);
    } catch (err) {
      // (critique F5) pre-try errors (getSftp/lstat) must map through
      // RemoteError like everything else — no raw ssh2 paths leak
      if (err instanceof RemoteError) throw err;
      throw this.toRemoteError(err, "write-failed", 500, target);
    }
  }

  private async writeInner(
    target: string,
    data: Uint8Array,
    expectedMtimeMs?: number,
  ): Promise<FileStat> {
    const sftp = await this.getSftp();
    const existing = await this.lstatOrNull(sftp, target);
    if (existing?.isSymbolicLink()) {
      throw new RemoteError("symlink-target", 409, `Refusing to write symlink: ${this.relLabel(target)}`);
    }
    if (existing?.isDirectory()) {
      throw new RemoteError("is-directory", 400, `Cannot write directory: ${this.relLabel(target)}`);
    }
    if (expectedMtimeMs !== undefined) {
      if (!existing) {
        throw new RemoteError("conflict", 409, `File missing on conflict check: ${this.relLabel(target)}`);
      }
      // (critique F3) conflict = open-time base vs CURRENT remote stat ONLY
      // (1s mtime resolution — never compare client/server clocks); the
      // lastSeen cache is advisory, never the conflict source
      const expectedSec = Math.floor(expectedMtimeMs / 1000);
      if (Math.floor(existing.mtime / 1000) !== expectedSec) {
        throw new RemoteError("conflict", 409, `Remote modification conflict: ${this.relLabel(target)}`);
      }
    }

    // (critique F5) 64-bit random suffix — 3 bytes collides under concurrency
    const tempPath = posixPath.join(
      posixPath.dirname(target),
      `.wstmp-${this.now()}-${randomBytes(8).toString("hex")}`,
    );
    const payload = Buffer.allocUnsafe(data.byteLength);
    payload.set(data);
    const caps = this.getCaps(sftp);
    const targetExists = existing !== null;
    let tempConsumed = false;
    let nonAtomic = false;

    try {      // Promisified writeFile resolves on stream 'close'; follow with fsync when supported.
      await sftp.writeFile(tempPath, payload);
      if (caps.fsync && typeof sftp.ext_openssh_fsync === "function") {
        try {
          await sftp.ext_openssh_fsync(tempPath);
        } catch {
          caps.fsync = false;
        }
      }

      // (critique F3) TOCTOU guard: re-lstat the target IMMEDIATELY before the
      // ladder commits — the prologue lstat may be arbitrarily stale
      const fresh = await this.lstatOrNull(sftp, target);
      if (fresh?.isSymbolicLink()) {
        throw new RemoteError("symlink-target", 409, `Refusing to write symlink: ${this.relLabel(target)}`);
      }
      if (expectedMtimeMs !== undefined && fresh) {
        if (Math.floor(fresh.mtime / 1000) !== Math.floor(expectedMtimeMs / 1000)) {
          throw new RemoteError("conflict", 409, `Remote modification conflict: ${this.relLabel(target)}`);
        }
      }
      let committed = false;
      // (a) posix-rename if capability probed/available
      if (caps.posixRename && typeof sftp.ext_openssh_rename === "function") {
        try {
          await sftp.ext_openssh_rename(tempPath, target);          committed = true;
          tempConsumed = true;
        } catch {
          caps.posixRename = false;
        }
      }

      // (b) plain rename when target is absent
      if (!committed && !targetExists) {
        try {
          await sftp.rename(tempPath, target);
          committed = true;
          tempConsumed = true;
        } catch {
          // fall through to (e)
        }
      }

      // (c) rename-over-existing when (a) unsupported and target exists
      if (!committed && targetExists) {
        try {
          await sftp.rename(tempPath, target);
          committed = true;
          tempConsumed = true;
        } catch {
          // (d) unlink target + rename (missing-file window -> nonAtomic: true)
          try {
            await sftp.unlink(target);
            await sftp.rename(tempPath, target);
            committed = true;
            tempConsumed = true;
            nonAtomic = true;
          } catch {
            // fall through to (e)
          }
        }
      }

      // (e) in-place writeFile as last resort (nonAtomic: true)
      if (!committed) {
        const current = await this.lstatOrNull(sftp, target);
        if (current?.isSymbolicLink()) {
          throw new RemoteError("symlink-target", 409, `Refusing to write symlink: ${this.relLabel(target)}`);
        }        await sftp.writeFile(target, payload);
        nonAtomic = true;
      }

      const finalStat = await sftp.lstat(target);
      this.recordSeen(target, finalStat.mtime, finalStat.size, true);
      // (contract alignment) the real FileStat is {kind,size,mtimeMs} — the
      // nonAtomic caveat surfaces via the log + the save response note channel
      // (routes.ts reads the adapter's lastWriteNonAtomic flag)
      if (nonAtomic) this.lastWriteNonAtomic = true;
      return { kind: "file", size: finalStat.size, mtimeMs: finalStat.mtime };
    } catch (err) {
      throw this.toRemoteError(err, "write-failed", 500, target);
    } finally {
      if (!tempConsumed) await this.cleanupTemp(sftp, tempPath);
    }
  }

  /** (contract alignment) the real stat() THROWS not_found on missing (like the
   *  local adapter) — the lstatOrNull helper stays for the internal ladder. */
  async stat(p: string): Promise<FileStat> {
    const target = this.validatePath(p);
    const sftp = await this.getSftp();
    const st = await this.lstatOrNull(sftp, target);
    if (!st) throw AppError.notFound(`not found: ${this.relLabel(target)}`);
    const isSymlink = st.isSymbolicLink();
    if (isSymlink) throw AppError.notFound(`not found: ${this.relLabel(target)}`);
    const isDir = st.isDirectory();
    if (!isDir) this.recordSeen(target, st.mtime, st.size, false);
    return { kind: isDir ? "directory" : "file", size: st.size, mtimeMs: st.mtime };
  }

  /** Creates a directory; tolerates EEXIST. */
  async mkdir(p: string): Promise<void> {
    const target = this.validatePath(p);
    const sftp = await this.getSftp();
    try {
      await sftp.mkdir(target);    } catch (err) {
      if (isAlreadyExists(err)) return;
      if (getErrCode(err) === 4) {
        const st = await this.lstatOrNull(sftp, target);
        if (st && !st.isSymbolicLink() && st.isDirectory()) return;
      }
      throw this.toRemoteError(err, "mkdir-failed", 500, target);
    }
  }

  /** Renames a path with no-clobber enforcement (409 if destination exists). */
  async rename(a: string, b: string): Promise<void> {
    const src = this.validatePath(a);
    const dst = this.validatePath(b);
    const sftp = await this.getSftp();
    const dstStat = await this.lstatOrNull(sftp, dst);
    if (dstStat !== null) {
      throw new RemoteError("exists", 409, `Target already exists: ${this.relLabel(dst)}`);
    }
    try {      await sftp.rename(src, dst);
      const prev = this.lastSeen.get(src);
      this.lastSeen.delete(src);
      if (prev) this.lastSeen.set(dst, prev);
    } catch (err) {
      throw this.toRemoteError(err, "rename-failed", 500, dst);
    }
  }

  /** Idempotently deletes a file/symlink (unlink) or directory (rmdir); ENOENT tolerated. */
  async delete(p: string): Promise<void> {
    const target = this.validatePath(p);
    const sftp = await this.getSftp();
    const st = await this.lstatOrNull(sftp, target);
    if (!st) return;
    try {
      if (!st.isSymbolicLink() && st.isDirectory()) {
        await sftp.rmdir(target);
      } else {
        await sftp.unlink(target);
      }
      this.lastSeen.delete(target);
    } catch (err) {
      if (isNotFound(err)) return;
      throw this.toRemoteError(err, "delete-failed", 500, target);
    }
  }

  /** remote watch = manual refresh (M4b adds push) — Promise<unsubscribe> per
   *  the real contract; the unsubscribe is a no-op */
  async watch(_p: string, _cb: (e: WatchEvent) => void): Promise<() => void> {
    return () => {};
  }

  private getCaps(sftp: SftpLike): SftpCaps {
    let caps = this.capsByConn.get(sftp);
    if (!caps) {
      caps = {
        posixRename: typeof sftp.ext_openssh_rename === "function",
        fsync: typeof sftp.ext_openssh_fsync === "function",
      };
      this.capsByConn.set(sftp, caps);
    }
    return caps;
  }

  private async lstatOrNull(sftp: SftpLike, target: string) {
    try {
      return await sftp.lstat(target);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw this.toRemoteError(err, "stat-failed", 500, target);
    }
  }

  private async cleanupTemp(sftp: SftpLike, tempPath: string): Promise<void> {
    try {
      await sftp.unlink(tempPath);
    } catch {
      // ENOENT and secondary cleanup errors tolerated on unwind
    }  }

  private validatePath(raw: string): string {
    assertSafePathSyntax(raw);    const normalized = posixPath.normalize(raw);
    if (this.root) {
      if (!normalized.startsWith("/")) {
        return posixPath.join(this.root, normalized);
      }
      if (this.root !== "/" && normalized !== this.root && !normalized.startsWith(`${this.root}/`)) {
        throw new RemoteError("invalid-path", 400, "Path escapes workspace root");
      }
    }    return normalized;
  }

  private relLabel(p: string): string {
    if (this.root) {
      if (p === this.root) return ".";
      if (this.root === "/") return p.replace(/^\/+/, "") || ".";
      if (p.startsWith(`${this.root}/`)) return p.slice(this.root.length + 1) || ".";
    }
    if (p.startsWith("/")) return posixPath.basename(p) || ".";
    return p || ".";
  }

  private recordSeen(target: string, mtimeMs: number, size: number, overwriteSameSec: boolean): void {
    const mtimeSec = Math.floor(mtimeMs / 1000);
    const existing = this.lastSeen.get(target);
    if (existing && !overwriteSameSec && existing.mtimeSec === mtimeSec) return;
    if (this.lastSeen.size >= MAX_SEEN_CACHE && !existing) {
      const oldest = this.lastSeen.keys().next().value;
      if (oldest !== undefined) this.lastSeen.delete(oldest);
    }
    this.lastSeen.set(target, { mtimeSec, size });
  }

  private toRemoteError(err: unknown, fallbackCode: string, fallbackHttp: number, target: string): RemoteError {
    if (err instanceof RemoteError) return err;
    const label = this.relLabel(target);
    if (isNotFound(err)) return new RemoteError("not-found", 404, `Not found: ${label}`);
    if (isAccessDenied(err)) return new RemoteError("forbidden", 403, `Permission denied: ${label}`);
    if (isAlreadyExists(err)) return new RemoteError("exists", 409, `Already exists: ${label}`);
    const rawMsg = err instanceof Error ? err.message : "Remote SFTP error";
    return new RemoteError(fallbackCode, fallbackHttp, stripAbsolutePaths(rawMsg, this.root));
  }
}