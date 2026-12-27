/** Disk-backed buffer journal (plan.md §9 Q2, planm1.md §4).
 *  Atomic writes: exclusive temp + fsync + rename (+ best-effort dir fsync).
 *  rev is monotonic per key; DELETE leaves an in-memory tombstone so a stale
 *  in-flight PUT cannot resurrect deleted text (neon M1 review: missed risk).
 *  Tombstones are process-local: in-flight PUTs die with the process anyway.
 *  SINGLE-WRITER (ds R1-5): exactly one JournalStore per data dir per process —
 *  keyLocks are in-memory; cross-process mutual exclusion is NOT provided. */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { log } from "../shared/log";

export interface JournalKey {
  wid: string;
  windowId: string;
  path: string;
}

export interface JournalBase {
  mtimeMs: number;
  size: number;
  sha256: string | null;
}

export interface JournalEntry {
  key: JournalKey;
  path: string;
  base: JournalBase;
  text: string;
  cursor: unknown;
  scroll: unknown;
  rev: number;
  saved: boolean;
  updatedAt: number;
}

const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const ORPHAN_TMP_MAX_AGE_MS = 60 * 60 * 1000;
const PRUNE_RECENT_PROTECT_MS = 10 * 60 * 1000; // never prune entries touched in the last 10 min (first pass)
const SAFE_WINDOW_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const REV_JUMP_CAP = 4096; // glm G5: a runaway client rev must not lock the key forever
const CLOCK_SKEW_MS = 5 * 60 * 1000; // glm S3: future timestamps beyond this are corrupt

function errorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
// (isRecord retained for sweep()'s updatedAt probe)

function isJournalEntry(value: unknown): value is JournalEntry {
  if (!isRecord(value)) return false;
  const key = value["key"];
  const base = value["base"];
  if (!isRecord(key) || !isRecord(base)) return false;
  // glm S3: finite-but-wild timestamps (year 3000 / negative) distort prune order
  const now = Date.now();
  const updatedAt = value["updatedAt"];
  if (typeof updatedAt === "number" && (updatedAt < 0 || updatedAt > now + CLOCK_SKEW_MS)) return false;
  if (typeof base["mtimeMs"] === "number" && (base["mtimeMs"] < 0 || base["mtimeMs"] > now + CLOCK_SKEW_MS)) return false;
  return (
    typeof key["wid"] === "string" &&
    typeof key["windowId"] === "string" &&
    typeof key["path"] === "string" &&
    typeof value["path"] === "string" &&
    typeof base["mtimeMs"] === "number" &&
    Number.isFinite(base["mtimeMs"]) &&
    typeof base["size"] === "number" &&
    Number.isFinite(base["size"]) &&
    (typeof base["sha256"] === "string" || base["sha256"] === null) &&
    base["size"] >= 0 && // ds R1-8: negative size is corrupt input
    typeof value["text"] === "string" &&
    // ds R1-8 (partial): negative size is impossible from the UI → corrupt.
    // cursor/scroll stay opaque (client state — the store must not interpret
    // payloads; truly corrupt files land in the .corrupt path of list()).
    typeof value["rev"] === "number" &&
    Number.isInteger(value["rev"]) &&
    value["rev"] >= 0 &&
    typeof value["saved"] === "boolean" &&
    typeof value["updatedAt"] === "number" &&
    Number.isFinite(value["updatedAt"])
  );
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export class JournalStore {
  private readonly dir: string;
  private readonly maxTotalBytes: number;
  private readonly keyLocks = new Map<string, Promise<void>>();
  /** keyHash -> highest rev ever removed (neon missed-risk fix). */
  private readonly tombstones = new Map<string, number>();

  constructor(dir: string, maxTotalBytes: number = DEFAULT_MAX_TOTAL_BYTES) {
    this.dir = dir;
    this.maxTotalBytes = maxTotalBytes;
  }

  /** client windowId is untrusted — sanitize or hash it (neon BLOCKER). */
  private sanitizeWindowId(windowId: string): string {
    if (SAFE_WINDOW_ID_RE.test(windowId)) return windowId;
    return `w_${sha256Hex(windowId).slice(0, 32)}`;
  }

  private keyHash(key: JournalKey): string {
    return sha256Hex(`${key.wid}\u0000${key.windowId}\u0000${key.path}`);
  }

  private keyFile(key: JournalKey): string {
    return join(this.dir, this.sanitizeWindowId(key.windowId), `${this.keyHash(key)}.json`);
  }

  /** NOT re-entrant: nesting a call on the same lockKey deadlocks (ds R1-4).
   *  Current call paths never nest. A rejected predecessor does not poison the
   *  chain, and completed chains are dropped so the map cannot grow (ds R1-3). */
  private async withKeyLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(
      () => next,
      () => next, // ds R1-4: predecessor failure must not block followers
    );
    this.keyLocks.set(lockKey, chained);
    try {
      await prev.catch(() => {}); // its own finally already released
      return await fn();
    } finally {
      release();
      // ds R1-3: drop the finished chain unless someone chained onto it
      if (this.keyLocks.get(lockKey) === chained) this.keyLocks.delete(lockKey);
    }
  }

  private async readRevFromFile(filePath: string): Promise<{ exists: boolean; rev: number; corrupt?: boolean }> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (err: unknown) {
      if (errorCode(err) === "ENOENT") return { exists: false, rev: 0 };
      throw err;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isJournalEntry(parsed)) return { exists: true, rev: parsed.rev };
      log.warn(`[journal] invalid schema at ${filePath}`);
      return { exists: true, rev: 0, corrupt: true }; // glm S2: callers must not trust rev 0
    } catch (err: unknown) {
      log.warn(`[journal] corrupt JSON at ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return { exists: true, rev: 0, corrupt: true };
    }
  }

  /** Preserve unreadable content before it is overwritten/unlinked. MUST be
   *  called under the file's key lock (glm G1/S2). Falls back to a timestamped
   *  name when the plain .corrupt target already exists (glm G9). */
  private async preserveCorrupt(filePath: string): Promise<void> {
    const renamed = await fs
      .rename(filePath, `${filePath}.corrupt`)
      .then(() => true, () => false);
    if (!renamed) {
      await fs.rename(filePath, `${filePath}.corrupt-${Date.now().toString(36)}`).catch(() => {});
    }
  }

  private async currentRev(key: JournalKey, filePath: string): Promise<number> {
    const { rev } = await this.readRevFromFile(filePath);
    return Math.max(rev, this.tombstones.get(this.keyHash(key)) ?? 0);
  }

  private async unlinkIgnoreMissing(filePath: string): Promise<boolean> {
    try {
      await fs.unlink(filePath);
      return true;
    } catch (err: unknown) {
      if (errorCode(err) === "ENOENT") return false;
      throw err;
    }
  }

  private async atomicWriteJson(filePath: string, payload: string): Promise<void> {
    const parentDir = dirname(filePath);
    await fs.mkdir(parentDir, { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;

    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(tmpPath, "wx", 0o600);
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } catch (err: unknown) {
      if (handle !== undefined) {
        await handle.close().catch(() => {});
        handle = undefined;
      }
      await this.unlinkIgnoreMissing(tmpPath).catch(() => undefined);
      throw err;
    }
    try {
      await handle.close();
    } catch (err: unknown) {
      // ds R1-6: a failed close must not orphan the tmp file until sweep
      await this.unlinkIgnoreMissing(tmpPath).catch(() => undefined);
      throw err;
    }

    try {
      await fs.rename(tmpPath, filePath);
    } catch (err: unknown) {
      await this.unlinkIgnoreMissing(tmpPath).catch(() => undefined);
      throw err;
    }
    try {
      const dirHandle = await fs.open(parentDir, "r");
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      // Windows / some filesystems reject fsync on directory handles — best effort.
    }
  }

  async put(entry: JournalEntry): Promise<{ accepted: boolean; rev: number }> {
    const filePath = this.keyFile(entry.key);
    return this.withKeyLock(filePath, async () => {
      const existing = await this.readRevFromFile(filePath);
      if (existing.corrupt) {
        // glm S2: never overwrite unreadable content silently — preserve it
        await this.preserveCorrupt(filePath);
      }
      const existingRev = Math.max(existing.exists ? existing.rev : 0, this.tombstones.get(this.keyHash(entry.key)) ?? 0);
      if (!Number.isInteger(entry.rev) || entry.rev <= existingRev) {
        return { accepted: false, rev: existingRev };
      }
      if (entry.rev > existingRev + REV_JUMP_CAP) {
        // glm G5: a runaway/garbage rev would otherwise lock the key forever
        log.warn(`[journal] rev jump ${existingRev} -> ${entry.rev} rejected (cap ${REV_JUMP_CAP})`);
        return { accepted: false, rev: existingRev };
      }
      // path field is derived from the key — no divergence (neon NIT)
      const normalized: JournalEntry = { ...entry, path: entry.key.path };
      // glm G6: runtime validation at the store boundary — reject garbage early
      if (!isJournalEntry(normalized)) {
        return { accepted: false, rev: existingRev };
      }
      await this.atomicWriteJson(filePath, JSON.stringify(normalized));
      // ds R1-3: a durable file at a higher rev makes the tombstone redundant
      this.tombstones.delete(this.keyHash(entry.key));
      return { accepted: true, rev: normalized.rev };
    });
  }

  async list(windowId: string): Promise<JournalEntry[]> {
    const winDir = join(this.dir, this.sanitizeWindowId(windowId));
    const dirents = await fs.readdir(winDir, { withFileTypes: true }).catch((err: unknown) => {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    });
    const entries: JournalEntry[] = [];
    for (const dirent of dirents) {
      if (!dirent.isFile() || !dirent.name.endsWith(".json")) continue;
      const filePath = join(winDir, dirent.name);
      // glm G1: validate + isolate under the key lock — a queued put() writing
      // this very file between read and rename must not be renamed away
      await this.withKeyLock(filePath, async () => {
        let current: string;
        try {
          current = await fs.readFile(filePath, "utf8");
        } catch {
          return; // vanished (evicted/renamed concurrently) — nothing to keep
        }
        try {
          const parsed: unknown = JSON.parse(current);
          if (!isJournalEntry(parsed)) {
            // ds R1-7: preserve unrecoverable text for manual recovery
            log.warn(`[journal] invalid entry, preserving as .corrupt: ${filePath}`);
            await this.preserveCorrupt(filePath);
            return;
          }
          entries.push(parsed);
        } catch (err: unknown) {
          log.warn(`[journal] corrupt file, preserving as .corrupt ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
          await this.preserveCorrupt(filePath);
        }
      });
    }
    return entries;
  }

  async remove(key: JournalKey, rev: number): Promise<boolean> {
    const filePath = this.keyFile(key);
    return this.withKeyLock(filePath, async () => {
      const current = await this.readRevFromFile(filePath);
      if (!current.exists) {
        // glm G7: idempotent — if delete intent was already recorded, say so
        const tomb = this.tombstones.get(this.keyHash(key)) ?? 0;
        return tomb >= rev;
      }
      if (current.rev !== rev) {
        if (rev > current.rev) {
          // ds R1-2 (revised per glm): DELETE ahead of disk — its PUT is still
          // queued; record intent AND remove the stale file (everything <= rev
          // is deleted), or the queued PUT resurrects deleted text
          this.tombstones.set(this.keyHash(key), rev);
          if (current.corrupt) await this.preserveCorrupt(filePath);
          else await this.unlinkIgnoreMissing(filePath);
          return true;
        }
        return false; // stale DELETE — never touch newer text
      }
      const removed = await this.unlinkIgnoreMissing(filePath);
      if (removed) this.tombstones.set(this.keyHash(key), rev);
      return removed;
    });
  }

  async peekRev(key: JournalKey): Promise<number> {
    return this.currentRev(key, this.keyFile(key));
  }

  async sweep(): Promise<void> {
    const topEntries = await fs.readdir(this.dir, { withFileTypes: true }).catch((err: unknown) => {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    });

    const now = Date.now();
    const journalFiles: Array<{ filePath: string; size: number; mtimeMs: number; updatedAt: number }> = [];
    let totalBytes = 0;
    // glm G8: updatedAt probing reads whole files — only pay for it when the
    // cap is actually exceeded (the common under-cap case stays stat-only).

    const inspectFile = async (filePath: string, name: string): Promise<void> => {
      if (name.includes(".tmp-")) {
        try {
          const st = await fs.stat(filePath);
          if (now - st.mtimeMs >= ORPHAN_TMP_MAX_AGE_MS) await this.unlinkIgnoreMissing(filePath);
        } catch (err: unknown) {
          if (errorCode(err) !== "ENOENT") {
            log.warn(`[journal] tmp sweep failed ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return;
      }
      // glm G2: .corrupt isolates must count toward the cap and stay evictable
      if (!name.endsWith(".json") && !name.includes(".corrupt")) return;
      let size: number;
      let mtimeMs: number;
      try {
        const st = await fs.stat(filePath);
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch (err: unknown) {
        if (errorCode(err) !== "ENOENT") {
          log.warn(`[journal] stat failed ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      journalFiles.push({ filePath, size, mtimeMs, updatedAt: mtimeMs });
      totalBytes += size;
    };

    const probeUpdatedAt = async (filePath: string): Promise<number> => {
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
        if (isRecord(parsed) && typeof parsed["updatedAt"] === "number" && Number.isFinite(parsed["updatedAt"])) {
          return parsed["updatedAt"];
        }
      } catch {
        // corrupt/isolated file — fall back to mtime
      }
      return -1; // sentinel: keep mtime
    };

    for (const top of topEntries) {
      const topPath = join(this.dir, top.name);
      if (top.isFile()) {
        await inspectFile(topPath, top.name);
        continue;
      }
      if (!top.isDirectory()) continue;
      const subEntries = await fs.readdir(topPath, { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.isFile()) await inspectFile(join(topPath, sub.name), sub.name);
      }
    }
    if (totalBytes <= this.maxTotalBytes) return;

    // over cap — now pay for the updatedAt probes (glm G8)
    for (const item of journalFiles) {
      const probed = await probeUpdatedAt(item.filePath);
      if (probed >= 0) item.updatedAt = probed;
    }
    journalFiles.sort((a, b) => (a.updatedAt !== b.updatedAt ? a.updatedAt - b.updatedAt : a.filePath < b.filePath ? -1 : 1));
    // pass 1: protect recently touched entries (active windows)
    for (const item of journalFiles) {
      if (totalBytes <= this.maxTotalBytes) break;
      if (now - item.updatedAt < PRUNE_RECENT_PROTECT_MS) continue;
      if (await this.evictFile(item)) totalBytes -= item.size;
    }
    // pass 2: still over cap — prune regardless of recency
    for (const item of journalFiles) {
      if (totalBytes <= this.maxTotalBytes) break;
      if (await this.evictFile(item)) totalBytes -= item.size;
    }
  }

  /** ds R1-1: eviction must not race a live put() — unlink under the key lock,
   *  only if the file was not replaced since the sweep stat, and tombstone the
   *  evicted rev so a stale in-flight PUT cannot resurrect the text. */
  private async evictFile(item: { filePath: string; size: number; mtimeMs: number }): Promise<boolean> {
    return this.withKeyLock(item.filePath, async () => {
      let mtime: number;
      try {
        mtime = (await fs.stat(item.filePath)).mtimeMs;
      } catch (err: unknown) {
        if (errorCode(err) === "ENOENT") return false; // already gone (pass 1)
        throw err;
      }
      if (mtime !== item.mtimeMs) return false; // replaced since stat — keep it
      const rev = await this.readRevFromFile(item.filePath);
      const removed = await this.unlinkIgnoreMissing(item.filePath);
      if (removed && rev.exists) {
        // the filename IS `${keyHash}.json` (keyFile) — tombstone at its rev
        const hash = basename(item.filePath).replace(/\.json$/, "");
        const prevTomb = this.tombstones.get(hash) ?? 0;
        if (rev.rev > prevTomb) this.tombstones.set(hash, rev.rev);
      }
      return removed;
    });
  }
}
