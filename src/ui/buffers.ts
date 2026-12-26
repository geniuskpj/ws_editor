/** Buffer manager over ONE EditorView (plan.md §9 Q3, §12): hot set with a
 *  byte-budget LRU, size-scaled journal writes with a max-wait ceiling, dirty
 *  buffers evicted only after the journal entry is persisted.
 *  Concurrency (neon review-r3, all applied): per-key op serialization, rev
 *  generation guard on journal flush (a markDirty during an in-flight PUT
 *  invalidates the stale ACK), in-flight load dedupe + close/open generation
 *  guard, eviction re-validation after awaits, browser-safe byte counting. */
import {
  DEBOUNCE_MAX_WAIT_MS,
  debounceFor,
  evictCandidates,
} from "./buffer-logic";
import type { TabInfo } from "./store";

const utf8Encoder = new TextEncoder();

export interface LoadResult {
  text: string;
  mtimeMs: number;
  size: number;
}

export interface EditorViewLike {
  setState(state: unknown): void;
}

export interface BufferRecord {
  wid: string;
  path: string;
  text: string;
  mtimeBase: number;
  sizeBase: number;
  rev: number;
  /** bumped on every local edit batch — journal ACKs validate against it */
  dirtyGen: number;
  rawBytes: number;
  lastUseMs: number;
  cursor: number;
  scroll: number;
  dirty: boolean;
  journaled: boolean;
}

export interface BufferManagerOpts {
  budgetEffectiveBytes: number;
  openFile: (wid: string, path: string) => Promise<LoadResult>;
  /** Persist the journal entry for this buffer (PUT /api/journal/entry). */
  onJournal: (tab: TabInfo, text: string) => Promise<void>;
  /** Journal ack = the real file was saved → delete the journal entry. */
  onSaved: (tab: TabInfo) => Promise<void>;
  /** Injectable wait (ms) before a journal flush — tests use tiny values. */
  journalWaitMs?: (bytes: number) => number;
  /** Optional sink for journal failures (default: console.error). */
  onJournalError?: (err: unknown) => void;
}

export function tabInfoOf(rec: BufferRecord): TabInfo {
  return {
    wid: rec.wid,
    path: rec.path,
    mtimeBase: rec.mtimeBase,
    sizeBase: rec.sizeBase,
    dirty: rec.dirty,
    lastUseMs: rec.lastUseMs,
    rawBytes: rec.rawBytes,
    journaled: rec.journaled,
  };
}

export class BufferManager {
  #view: EditorViewLike | null = null;
  #hot = new Map<string, BufferRecord>();
  #timers = new Map<string, { timer: ReturnType<typeof setTimeout>; firstDirtyMs: number }>();
  #active: { wid: string; path: string } | null = null;
  /** per-key in-flight load promises (dedupe concurrent opens) */
  #loads = new Map<string, Promise<LoadResult>>();
  /** per-key generation counters — close()/re-open invalidate async results */
  #gens = new Map<string, number>();
  /** per-key journal op queues — onSaved never races an in-flight onJournal */
  #journalOps = new Map<string, Promise<void>>();
  readonly #opts: BufferManagerOpts;

  constructor(opts: BufferManagerOpts) {
    this.#opts = opts;
  }

  registerView(view: EditorViewLike): void {
    this.#view = view;
  }

  active(): { wid: string; path: string } | null {
    return this.#active === null ? null : { ...this.#active };
  }

  text(wid: string, path: string): string | null {
    return this.#hot.get(`${wid}\u0000${path}`)?.text ?? null;
  }

  record(wid: string, path: string): BufferRecord | undefined {
    return this.#hot.get(`${wid}\u0000${path}`);
  }

  #key(wid: string, path: string): string {
    return `${wid}\u0000${path}`;
  }

  /** serialize per-key journal ops so onSaved never races onJournal (neon R-4). */
  #withJournalOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#journalOps.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.#journalOps.set(key, next.then(() => undefined, () => undefined));
    return next;
  }

  async open(wid: string, path: string): Promise<LoadResult> {
    const key = this.#key(wid, path);
    this.#active = { wid, path };
    const hot = this.#hot.get(key);
    if (hot !== undefined) {
      hot.lastUseMs = Date.now();
      this.#applyToView(hot);
      return { text: hot.text, mtimeMs: hot.mtimeBase, size: hot.sizeBase };
    }
    const gen = (this.#gens.get(key) ?? 0) + 1;
    this.#gens.set(key, gen);
    let inFlight = this.#loads.get(key);
    if (inFlight === undefined) {
      inFlight = this.#opts.openFile(wid, path);
      this.#loads.set(key, inFlight.finally(() => this.#loads.delete(key)));
    }
    const loaded = await inFlight;
    // close()/re-open bumped the generation while we loaded → discard
    if ((this.#gens.get(key) ?? 0) !== gen) {
      return loaded;
    }
    if (this.#hot.has(key)) {
      const rec = this.#hot.get(key) as BufferRecord; // a racing open already cached it
      if (this.#active !== null && this.#active.wid === wid && this.#active.path === path) {
        this.#applyToView(rec);
      }
      return { text: rec.text, mtimeMs: rec.mtimeBase, size: rec.sizeBase };
    }
    const rec: BufferRecord = {
      wid,
      path,
      text: loaded.text,
      mtimeBase: loaded.mtimeMs,
      sizeBase: loaded.size,
      rev: 1,
      dirtyGen: 0,
      rawBytes: utf8Encoder.encode(loaded.text).length,
      lastUseMs: Date.now(),
      cursor: 0,
      scroll: 0,
      dirty: false,
      journaled: false,
    };
    this.#hot.set(key, rec);
    if (this.#active !== null && this.#active.wid === wid && this.#active.path === path) {
      this.#applyToView(rec);
    }
    await this.evictIfOverBudget();
    return loaded;
  }

  /** Activate an already-loaded buffer without reloading. */
  activate(wid: string, path: string): void {
    const rec = this.#hot.get(this.#key(wid, path));
    if (rec === undefined) return;
    this.#active = { wid, path };
    rec.lastUseMs = Date.now();
    this.#applyToView(rec);
  }

  #applyToView(rec: BufferRecord): void {
    if (this.#view === null) return;
    this.#view.setState({ doc: rec.text, cursor: rec.cursor, scroll: rec.scroll });
  }

  /** Local edit → dirty + size-scaled journal schedule
   *  (wait = min(debounceFor(bytes), DEBOUNCE_MAX_WAIT_MS since first dirty)). */
  markDirty(wid: string, path: string, text: string): void {
    const key = this.#key(wid, path);
    const rec = this.#hot.get(key);
    if (rec === undefined) return;
    rec.text = text;
    rec.rawBytes = utf8Encoder.encode(text).length;
    rec.dirty = true;
    rec.journaled = false;
    rec.dirtyGen += 1; // invalidates any in-flight journal ACK (neon R-1)
    rec.lastUseMs = Date.now();
    const wait = Math.min(this.#waitMs(rec.rawBytes), DEBOUNCE_MAX_WAIT_MS);
    const existing = this.#timers.get(key);
    if (existing !== undefined) {
      const elapsed = Date.now() - existing.firstDirtyMs;
      const remaining = Math.max(0, DEBOUNCE_MAX_WAIT_MS - elapsed);
      if (remaining > 0) {
        clearTimeout(existing.timer);
        const next = Math.min(wait, remaining); // never postpone past the ceiling (neon R-7)
        existing.timer = setTimeout(() => void this.#journalFlush(wid, path), next);
      }
      return;
    }
    const timer = setTimeout(() => void this.#journalFlush(wid, path), wait);
    this.#timers.set(key, { timer, firstDirtyMs: Date.now() });
  }

  #waitMs(bytes: number): number {
    return this.#opts.journalWaitMs !== undefined ? this.#opts.journalWaitMs(bytes) : debounceFor(bytes);
  }

  async #journalFlush(wid: string, path: string): Promise<void> {
    const key = this.#key(wid, path);
    this.#timers.delete(key);
    const rec = this.#hot.get(key);
    if (rec === undefined || !rec.dirty || rec.journaled) return;
    const snapGen = rec.dirtyGen;
    const snapText = rec.text;
    await this.#withJournalOp(key, async () => {
      try {
        await this.#opts.onJournal(tabInfoOf(rec), snapText);
      } catch (err) {
        rec.journaled = false; // stays dirty; retried on the next edit
        (this.#opts.onJournalError ?? ((e: unknown) => logError(e)))(err);
        return;
      }
      // ACK applies only if no edit landed while the PUT was in flight (neon R-1)
      if (this.#hot.get(key) === rec && rec.dirty && rec.dirtyGen === snapGen) {
        rec.journaled = true;
      }
    });
  }

  /** Real file saved → journal entry deleted upstream; buffer goes clean.
   *  Runs serialized after any in-flight journal PUT; also handles the
   *  buffer-evicted-while-saving case (neon R-4). */
  async onSaved(wid: string, path: string, mtimeMs: number, size: number): Promise<void> {
    const key = this.#key(wid, path);
    const timer = this.#timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer.timer);
      this.#timers.delete(key);
    }
    await this.#withJournalOp(key, async () => {
      const rec = this.#hot.get(key);
      if (rec !== undefined) {
        rec.mtimeBase = mtimeMs;
        rec.sizeBase = size;
        rec.dirty = false;
        rec.journaled = false;
        rec.rev += 1;
      }
      await this.#opts.onSaved({ wid, path, mtimeBase: mtimeMs, sizeBase: size, dirty: false, journaled: false, lastUseMs: 0, rawBytes: size });
    });
  }

  close(wid: string, path: string): void {
    const key = this.#key(wid, path);
    const timer = this.#timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer.timer);
      this.#timers.delete(key);
    }
    this.#gens.set(key, (this.#gens.get(key) ?? 0) + 1); // invalidate in-flight loads
    this.#hot.delete(key);
    if (this.#active !== null && this.#active.wid === wid && this.#active.path === path) {
      this.#active = null; // closed buffer is no longer active (neon R-8)
    }
  }

  pendingJournalCount(): number {
    return this.#timers.size;
  }

  /** Evict per evictCandidates; re-validate after each await (neon R-2). */
  async evictIfOverBudget(): Promise<string[]> {
    const hot = [...this.#hot.values()].map((rec) => ({
      key: this.#key(rec.wid, rec.path),
      rawBytes: rec.rawBytes,
      dirty: rec.dirty,
      journaled: rec.journaled,
      active: this.#active !== null && this.#active.wid === rec.wid && this.#active.path === rec.path,
      lastUseMs: rec.lastUseMs,
    }));
    const keys = evictCandidates(hot, this.#opts.budgetEffectiveBytes);
    const actuallyEvicted: string[] = [];
    for (const key of keys) {
      const rec = this.#hot.get(key);
      if (rec === undefined) continue;
      if (this.#active !== null && this.#active.wid === rec.wid && this.#active.path === rec.path) continue;
      const snapGen = rec.dirtyGen;
      if (rec.dirty && !rec.journaled) {
        await this.#withJournalOp(key, async () => {
          await this.#opts.onJournal(tabInfoOf(rec), rec.text);
        });
        if (this.#hot.get(key) !== rec || rec.dirtyGen !== snapGen) continue; // raced
        rec.journaled = true;
      }
      const timer = this.#timers.get(key);
      if (timer !== undefined) {
        clearTimeout(timer.timer);
        this.#timers.delete(key);
      }
      this.#hot.delete(key);
      actuallyEvicted.push(key);
    }
    return actuallyEvicted;
  }
}

function logError(err: unknown): void {
  console.error("[buffers] journal failed:", err instanceof Error ? err.message : String(err));
}
