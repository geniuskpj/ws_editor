/** Tiny observable UI state store (planm1.md §3, §5) — dependency-free,
 *  immutable updates, subscribers notified only on change. */
import { effectiveBytes } from "./buffer-logic";

export interface TabInfo {
  wid: string;
  path: string;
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
  return {
    get: () => state,
    update(fn: (s: UiState) => UiState): void {
      const next = fn(state);
      if (next === state) return;
      state = next;
      for (const fn2 of subscribers) {
        try {
          fn2(state);
        } catch {
          /* subscriber errors never break the store */
        }
      }
    },
    subscribe(fn: (s: UiState) => void): () => void {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
  };
}

function findTab(s: UiState, wid: string, path: string): TabInfo | undefined {
  return s.tabs.find((t) => t.wid === wid && t.path === path);
}

/** Dedupe by (wid, path), set active. Existing tab keeps its base/dirty state. */
export function openTab(s: UiState, wid: string, path: string, mtimeBase: number | null, sizeBase: number | null): UiState {
  const now = Date.now();
  const existing = findTab(s, wid, path);
  const tabs = existing
    ? s.tabs.map((t) => (t === existing ? { ...t, lastUseMs: now, mtimeBase: mtimeBase ?? t.mtimeBase, sizeBase: sizeBase ?? t.sizeBase } : t))
    : [
        ...s.tabs,
        {
          wid,
          path,
          mtimeBase,
          sizeBase,
          dirty: false,
          lastUseMs: now,
          rawBytes: 0,
          journaled: false,
        },
      ];
  return { ...s, tabs, activeWid: wid, activePath: path };
}

export function closeTab(s: UiState, wid: string, path: string): UiState {
  const tabs = s.tabs.filter((t) => !(t.wid === wid && t.path === path));
  const activeGone = s.activePath === path && s.activeWid === wid;
  if (!activeGone) return { ...s, tabs };
  const next = tabs.length > 0 ? tabs[tabs.length - 1] : null;
  return { ...s, tabs, activeWid: next?.wid ?? s.activeWid, activePath: next?.path ?? null };
}

export function touch(s: UiState, wid: string, path: string): UiState {
  const now = Date.now();
  return { ...s, tabs: s.tabs.map((t) => (t.wid === wid && t.path === path ? { ...t, lastUseMs: now } : t)) };
}

export function markDirty(s: UiState, wid: string, path: string, rawBytes: number): UiState {
  return {
    ...s,
    tabs: s.tabs.map((t) =>
      t.wid === wid && t.path === path ? { ...t, dirty: true, rawBytes, lastUseMs: Date.now() } : t,
    ),
  };
}

export function markSaved(s: UiState, wid: string, path: string, mtimeMs: number, size: number): UiState {
  return {
    ...s,
    tabs: s.tabs.map((t) =>
      t.wid === wid && t.path === path
        ? { ...t, dirty: false, journaled: false, mtimeBase: mtimeMs, sizeBase: size, lastUseMs: Date.now() }
        : t,
    ),
  };
}

/** Total effective footprint of the hot set (raw bytes × 8, plan §9 Q3). */
export function hotSetEffectiveBytes(s: UiState): number {
  return s.tabs.reduce((sum, t) => sum + effectiveBytes(t.rawBytes), 0);
}
