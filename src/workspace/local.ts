/** Local filesystem WorkspaceAdapter (M0). Whole-file model per plan.md D3/§9.
 *  Save = exclusive temp file ("wx") + rename in the SAME directory, per-path
 *  write mutex + pre-rename mtime re-check; reads are fd-anchored with a hard
 *  byte bound. Hardened per neon core-review 2026-12-27 (TOCTOU, dangling
 *  symlinks, root protection, temp-file hygiene, error mapping). */
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { AppError } from "../shared/errors";
import { LIMITS } from "../shared/limits";
import { log } from "../shared/log";
import { createContainment, resolveContained, type ContainmentPolicy } from "./containment";
import type { FileEntry, FileStat, WatchEvent, WorkspaceAdapter } from "./types";
import { WorkspaceWatcher } from "./watch";

const MTIME_EPS_MS = 2;
const TEMP_RE = /\.wstmp-\d+-[0-9a-z]+-[0-9a-f]+$/;

function mapFsError(e: unknown, rel: string): AppError {
  if (e instanceof AppError) return e;
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return AppError.notFound(`"${rel}" not found`);
  if (code === "EACCES" || code === "EPERM") return AppError.forbidden(`access denied: "${rel}"`);
  if (code === "EISDIR") return AppError.badRequest(`"${rel}" is a directory`);
  if (code === "ENOTDIR") return AppError.badRequest(`not a directory: "${rel}"`);
  if (code === "EEXIST") return AppError.conflict(`already exists: "${rel}"`);
  if (code === "ENOTEMPTY") return AppError.conflict(`directory not empty: "${rel}"`);
  if (code === "ELOOP" || code === "ENAMETOOLONG" || code === "EINVAL") {
    return AppError.badRequest(`invalid path: "${rel}" (${code ?? "error"})`);
  }
  if (code === "ENOSPC") return AppError.internal("disk full");
  // never leak absolute host paths in unmapped errors
  return AppError.internal(`filesystem error (${code ?? "unknown"})`);
}

export class LocalWorkspace implements WorkspaceAdapter {
  readonly policy: ContainmentPolicy;
  #watcher: WorkspaceWatcher | null = null;
  /** in-process per-resolved-path write mutex (neon G2-1: serialize writers). */
  #writeLocks = new Map<string, Promise<void>>();

  constructor(rootAbs: string) {
    this.policy = createContainment(rootAbs);
  }

  async list(rel: string): Promise<FileEntry[]> {
    const dir = await resolveContained(this.policy, rel);
    const dirents = await fsp.readdir(dir, { withFileTypes: true }).catch((e: unknown) => {
      throw mapFsError(e, rel);
    });
    const visible = dirents.filter((d) => !TEMP_RE.test(d.name)); // hide in-flight temps
    visible.sort((a, b) =>
      a.isDirectory() === b.isDirectory()
        ? a.name.localeCompare(b.name)
        : a.isDirectory()
          ? -1
          : 1,
    );
    const capped = visible.slice(0, LIMITS.maxListEntries);
    return Promise.all(
      capped.map(async (d): Promise<FileEntry> => {
        const full = path.join(dir, d.name);
        try {
          if (d.isSymbolicLink()) {
            // classify through the target; containment is enforced on ACCESS
            const st = await fsp.stat(full).catch(() => null);
            return {
              name: d.name,
              kind: st !== null && st.isDirectory() ? "directory" : "file",
              size: st?.size ?? 0,
              mtimeMs: st?.mtimeMs ?? 0,
            };
          }
          const st = await fsp.lstat(full);
          return {
            name: d.name,
            kind: d.isDirectory() ? "directory" : "file",
            size: st.size,
            mtimeMs: st.mtimeMs,
          };
        } catch {
          return { name: d.name, kind: "file", size: 0, mtimeMs: 0 };
        }
      }),
    );
  }

  /** fd-anchored read: O_NOFOLLOW (where supported), regular files only, hard
   *  byte bound — no unbounded readFile after a stat (neon G2-3). */
  async read(rel: string): Promise<Uint8Array> {
    const p = await resolveContained(this.policy, rel);
    let fh: FileHandle;
    try {
      fh = await fsp.open(p, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (e) {
      throw mapFsError(e, rel);
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw AppError.badRequest(`"${rel}" is not a regular file`);
      if (st.size > LIMITS.fileReadBytes) {
        throw AppError.tooLarge(`file is ${st.size}B (cap ${LIMITS.fileReadBytes}B)`);
      }
      const len = Math.min(st.size, LIMITS.fileReadBytes) + 1; // +1 detects growth
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      if (bytesRead > LIMITS.fileReadBytes) {
        throw AppError.tooLarge(`file grew past ${LIMITS.fileReadBytes}B while reading`);
      }
      const out = buf.subarray(0, bytesRead);
      if (out.includes(0)) throw AppError.unsupportedMedia();
      return new Uint8Array(out);
    } finally {
      await fh.close().catch(() => {});
    }
  }

  async write(rel: string, data: Uint8Array, expectedMtimeMs?: number): Promise<FileStat> {
    if (rel === "") throw AppError.badRequest("cannot modify the workspace root");
    const p = await resolveContained(this.policy, rel);

    // per-path mutex: two writers with the same base must not silently clobber
    const tail = this.#writeLocks.get(p) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    this.#writeLocks.set(p, tail.then(() => gate));
    await tail.catch(() => {});
    try {
      return await this.#writeLocked(p, rel, data, expectedMtimeMs);
    } finally {
      release();
    }
  }

  async #writeLocked(
    p: string,
    rel: string,
    data: Uint8Array,
    expectedMtimeMs?: number,
  ): Promise<FileStat> {
    let existing: Awaited<ReturnType<typeof fsp.stat>> | null = null;
    try {
      existing = await fsp.stat(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw mapFsError(e, rel);
    }
    if (existing !== null && existing.isDirectory()) {
      throw AppError.badRequest(`"${rel}" is a directory`);
    }
    if (expectedMtimeMs !== undefined) {
      if (existing === null) {
        throw AppError.conflict(`"${rel}" does not exist (base mtime given)`);
      }
      if (Math.abs(existing.mtimeMs - expectedMtimeMs) > MTIME_EPS_MS) {
        throw AppError.conflict(
          `mtime drift on "${rel}": base ${expectedMtimeMs}, disk ${existing.mtimeMs}`,
        );
      }
    }
    if (data.byteLength > LIMITS.fileReadBytes) {
      throw AppError.tooLarge(`payload exceeds ${LIMITS.fileReadBytes}B`);
    }
    // temp in the SAME directory (rename stays on one volume); "wx" = exclusive
    // create — never follows a pre-existing temp symlink (neon G2-2)
    const tmp = `${p}.wstmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
    let fh: FileHandle | null = null;
    try {
      fh = await fsp.open(tmp, "wx");
      await fh.writeFile(data);
      if (expectedMtimeMs !== undefined) {
        // re-check immediately before commit (concurrent writer may have won)
        const cur = await fsp.stat(p).catch(() => null);
        if (cur === null || Math.abs(cur.mtimeMs - expectedMtimeMs) > MTIME_EPS_MS) {
          throw AppError.conflict(
            `mtime drift on "${rel}" just before rename (concurrent modification)`,
          );
        }
      }
      await fh.close();
      fh = null;
      await fsp.rename(tmp, p);
    } catch (e) {
      if (fh !== null) await fh.close().catch(() => {});
      await fsp.unlink(tmp).catch(() => {});
      throw mapFsError(e, rel);
    }
    const st = await fsp.stat(p).catch((e) => {
      throw mapFsError(e, rel);
    });
    return { kind: "file", size: st.size, mtimeMs: st.mtimeMs };
  }

  async stat(rel: string): Promise<FileStat> {
    const p = await resolveContained(this.policy, rel);
    const st = await fsp.lstat(p).catch((e) => {
      throw mapFsError(e, rel);
    });
    if (st.isSymbolicLink()) {
      const real = await fsp.stat(p).catch(() => null);
      return {
        kind: real !== null && real.isDirectory() ? "directory" : "file",
        size: real?.size ?? st.size,
        mtimeMs: real?.mtimeMs ?? st.mtimeMs,
      };
    }
    return { kind: st.isDirectory() ? "directory" : "file", size: st.size, mtimeMs: st.mtimeMs };
  }

  async mkdir(rel: string): Promise<void> {
    if (rel === "") return; // root exists by definition
    const p = await resolveContained(this.policy, rel);
    await fsp.mkdir(p, { recursive: true }).catch((e) => {
      throw mapFsError(e, rel);
    });
  }

  async rename(from: string, to: string): Promise<void> {
    if (from === "" || to === "") throw AppError.badRequest("cannot move the workspace root");
    const src = await resolveContained(this.policy, from);
    const dst = await resolveContained(this.policy, to);
    const dstSt = await fsp.lstat(dst).catch(() => null);
    if (dstSt !== null) throw AppError.conflict(`target exists: "${to}"`);
    try {
      await fsp.rename(src, dst);
    } catch (e) {
      throw mapFsError(e, `${from} -> ${to}`);
    }
  }

  async delete(rel: string): Promise<void> {
    if (rel === "") throw AppError.badRequest("cannot delete the workspace root");
    const p = await resolveContained(this.policy, rel);
    // lstat: a symlink is unlinked itself (dangling links stay deletable)
    const st = await fsp.lstat(p).catch((e) => {
      throw mapFsError(e, rel);
    });
    if (st.isSymbolicLink()) {
      await fsp.unlink(p).catch((e) => {
        throw mapFsError(e, rel);
      });
      return;
    }
    if (st.isDirectory()) {
      await fsp.rmdir(p).catch((e) => {
        throw mapFsError(e, rel);
      });
      return;
    }
    await fsp.unlink(p).catch((e) => {
      throw mapFsError(e, rel);
    });
  }

  async watch(rel: string, fn: (e: WatchEvent) => void): Promise<() => void> {
    this.#watcher ??= new WorkspaceWatcher();
    return this.#watcher.watch(this.policy, rel, fn);
  }

  dispose(): void {
    this.#watcher?.dispose();
    this.#watcher = null;
  }
}
