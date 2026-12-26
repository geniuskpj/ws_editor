/** Tiny observable UI state store (planm1.md §3, §5) — dependency-free,
 *  immutable updates, subscribers notified only on change. Re-entrant updates
 *  from subscribers are queued (neon R5-3); no-op reducers return the SAME
 *  state object so Preact skips re-renders (neon R5-5). */
import { effectiveBytes } from "./buffer-logic";

export interface TabInfo {
  wid: string;
  path: string;
  /** conflict base from the last open/save — only advances on non-dirty tabs
   *  (openTab keeps the dirty baseline; markSaved advances it AFTER the journal
   *  DELETE is confirmed upstream, see BufferManager.onSaved ordering). */
  mtimeBase: number | null;
  sizeBase: number | null;
  dirty: boolean;
  lastUseMs: number;
  rawBytes: number;
  journaled: boolean;
}

export interface UiState {
  activeWid: string;
  tabs: TabInfo[];
  activePath: string | null;
}

export function tabKey(wid: string, path: string): string {
  return `${wid}\u0000${path}`;
}

export function createStore(initial: UiState): {
  get(): UiState;
  update(fn: (s: UiState) => UiState): void;
  subscribe(fn: (s: UiState) => void): () => void;
} {
  let state = initial;
  const subscribers = new Set<(s: UiState) => void>();
  let notifying = false;
  const queued: Array<(s: UiState) => UiState> = [];

  const notify = (): void => {
    for (const fn of [...subscribers]) {
      try {
        fn(state);
      } catch (err) {
        console.error("[store] subscriber failed:", err); // visible, never fatal (neon R5-4)
      }
    }
  };

  return {
    get: () => state,
    update(fn: (s: UiState) => UiState): void {
      queued.push(fn);
      if (notifying) return; // re-entrant: applied after the current drain (neon R5-3)
      notifying = true;
      try {
        let rounds = 0;
        while (queued.length > 0) {
          if (rounds >= 100) {
            // a subscriber that updates on every notification would spin forever
            console.error("[store] update loop cap reached — dropping", queued.length, "queued updates");
            queued.length = 0;
            break; // reviewer-2 #8
          }
          rounds += 1;
          const f = queued.shift();
          if (f === undefined) continue;
          const next = f(state);
          if (next === state) continue;
          state = next;
          notify();
        }
      } finally {
        notifying = false;
      }
    },
    subscribe(fn: (s: UiState) => void): () => void {
      subscribers.add(fn);
      // late subscriber receives the current state on the next microtask
      // (reviewer-2 #9); try/catch prevents unhandled rejection (reviewer-2 ds #4)
      queueMicrotask(() => {
        if (!subscribers.has(fn)) return;
        try {
          fn(state);
        } catch (err) {
          console.error("[store] late-subscriber failed:", err);
        }
      });
      return () => subscribers.delete(fn);
    },
  };
}

function findTab(s: UiState, wid: string, path: string): TabInfo | undefined {
  return s.tabs.find((t) => t.wid === wid && t.path === path);
}

/** Dedupe by (wid, path), set active. Existing tab keeps its base/dirty state;
 *  a DIRTY tab never adopts a fresh load baseline (neon R5-2). */
export function openTab(s: UiState, wid: string, path: string, mtimeBase: number | null, sizeBase: number | null): UiState {
  const now = Date.now();
  const existing = findTab(s, wid, path);
  if (existing === undefined) {
    return {
      ...s,
      activeWid: wid,
      activePath: path,
      tabs: [
        ...s.tabs,
        { wid, path, mtimeBase, sizeBase, dirty: false, lastUseMs: now, rawBytes: 0, journaled: false },
      ],
    };
  }
  const keepBase = existing.dirty;
  // all-or-nothing base update — independent ?? merge creates torn base (reviewer-2 ds #2)
  const nextMtime = keepBase ? existing.mtimeBase : mtimeBase;
  const nextSize = keepBase ? existing.sizeBase : sizeBase;
  const tabs = s.tabs.map((t) =>
    t === existing ? { ...t, lastUseMs: now, mtimeBase: nextMtime, sizeBase: nextSize } : t,
  );
  return { ...s, tabs, activeWid: wid, activePath: path };
}

export function closeTab(s: UiState, wid: string, path: string): UiState {
  const tabs = s.tabs.filter((t) => !(t.wid === wid && t.path === path));
  if (tabs.length === s.tabs.length) return s; // nothing closed (neon R5-5)
  const activeGone = s.activePath === path && s.activeWid === wid;
  if (!activeGone) return { ...s, tabs };
  // fall back to the most recently used remaining tab, not array order (reviewer-2 #11)
  const next = tabs.reduce<TabInfo | null>((best, t) => (best === null || t.lastUseMs > best.lastUseMs ? t : best), null);
  // empty tabs → reset to empty wid (reviewer-2 ds #1: closed wid must not linger)
  return { ...s, tabs, activeWid: next?.wid ?? "", activePath: next?.path ?? null };
}

export function touch(s: UiState, wid: string, path: string): UiState {
  const t = findTab(s, wid, path);
  if (t === undefined) return s; // no-op without allocation (neon R5-5)
  const now = Date.now();
  if (t.lastUseMs === now) return s;
  return { ...s, tabs: s.tabs.map((x) => (x === t ? { ...x, lastUseMs: now } : x)) };
}

export function markDirty(s: UiState, wid: string, path: string, rawBytes: number): UiState {
  const t = findTab(s, wid, path);
  if (t === undefined || (t.dirty && t.rawBytes === rawBytes && !t.journaled)) return s; // neon R5-5 + reviewer-2 #10
  return {
    ...s,
    tabs: s.tabs.map((x) =>
      x === t ? { ...x, dirty: true, journaled: false, rawBytes, lastUseMs: Date.now() } : x,
    ),
  };
}

/** Call ONLY after the upstream journal DELETE is confirmed (BufferManager
 *  .onSaved ordering, neon R5-1). OWNERSHIP RULE (reviewer-2 #12): tab flags are
 *  mastered by BufferManager — it emits onTabChange snapshots; UI code applies
 *  them via these reducers and never writes flags directly. */
export function markSaved(s: UiState, wid: string, path: string, mtimeMs: number, size: number): UiState {
  const t = findTab(s, wid, path);
  if (t === undefined) return s; // neon R5-5
  if (!t.dirty && t.mtimeBase === mtimeMs && t.sizeBase === size && !t.journaled) return s;
  return {
    ...s,
    tabs: s.tabs.map((x) =>
      x === t
        ? { ...x, dirty: false, journaled: false, mtimeBase: mtimeMs, sizeBase: size, lastUseMs: Date.now() }
        : x,
    ),
  };
}

/** Explicit journal flag setter (neon R5-6) — used after a journal PUT ack. */
export function setJournaled(s: UiState, wid: string, path: string, journaled: boolean): UiState {
  const t = findTab(s, wid, path);
  if (t === undefined || t.journaled === journaled) return s;
  return { ...s, tabs: s.tabs.map((x) => (x === t ? { ...x, journaled } : x)) };
}

/** Total effective footprint of the hot set (raw bytes × 8, plan §9 Q3). */
export function hotSetEffectiveBytes(s: UiState): number {
  return s.tabs.reduce((sum, t) => sum + effectiveBytes(t.rawBytes), 0);
}
