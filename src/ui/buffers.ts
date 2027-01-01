/** Buffer manager over ONE EditorView (plan.md §9 Q3, §12): hot set with a
 *  byte-budget LRU, size-scaled journal writes with a max-wait ceiling, dirty
 *  buffers persisted before any drop.
 *  Concurrency (neon r3 + deepseek reviewer-2, all applied): per-key op
 *  serialization, dirtyGen guards on journal AND save ACKs, in-flight load
 *  dedupe + generation invalidation, close() persists dirty text, flush
 *  failure re-arms a retry timer, eviction re-validates after awaits, map
 *  cleanup on settle, ownership rule: BufferManager is the tab-state MASTER —
 *  it emits onTabChange snapshots; the caller applies them to the store and
 *  never writes tab flags directly. */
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
  /** the real EditorView exposes its EditorState — combined with
   *  opts.makeViewState to rebuild states without importing CM here */
  readonly state: unknown;
}

export interface BufferRecord {
  wid: string;
  path: string;
  text: string;
  mtimeBase: number;
  sizeBase: number;
  rev: number;
  /** bumped on every local edit batch — journal/save ACKs validate against it */
  dirtyGen: number;
  rawBytes: number;
  lastUseMs: number;
  cursor: number;
  scroll: number;
  dirty: boolean;
  journaled: boolean;
  /** (user review B7) the text as last SAVED to disk — edits returning to it
   *  clear the dirty flag (undo-to-saved shows as clean) */
  savedText?: string;
}

export interface BufferManagerOpts {
  budgetEffectiveBytes: number;
  openFile: (wid: string, path: string) => Promise<LoadResult>;
  onJournal: (tab: TabInfo, text: string) => Promise<void>;
  onSaved: (tab: TabInfo) => Promise<void>;
  /** Ownership rule (reviewer-2 #12): emit the authoritative TabInfo after every
   *  record mutation; the caller applies it to the store via reducers only. */
  onTabChange?: (tab: TabInfo) => void;
  /** (smoke BLOCKER fix) rebuild a view state keeping extensions — the real
   *  impl is EditorState.update({changes, selection}); injected so this module
   *  stays CM-agnostic and fake views work in tests. */
  makeViewState: (currentState: unknown, rec: { text: string; cursor: unknown }) => unknown;
  journalWaitMs?: (bytes: number) => number;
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
  #loads = new Map<string, Promise<LoadResult>>();
  #gens = new Map<string, number>();
  #journalOps = new Map<string, Promise<void>>();
  readonly #opts: BufferManagerOpts;

  constructor(opts: BufferManagerOpts) {
    this.#opts = opts;
  }

  /** Accepts null so the owner can detach BEFORE destroying the view —
   *  otherwise unmount/HMR leaves #view pointing at a dead view (ds appP1-1). */
  registerView(view: EditorViewLike | null): void {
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

  /** serialize per-key journal ops (reviewer-2 #4). */
  #withJournalOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#journalOps.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(() => undefined, () => undefined);
    this.#journalOps.set(key, settled);
    settled.then(() => {
      if (this.#journalOps.get(key) === settled) this.#journalOps.delete(key); // no growth (reviewer-2 #5)
    });
    return next;
  }

  /** called from close() to prevent unbounded growth (reviewer-2 ds #6). */
  #gensCleanup(key: string): void {
    if (!this.#hot.has(key) && !this.#loads.has(key)) this.#gens.delete(key);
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
      // the tracked promise must never reject unhandled (reviewer-2 #1)
      const tracked = inFlight.finally(() => this.#loads.delete(key));
      tracked.catch(() => {});
      this.#loads.set(key, tracked);
    }
    const loaded = await inFlight;
    if ((this.#gens.get(key) ?? 0) !== gen) {
      return loaded; // close()/re-open invalidated this load (reviewer-2 #3)
    }
    if (this.#hot.has(key)) {
      const rec = this.#hot.get(key) as BufferRecord;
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
      savedText: loaded.text, // (user review B7) disk text is the save baseline
    };
    this.#hot.set(key, rec);
    this.#opts.onTabChange?.(tabInfoOf(rec));
    if (this.#active !== null && this.#active.wid === wid && this.#active.path === path) {
      this.#applyToView(rec);
    }
    await this.evictIfOverBudget();
    return loaded;
  }

  /** Activate a loaded buffer; false when not in the hot set (caller should open). */
  activate(wid: string, path: string): boolean {
    const rec = this.#hot.get(this.#key(wid, path));
    if (rec === undefined) return false; // explicit contract (reviewer-2 #6)
    this.#active = { wid, path };
    rec.lastUseMs = Date.now();
    this.#applyToView(rec);
    this.#opts.onTabChange?.(tabInfoOf(rec));
    return true;
  }

  #applyToView(rec: BufferRecord): void {
    if (this.#view === null) return;
    // (smoke BLOCKER, "e.facet is not a function") setState requires a real
    // EditorState — the old plain {doc,cursor,scroll} object made CM read
    // `.facet` off it and KILLED the editor on every open. The injected
    // makeViewState builds a sibling state that KEEPS all extensions.
    this.#view.setState(this.#opts.makeViewState(this.#view.state, { text: rec.text, cursor: rec.cursor }));
  }

  markDirty(wid: string, path: string, text: string): void {
    const key = this.#key(wid, path);
    const rec = this.#hot.get(key);
    if (rec === undefined) return;
    if (rec.dirty && rec.text === text) {
      rec.lastUseMs = Date.now(); // identical batch — no gen bump (reviewer-2 #7)
      return;
    }
    rec.text = text;
    rec.rawBytes = utf8Encoder.encode(text).length;
    // (user review B7) undo/rollback back to the SAVED text clears the dirty
    // flag — the buffer matches disk again, so no journal write is needed
    if (rec.savedText !== undefined && text === rec.savedText) {
      rec.dirty = false;
      rec.journaled = false;
      const timer = this.#timers.get(key);
      if (timer !== undefined) {
        clearTimeout(timer.timer);
        this.#timers.delete(key);
      }
      rec.lastUseMs = Date.now();
      this.#opts.onTabChange?.(tabInfoOf(rec));
      return;
    }
    rec.dirty = true;
    rec.journaled = false;
    rec.dirtyGen += 1;
    rec.lastUseMs = Date.now();
    this.#opts.onTabChange?.(tabInfoOf(rec));
    const wait = Math.min(this.#waitMs(rec.rawBytes), DEBOUNCE_MAX_WAIT_MS);
    const existing = this.#timers.get(key);
    if (existing !== undefined) {
      const elapsed = Date.now() - existing.firstDirtyMs;
      const remaining = Math.max(0, DEBOUNCE_MAX_WAIT_MS - elapsed);
      if (remaining > 0) {
        clearTimeout(existing.timer);
        existing.timer = setTimeout(() => void this.#journalFlush(wid, path), Math.min(wait, remaining));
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
        rec.journaled = false;
        (this.#opts.onJournalError ?? ((e: unknown) => console.error("[buffers] journal failed:", e)))(err);
        // re-arm a retry, clearing any markDirty-scheduled timer first (reviewer-2 ds #2)
        const cur = this.#timers.get(key);
        if (cur !== undefined) clearTimeout(cur.timer);
        this.#timers.set(key, {
          timer: setTimeout(() => void this.#journalFlush(wid, path), 5_000),
          firstDirtyMs: Date.now(),
        });
        return;
      }
      if (this.#hot.get(key) === rec && rec.dirty && rec.dirtyGen === snapGen) {
        rec.journaled = true;
        this.#opts.onTabChange?.(tabInfoOf(rec));
      }
    });
  }

  async onSaved(wid: string, path: string, mtimeMs: number, size: number): Promise<void> {
    const key = this.#key(wid, path);
    const timer = this.#timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer.timer);
      this.#timers.delete(key);
    }
    const snapGen = this.#hot.get(key)?.dirtyGen;
    await this.#withJournalOp(key, async () => {
      const rec = this.#hot.get(key);
      if (rec !== undefined) {
        rec.mtimeBase = mtimeMs;
        rec.sizeBase = size;
        rec.savedText = rec.text; // (user review B7) baseline for undo-to-saved
        // edits during the save round-trip stay dirty (reviewer-2 #3)
        if (rec.dirtyGen === snapGen) {
          rec.dirty = false;
          rec.journaled = false;
        }
        this.#opts.onTabChange?.(tabInfoOf(rec));
        await this.#opts.onSaved(tabInfoOf(rec));
      } else {
        // buffer evicted while saving — still ack the upstream journal delete
        await this.#opts.onSaved({ wid, path, mtimeBase: mtimeMs, sizeBase: size, dirty: false, journaled: false, lastUseMs: 0, rawBytes: size });
      }
    });
  }

  /** Close: persist unsaved text BEFORE dropping (reviewer-2 #2); the journal
   *  write is fire-and-forget with an error sink; ownership snapshot emitted. */
  close(wid: string, path: string): void {
    const key = this.#key(wid, path);
    const timer = this.#timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer.timer);
      this.#timers.delete(key);
    }
    this.#gens.set(key, (this.#gens.get(key) ?? 0) + 1);
    const rec = this.#hot.get(key);
    if (rec !== undefined) {
      if (rec.dirty && !rec.journaled) {
        void this.#withJournalOp(key, async () => {
          await this.#opts.onJournal(tabInfoOf(rec), rec.text);
          rec.journaled = true;
        }).catch((err) => this.#opts.onJournalError?.(err));
      }
      this.#hot.delete(key);
    }
    if (this.#active !== null && this.#active.wid === wid && this.#active.path === path) {
      this.#active = null;
      // closed buffer was active — reset the view to empty (reviewer-2 ds #4)
      const closed = rec ?? { wid, path, text: "", mtimeBase: 0, sizeBase: 0, rev: 0, dirtyGen: 0, rawBytes: 0, lastUseMs: 0, cursor: 0, scroll: 0, dirty: false, journaled: false };
      this.#applyToView({ wid: closed.wid, path: closed.path, text: "", cursor: 0, scroll: 0, mtimeBase: closed.mtimeBase, sizeBase: closed.sizeBase, rev: closed.rev, dirtyGen: closed.dirtyGen, rawBytes: 0, lastUseMs: closed.lastUseMs, dirty: false, journaled: false });
    }
    this.#gensCleanup(key);
  }

  pendingJournalCount(): number {
    return this.#timers.size + this.#journalOps.size; // both represent in-flight work (reviewer-2 ds #8)
  }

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
        try {
          await this.#withJournalOp(key, async () => {
            await this.#opts.onJournal(tabInfoOf(rec), rec.text);
          });
        } catch (err) {
          (this.#opts.onJournalError ?? ((e: unknown) => console.error("[buffers] journal failed:", e)))(err);
          continue; // not persisted → not evicted (reviewer-2 #4)
        }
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
      this.#opts.onTabChange?.({ ...tabInfoOf(rec), journaled: rec.journaled });
    }
    return actuallyEvicted;
  }
}
