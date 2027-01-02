import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { Compartment, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { BufferManager } from "./buffers";
import type { LoadResult } from "./buffers";
import { createEditor, makeState } from "./editor";
import {
  encodeJournalMeta,
  flushPending,
  initJournalClient,
  listEntries,
  remove as removeJournal,
} from "./journalClient";
import { extLanguage, loadLanguage } from "./languages";
import { RecoveryPanel } from "./recovery";
import { TerminalDock } from "./terminal/dock";
// (M3 D3-D5) preview pane — lazy-imports the marked/dompurify/hljs pipeline
import { PreviewPane } from "./preview/pane";
import { LARGE_FILE_BYTES } from "./languages";
import type { RecoveryEntry } from "./recovery";
import { loadState, saveState } from "./storage";
import {
  closeTab,
  createStore,
  markDirty,
  markSaved,  openTab,
  setJournaled,
  tabKey,
  touch,
} from "./store";
import type { TabInfo } from "./store";
import { Tabs } from "./tabs";
import { FileTree } from "./tree";

const DEFAULT_WID = "local";
const WINDOW_ID_KEY = "wsed.window.v1";
const DEBUG_KEY = "wsed.debug";
const BUFFER_BUDGET_BYTES = 67108864;
const JOURNAL_WAIT_MS = 1500;
const EVICT_DEBOUNCE_MS = 1000;

interface StoreState {
  activeWid: string;
  tabs: TabInfo[];
  activePath: string | null;
}

interface ConflictState {
  path: string;
  message: string;
}

interface FileMeta {
  mtimeMs: number;
  size: number;
}

class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

interface JournalRecord {
  path: string;
  text: string;
  mtimeBase: number;
  sizeBase: number;
  rev: number;
  updatedAt: number;
}

const textEncoder = new TextEncoder();

function byteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function getOrCreateWindowId(): string {
  try {
    const existing = window.localStorage.getItem(WINDOW_ID_KEY);
    if (existing !== null && existing !== "") return existing;
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(WINDOW_ID_KEY, generated);
    return generated;
  } catch {
    return `win-${Date.now().toString(36)}`;
  }}

function isDebugEnabled(): boolean {
  try {
    return window.localStorage.getItem(DEBUG_KEY) === "1";
  } catch {
    return false;
  }
}

function debugMark(name: string): void {
  if (!isDebugEnabled() || typeof performance === "undefined") return;
  performance.mark(`wsed:${name}`);
}

function debugMeasure(name: string, startMark: string, endMark: string): void {
  if (!isDebugEnabled() || typeof performance === "undefined") return;  try {
    performance.mark(`wsed:${endMark}`);
    performance.measure(`wsed:${name}`, `wsed:${startMark}`, `wsed:${endMark}`);
  } catch {
    // Ignore missing marks when debug toggled mid-operation.
  }
}

function authFetch(url: string, init?: RequestInit): Promise<Response> {
  const { token } = loadState();
  const headers = new Headers(init?.headers);
  if (token !== undefined && token !== "") {
    headers.set("authorization", `Bearer ${token}`);
  }
  if (init === undefined) {
    return fetch(url, { headers });
  }
  return fetch(url, { ...init, headers });
}

function isUnauthorizedError(err: unknown): boolean {
  if (err instanceof HttpStatusError) return err.status === 401;
  if (err instanceof Error) return err.message.includes("401");
  return false;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Step 1 & 3: module-scope store, windowId + journalClient bootstrap, and BufferManager.
const windowId = getOrCreateWindowId();
initJournalClient({
  wid: DEFAULT_WID,
  windowId,
  token: () => loadState().token ?? "",
});

const INITIAL_STORE_STATE: StoreState = {  activeWid: DEFAULT_WID,
  tabs: [],
  activePath: null,
};

const store = createStore(INITIAL_STORE_STATE);
let latestStoreState: StoreState = INITIAL_STORE_STATE;
store.subscribe((next: StoreState) => {
  latestStoreState = next;
});

const fileMetaCache = new Map<string, { mtimeMs: number; size: number }>();

const buffers = new BufferManager({
  budgetEffectiveBytes: BUFFER_BUDGET_BYTES,
  journalWaitMs: () => JOURNAL_WAIT_MS,
  async openFile(wid: string, filePath: string): Promise<LoadResult> {
    const res = await authFetch(`/api/ws/file?path=${encodeURIComponent(filePath)}`);
    if (res.status === 401) {
      throw new HttpStatusError(401, "unauthorized (401): check bearer token");
    }    if (!res.ok) {
      throw new HttpStatusError(res.status, `open failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { text: string; mtimeMs: number; size?: number };
    const size = typeof body.size === "number" ? body.size : byteLength(body.text);
    fileMetaCache.set(tabKey(wid, filePath), { mtimeMs: body.mtimeMs, size });
    return { text: body.text, mtimeMs: body.mtimeMs, size };
  },
  async onJournal(tab: TabInfo, text: string): Promise<void> {
    // (neon-app-std4 T1-1 BLOCKER) Buffer is Node-only — browser code must use
    // the btoa-based encoder; Buffer.from threw ReferenceError on every PUT
    const meta = encodeJournalMeta({
      wid: tab.wid,
      path: tab.path,
      mtimeBase: tab.mtimeBase ?? 0,
      sizeBase: tab.sizeBase ?? 0,
    });
    const res = await authFetch(
      `/api/journal/entry?wid=${encodeURIComponent(tab.wid)}&windowId=${encodeURIComponent(windowId)}`,
      { method: "PUT", headers: { "content-type": "text/plain", "x-wsed-meta": meta }, body: text },
    );
    if (res.status === 409) {
      // (neon-app-std4 T1-2) the PUT was REJECTED — the text is NOT in the
      // journal; marking journaled here let eviction drop unsaved text. Leave
      // dirty: eviction re-journals after the base is refreshed (save/reload).
      return;
    }
    if (!res.ok) {
      throw new Error(`journal put failed: HTTP ${res.status}`);
    }
    store.update((s: StoreState) => setJournaled(s, tab.wid, tab.path, true));
  },
  async onSaved(tab: TabInfo): Promise<void> {
    store.update((s: StoreState) => markSaved(s, tab.wid, tab.path, tab.mtimeBase ?? 0, tab.sizeBase ?? 0));
  },
  onTabChange(tab: TabInfo): void {
    store.update((s: StoreState) => touch(s, tab.wid, tab.path));
  },
  // (smoke BLOCKER fix) rebuild the CM state KEEPING all extensions — the old
  // plain-object setState threw "e.facet is not a function" on every open
  makeViewState(currentState: unknown, rec: { text: string; cursor: unknown }): unknown {
    const state = currentState as EditorState;
    const cur = rec.cursor as { anchor?: unknown; head?: unknown } | null | undefined;
    const anchor = typeof cur?.anchor === "number" ? cur.anchor : undefined;
    const head = typeof cur?.head === "number" ? cur.head : anchor;
    // (smoke fix 2) EditorState.update returns a TRANSACTION — setState needs
    // the Transaction's .state (the new EditorState); returning the transaction
    // re-threw "e.facet is not a function" on the rebuilt bundle
    return state.update({
      changes: { from: 0, to: state.doc.length, insert: rec.text },
      ...(anchor !== undefined ? { selection: { anchor, head: head ?? anchor } } : {}),
    }).state;
  },
});

export function App() {
  // Step 2: React/Preact state mirror subscribed to module-scope store.
  const [storeState, setStoreState] = useState(latestStoreState);
  const [path, setPath] = useState(loadState().lastPath ?? "");
  // (astra ux P0) token/session flow: first-run paste dialog with verification —
  // localStorage is per-origin, so EVERY host needs its own connect
  const storedToken = loadState().token ?? "";
  const [tokenDraft, setTokenDraft] = useState(storedToken);
  const [sessionOpen, setSessionOpen] = useState(storedToken === "");
  const [bootNonce, setBootNonce] = useState(0); // re-run boot after a token change
  // (desktop fix) the shell appends ?token=<x> to the URL - the desktop origin
  // is fresh every launch (random port), so bootstrap the stored token from
  // the query param ONCE per origin
  {
    const urlToken = new URLSearchParams(window.location.search).get("token");
    if (urlToken && urlToken !== loadState().token) {
      saveState({ token: urlToken });
      setBootNonce((n) => n + 1); // re-run the boot with the fresh token
    }
  }
  const [status, setStatus] = useState("ready");
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  // (M3 D5) preview pane: session-persisted once toggled ON; dragging bridges
  // the tree/dock resize drags so the iframe never captures the pointer
  // (user enhancement) horizontal split: the right pane is none | editor | preview
  type SplitRight = "none" | "editor" | "preview";
  const [splitRight, setSplitRight] = useState<SplitRight>(
    // (user: preview by default) first-run default = preview; persisted after
    () => ((localStorage.getItem('wsed.split.v1') as SplitRight) || "preview"),
  );
  const [splitRatio, setSplitRatio] = useState(
    () => Number(localStorage.getItem('wsed.split.ratio')) || 0.5,
  );
  const splitDrag = useRef<{ startX: number; startRatio: number } | null>(null);
  const setSplit = (v: SplitRight): void => {
    setSplitRight(v);
    localStorage.setItem('wsed.split.v1', v);
  };
  const [paneDragging, setPaneDragging] = useState(false);

  const [pendingClosePath, setPendingClosePath] = useState<string | null>(null);
  const [recoveryEntries, setRecoveryEntries] = useState<RecoveryEntry[]>([]);
  const [recoveryBusy, setRecoveryBusy] = useState<string | null>(null); // neon t2-1
  const [recoveryCollapsed, setRecoveryCollapsed] = useState(false); // (astra ux P1)
  const [stopArmed, setStopArmed] = useState(false); // (user request) two-step server stop
  const [treeRefresh, setTreeRefresh] = useState(0);  const [showHidden, setShowHidden] = useState(false);
  // (user review E4/E6) collapsible tree pane + settings dialog
  const [treeOpen, setTreeOpen] = useState(true);
  const [treeWidth, setTreeWidth] = useState(() => Number(localStorage.getItem('wsed.tree.w')) || 220); // (user: drag-resizable tree)
  const treeDrag = useRef<{ active: boolean; startX: number; startW: number } | null>(null);
  // (user fix: tree scroll jumps on resize) the aside's scroll position is
  // captured at drag start and re-asserted after each width change — the
  // browser can reset scroll when a flex container's width animates
  const treeElRef = useRef<HTMLElement | null>(null);
  const treeScrollSave = useRef(0);
  // (M3 D5 → user enhancement) Mod+Shift+V toggles the PREVIEW as the right pane
  const togglePreview = useCallback((): void => {
    setSplit(splitRight === "preview" ? "none" : "preview");
  }, []);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => {
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && (ev.key === 'v' || ev.key === 'V')) {
        ev.preventDefault();
        togglePreview();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePreview]);
  // (M3 D8) m3:cold-load — module eval -> first rAF after the editor mounts
  useEffect(() => {
    let done = false;
    const measure = (): void => {
      if (done) return;
      done = true;
      try {
        performance.mark('m3:boot-interactive');
        performance.measure('m3:cold-load', 'm3:boot-start', 'm3:boot-interactive');
      } catch { /* marks absent on double-mount */ }
    };
    // (wiring fix) rAF starves in background tabs — 400ms fallback guarantees
    // the cold-load measure lands even when the window is not visibly painting
    const raf = requestAnimationFrame(() => requestAnimationFrame(measure));
    const fallback = setTimeout(measure, 400);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(fallback);
    };
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const navSeqRef = useRef(0); // (helium P2-3) monotonic open/select ordering
  const langSeqRef = useRef(0); // (ds appP1-5) monotonic language-load ordering
  const recoveryBusyRef = useRef<string | null>(null); // (helium P2-6) sync re-entry guard
  const langComp = useRef(new Compartment());
  const suppressEditRef = useRef(false);
  const evictTimerRef = useRef<number | null>(null);
  const journalMapRef = useRef<Map<string, JournalRecord>>(new Map());
  const journalRevsRef = useRef<Map<string, number>>(new Map());
  const editHandlerRef = useRef<(text: string) => void>(() => {});

  const setEditorDoc = useCallback((text: string): void => {
    const view = viewRef.current;
    if (view === null) return;
    const current = view.state.doc.toString();
    if (current === text) return;
    suppressEditRef.current = true;    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
      });
    } finally {
      suppressEditRef.current = false;
    }
  }, []);

  const applyLanguage = useCallback(async (filePath: string): Promise<void> => {
    // (ds appP1-5) a SLOW earlier language load must not reconfigure over a
    // faster later one — sequence-token discard, same pattern as navSeq
    const seq = ++langSeqRef.current;
    const lang = await loadLanguage(extLanguage(filePath));
    const view = viewRef.current;
    if (seq !== langSeqRef.current || view === null) return;
    view.dispatch({
      effects: langComp.current.reconfigure(lang === null ? [] : [lang]),
    });
  }, []);

  // Step 11: batch buffer eviction after edit bursts.
  const scheduleEviction = useCallback((): void => {    if (evictTimerRef.current !== null) {
      window.clearTimeout(evictTimerRef.current);
    }
    evictTimerRef.current = window.setTimeout(() => {
      evictTimerRef.current = null;
      buffers.evictIfOverBudget();
    }, EVICT_DEBOUNCE_MS);
  }, []);

  // Step 7: editor edit callback -> buffers.markDirty -> store.markDirty -> journal schedule.
  const handleEditorEdit = useCallback(
    (text: string): void => {
      const wid = latestStoreState.activeWid;
      const activePath = latestStoreState.activePath;
      if (activePath === null || activePath === "") return;

      const rawBytes = byteLength(text);
      buffers.markDirty(wid, activePath, text);
      // (user review B7) undo/rollback back to the SAVED text is CLEAN — the
      // store tab flag follows the buffer's dirty state instead of always
      // marking dirty
      const rec = buffers.record(wid, activePath);
      if (rec !== undefined && !rec.dirty) {
        const meta = fileMetaCache.get(tabKey(wid, activePath));
        store.update((s: StoreState) =>
          markSaved(s, wid, activePath, meta?.mtimeMs ?? rec.mtimeBase, meta?.size ?? rec.sizeBase),
        );
      } else {
        store.update((s: StoreState) => markDirty(s, wid, activePath, rawBytes));
      }

      scheduleEviction();
    },
    [scheduleEviction],
  );

  editHandlerRef.current = handleEditorEdit; // (text) => void

  // Mount CM6 editor once and register view with BufferManager.
  useEffect(() => {
    if (hostRef.current === null || viewRef.current !== null) return;
    const updateListener = EditorView.updateListener.of((update) => {
      if (!update.docChanged || suppressEditRef.current) return;
      editHandlerRef.current(update.state.doc.toString());
    });
    const state = makeState("", [langComp.current.of([]), updateListener]);
    const view = createEditor(hostRef.current, state);
    viewRef.current = view;
    buffers.registerView(view);

    return () => {
      // (ds appP1-1 BLOCKER) detach BEFORE destroy — BufferManager is the
      // tab-state master; a stale #view would let it dispatch into a dead view
      viewRef.current = null;
      buffers.registerView(null);
      view.destroy();
    };
  }, []);

  // Step 2 & 13: store subscription + unload flush cleanup.
  useEffect(() => {
    const unsubscribe = store.subscribe((next: StoreState) => {
      setStoreState(next);
    });
    // (ds appP1-4) re-sync: changes between first render and this effect ran
    // would otherwise wait for the NEXT store update to appear
    setStoreState(latestStoreState);

    const handleUnload = (): void => {
      void flushPending();
    };

    window.addEventListener("beforeunload", handleUnload);
    window.addEventListener("pagehide", handleUnload);

    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      window.removeEventListener("pagehide", handleUnload);
      if (evictTimerRef.current !== null) {
        window.clearTimeout(evictTimerRef.current);
        evictTimerRef.current = null;
      }      void flushPending();
      unsubscribe();
    };
  }, []);

  // Step 4 & 5: boot sequence — fetch journal entries, compute drift via /api/ws/stat.
  useEffect(() => {
    let cancelled = false;
    // (ds appP1-2) initJournalClient REMOVED here — the module-scope bootstrap
    // already configured the identical token getter; re-init risks queue loss

    const boot = async (): Promise<void> => {
      try {
        const entries = (await listEntries()) as JournalRecord[];
        if (cancelled) return;
        // (ds appP1-3) phase 1: register ALL journal metadata BEFORE the drift
        // loop — an early openFileAtPath must not miss the base mtime/rev
        for (const entry of entries) {
          journalMapRef.current.set(entry.path, entry);
          journalRevsRef.current.set(entry.path, entry.rev);
        }

        const nextRecovery: RecoveryEntry[] = [];
        for (const entry of entries) {
          if (cancelled) return; // (neon T2-2) stop firing stats after unmount
          let drift = false;
          try {
            const statRes = await authFetch(
              `/api/ws/stat?path=${encodeURIComponent(entry.path)}`,
            );
            if (statRes.status === 401) {
              if (!cancelled) {                setStatus("unauthorized (401): check bearer token");
              }
              // (neon T2-4) keep the phase-1 maps and show entries processed so
              // far — an empty recovery panel beside populated refs diverges
              break;
            }
            if (!statRes.ok) {
              drift = true;
            } else {
              const stat = (await statRes.json()) as { mtimeMs?: number; size?: number };
              const mtimeChanged =
                typeof stat.mtimeMs === "number" && stat.mtimeMs !== entry.mtimeBase;
              const sizeChanged =
                typeof stat.size === "number" && stat.size !== entry.sizeBase;
              drift = mtimeChanged || sizeChanged;
            }
          } catch {
            drift = true;
          }

          nextRecovery.push({
            path: entry.path,
            updatedAt: entry.updatedAt,
            size: byteLength(entry.text),
            drift,
          });
        }

        if (!cancelled && nextRecovery.length > 0) {
          setRecoveryEntries(nextRecovery);
          // (neon T2-1) don't clobber status if the user already opened a file
          if (latestStoreState.tabs.length === 0) {
            setStatus(
              `found ${nextRecovery.length} recovery ${nextRecovery.length === 1 ? "entry" : "entries"}`,
            );
          }
        }
      } catch (err) {
        if (cancelled) return;
        if (isUnauthorizedError(err)) {
          setStatus("unauthorized (401): check bearer token");        } else {
          setStatus(`journal check failed: ${errorMessage(err)}`);
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
    };
  }, [bootNonce]); // (ux) re-run the boot (recovery list) after a token change

  // (astra ux P0) a 401 means the stored token is wrong — reopen the dialog
  useEffect(() => {
    if (status.includes("401") || status.includes("unauthorized")) setSessionOpen(true);
  }, [status]);

  const connectSession = useCallback((): void => {
    const next = tokenDraft.trim();
    saveState({ token: next });
    if (next === "") {
      setSessionOpen(true); // empty paste = stay in the dialog
      return;
    }
    setSessionOpen(false);
    setBootNonce((n) => n + 1); // re-fetch the recovery list with the new token
    setTreeRefresh((n) => n + 1); // (user review B1) reload the file tree too — no manual refresh
    setStatus("connecting…");
  }, [tokenDraft]);

  // Step 6: file open — GET /api/ws/file (via BufferManager.open) -> store.openTab -> buffers.activate -> view update.
  const openFileAtPath = useCallback(
    async (targetPath: string, forceReload = false): Promise<LoadResult> => {
      const trimmed = targetPath.trim();
      if (trimmed === "") return { text: "", mtimeMs: 0, size: 0 };

      const wid = latestStoreState.activeWid;
      const seq = ++navSeqRef.current; // (helium P2-3) navigation ordering token
      debugMark("open:start");
      try { performance.mark("m3:warm-open-start"); } catch { /* old engines */ }
      setStatus(forceReload ? `reloading ${trimmed}…` : `opening ${trimmed}…`);

      try {
        let prevText: string | null = null;
        if (forceReload) {
          // (helium P2-4) capture the text so a FAILED reload does not wipe the
          // user's buffer irrecoverably
          prevText = buffers.text(wid, trimmed);
          buffers.close(wid, trimmed);
        }
        try {
          await buffers.open(wid, trimmed);
        } catch (err) {
          if (forceReload && prevText !== null) {
            buffers.markDirty(wid, trimmed, prevText); // keep content recoverable
          }
          throw err;
        }
        const text = buffers.text(wid, trimmed) ?? "";
        const meta = fileMetaCache.get(tabKey(wid, trimmed)) ?? {
          mtimeMs: 0,
          size: byteLength(text),
        };
        // (neon T2-3/T3-1) seq check BEFORE the store write — a superseded open
        // must not add tabs or flip saved/journaled flags with its stale meta
        if (seq !== navSeqRef.current) {
          return { text, mtimeMs: meta.mtimeMs, size: meta.size };
        }

        store.update((s: StoreState) => {          const opened = openTab(s, wid, trimmed, meta.mtimeMs, meta.size);
          return forceReload
            ? setJournaled(markSaved(opened, wid, trimmed, meta.mtimeMs, meta.size), wid, trimmed, false)
            : opened;
        });

        if (seq !== navSeqRef.current) {
          return { text, mtimeMs: meta.mtimeMs, size: meta.size }; // superseded mid-load
        }
        buffers.activate(wid, trimmed);
        setEditorDoc(text);
        await applyLanguage(trimmed);
        if (seq !== navSeqRef.current) {
          return { text, mtimeMs: meta.mtimeMs, size: meta.size }; // (helium P2-3)
        }
        setPath(trimmed);
        setConflict(null);
        setPendingClosePath(null);
        saveState({ lastPath: trimmed });
        setStatus(forceReload ? `reloaded ${trimmed}` : `opened ${trimmed}`);
        // (M3 D8) warm-open = open dispatch -> first painted frame after the view update
        const warmMeasure = (): void => {
          try {
            performance.mark('m3:warm-open-end');
            performance.measure('m3:warm-open', 'm3:warm-open-start', 'm3:warm-open-end');
          } catch { /* start mark absent */ }
        };
        const raf2 = requestAnimationFrame(() => requestAnimationFrame(warmMeasure));
        setTimeout(warmMeasure, 400); // (wiring fix) rAF starves in background tabs
        void buffers.evictIfOverBudget();
        debugMeasure("open", "open:start", "open:end");
        return { text, mtimeMs: meta.mtimeMs, size: meta.size };
      } catch (err) {
        if (isUnauthorizedError(err)) {
          setStatus("unauthorized (401): check bearer token");
        } else {
          setStatus(errorMessage(err));
        }
        return { text: "", mtimeMs: 0, size: 0 };
      }
    },
    [applyLanguage, setEditorDoc],
  );

  // Step 8: tab select -> buffers.activate + store touch/openTab (or reload if evicted).
  const selectTabByPath = useCallback(
    async (target: string | TabInfo): Promise<void> => {
      const targetPath = typeof target === "string" ? target : target.path;
      const wid = latestStoreState.activeWid;
      const seq = ++navSeqRef.current; // (helium P2-3)
      debugMark("switch:start");

      const activated = buffers.activate(wid, targetPath);
      if (!activated) {
        await openFileAtPath(targetPath);
        debugMeasure("switch", "switch:start", "switch:end");
        return;
      }

      store.update((s: StoreState) => {
        const existing = s.tabs.find((t) => t.wid === wid && t.path === targetPath);
        const opened = openTab(
          s,
          wid,
          targetPath,
          existing?.mtimeBase ?? 0,
          existing?.sizeBase ?? 0,
        );
        const touched = touch(opened, wid, targetPath);
        return existing?.dirty
          ? markDirty(touched, wid, targetPath, existing.rawBytes)
          : touched;
      });

      const text = buffers.text(wid, targetPath) ?? "";
      setEditorDoc(text);
      // (helium P2-3) path/conflict state must pair with the doc, not lag it
      setPath(targetPath);
      setConflict(null);
      setPendingClosePath(null);
      await applyLanguage(targetPath);
      if (seq !== navSeqRef.current) return; // superseded mid-switch
      saveState({ lastPath: targetPath });
      setStatus(`switched to ${targetPath}`);
      debugMeasure("switch", "switch:start", "switch:end");
    },
    [applyLanguage, openFileAtPath, setEditorDoc],
  );

  // Step 8: close tab -> buffers.close + store.closeTab.
  const closeTabByPath = useCallback(
    (target: string | TabInfo): void => {
      const targetPath = typeof target === "string" ? target : target.path;
      const wid = latestStoreState.activeWid;
      navSeqRef.current += 1; // (neon T3-3) invalidate in-flight open/select — they must not resurrect a closed tab

      // (helium P2-5) closing a BACKGROUND tab must not re-run the select
      // pipeline for the still-active tab (it reset the doc + dismissed dialogs)
      const wasActive = latestStoreState.activePath === targetPath;
      buffers.close(wid, targetPath); // owns the view reset when the closed buffer was active
      store.update((s: StoreState) => closeTab(s, wid, targetPath));
      setPendingClosePath((prev) => (prev === targetPath ? null : prev));
      setConflict((prev) => (prev !== null && prev.path === targetPath ? null : prev));

      const nextActive = latestStoreState.activePath; // store subscriber runs synchronously
      if (wasActive && nextActive !== null && nextActive !== "") {
        void selectTabByPath(nextActive);
      } else if (!wasActive) {
        setStatus(`closed ${targetPath}`); // active tab untouched
      } else {
        // last tab closed — the view is already empty via buffers.close(); do NOT
        // double-reset (BufferManager owns the view, glm-5.3 contract checkpoint)
        setPath("");
        setStatus(`closed ${targetPath}`);
      }
    },
    [selectTabByPath],
  );

  // Step 8: dirty close confirmation in status bar.
  const handleDirtyCloseAttempt = useCallback((target: string | TabInfo): void => {
    const targetPath = typeof target === "string" ? target : target.path;
    setPendingClosePath(targetPath);
    setStatus(`unsaved changes in ${targetPath} — confirm close or cancel`);
  }, []);

  // Step 8: refresh active or specified tab + file tree.
  const handleRefresh = useCallback(
    (target?: string | TabInfo): void => {
      const targetPath =
        target === undefined
          ? latestStoreState.activePath ?? path
          : typeof target === "string"
            ? target
            : target.path;
      setTreeRefresh((n) => n + 1);
      if (targetPath !== null && targetPath !== "") {
        void openFileAtPath(targetPath, true);
      }
    },
    [openFileAtPath, path],
  );

  const deleteJournalForPath = useCallback(
    // (helium P2-8) returns success so callers can adjust their status line;
    // cleanup happens ONLY after the DELETE resolves — a failed call must not
    // strand the server entry while the local maps forget it
    async (targetPath: string, wasJournaled: boolean): Promise<boolean> => {
      const knownRev = journalRevsRef.current.get(targetPath);
      if (knownRev === undefined && !wasJournaled) return true;
      try {
        await removeJournal(targetPath, knownRev ?? 0);
        journalRevsRef.current.delete(targetPath);
        journalMapRef.current.delete(targetPath);
        setRecoveryEntries((prev) => prev.filter((e) => e.path !== targetPath));
        return true;
      } catch (err) {
        if (isUnauthorizedError(err)) {
          setStatus("unauthorized (401): check bearer token");
        }
        return false;
      }
    },
    [],
  );

  // Step 9 & 10: save 200 -> buffers.onSaved -> store.markSaved -> DELETE journal; 409 -> conflict UI.
  // (helium P2-1/P2-2) explicitPath for Overwrite-from-conflict-bar, per-key
  // in-flight guard, text snapshot before PUT, stat-before-overwrite.
  const savingKeysRef = useRef(new Set<string>());
  const save = useCallback(
    async (forceOverwrite = false, explicitPath?: string): Promise<void> => {
      const view = viewRef.current;
      const wid = latestStoreState.activeWid;
      const targetPath = (explicitPath ?? latestStoreState.activePath ?? path).trim();
      if (view === null || targetPath === "") return;
      const saveKey = tabKey(wid, targetPath);
      if (savingKeysRef.current.has(saveKey)) return; // no duplicate overlapping PUTs
      savingKeysRef.current.add(saveKey);

      debugMark("save:start");
      setStatus(forceOverwrite ? `overwriting ${targetPath}…` : `saving ${targetPath}…`);

      // (neon T3-2/T4-2 BLOCKER) the text must come from the TARGET file — the
      // Overwrite button passes conflict.path while the view holds the ACTIVE
      // doc; snapshotting the view wrote file A's text into file B
      const fromView = targetPath === (latestStoreState.activePath ?? "") && view !== null;
      const targetLoaded = buffers.text(wid, targetPath);
      if (!fromView && targetLoaded === null) {
        setStatus(`cannot save ${targetPath} — not loaded in this window`);
        return;
      }
      const text: string = fromView ? view.state.doc.toString() : (targetLoaded as string);
      const tab = latestStoreState.tabs.find(
        (t) => t.wid === wid && t.path === targetPath,
      );
      const cachedMeta = fileMetaCache.get(tabKey(wid, targetPath));
      let baseMtime: number | undefined =
        tab !== undefined && (tab.mtimeBase ?? 0) > 0 && tab.mtimeBase !== null
          ? tab.mtimeBase
          : cachedMeta !== undefined && cachedMeta.mtimeMs > 0
            ? cachedMeta.mtimeMs
            : undefined;

      try {
        // (helium P2-1) Overwrite must acknowledge the CURRENT disk state, not
        // the stale conflict-time base — re-stat so the server 409s if the file
        // changed again since the user saw the conflict
        if (forceOverwrite) {
          try {
            const statRes = await authFetch(`/api/ws/stat?path=${encodeURIComponent(targetPath)}`);
            if (statRes.ok) {
              const stat = (await statRes.json()) as { mtimeMs?: number };
              if (typeof stat.mtimeMs === "number" && stat.mtimeMs > 0) baseMtime = stat.mtimeMs;
            } else if (statRes.status === 404) {
              baseMtime = undefined; // file vanished — create semantics
            }
          } catch {
            /* keep the known base — the server still guards */
          }
        }

        const payload: { path: string; text: string; base?: number } =
          baseMtime === undefined ? { path: targetPath, text } : { path: targetPath, text, base: baseMtime };

        const res = await authFetch("/api/ws/file", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });

        if (res.status === 401) {
          setStatus("unauthorized (401): check bearer token");
          return;
        }

        // (helium P2-7) non-JSON error bodies must not mask the HTTP status
        const body = (await res.json().catch(() => ({}))) as { mtimeMs?: number; message?: string };

        if (res.status === 409) {
          const msg = body.message ?? "file changed on disk — reload or overwrite";
          // (neon T4-2) a 409 for a BACKGROUND tab must not open the dialog —
          // the Overwrite button reads the ACTIVE view's doc (cross-file risk)
          if (targetPath === (latestStoreState.activePath ?? "")) {
            setConflict({ path: targetPath, message: msg });
          }
          setStatus(`conflict: ${msg}`);
          return;
        }

        if (!res.ok) {
          setStatus(`save failed: HTTP ${res.status}`);
          return;
        }

        const newMtime = typeof body.mtimeMs === "number" ? body.mtimeMs : Date.now();
        const newSize = byteLength(text);
        fileMetaCache.set(tabKey(wid, targetPath), { mtimeMs: newMtime, size: newSize });

        // (helium P2-2) only settle if the doc was NOT edited mid-PUT — an edit
        // during flight keeps the tab dirty with just the new mtime baseline
        const textNow = buffers.text(wid, targetPath);
        const editedDuringFlight = textNow !== null && textNow !== text;
        await buffers.onSaved(wid, targetPath, newMtime, newSize);
        store.update((s: StoreState) => {
          // (neon T4-2) a tab closed mid-PUT must NOT be resurrected by openTab
          const tabExists = s.tabs.some((t) => t.wid === wid && t.path === targetPath);
          if (editedDuringFlight && !tabExists) return s;
          const opened = openTab(s, wid, targetPath, newMtime, newSize);
          return editedDuringFlight
            ? markDirty(opened, wid, targetPath, byteLength(textNow as string))
            : setJournaled(markSaved(opened, wid, targetPath, newMtime, newSize), wid, targetPath, false);
        });

        const journalDeleted = await deleteJournalForPath(targetPath, tab?.journaled ?? false);
        // (helium P2-2) only clear dialog state for the tab the user is still on
        if (latestStoreState.activePath === targetPath) {
          setConflict(null);
          setPendingClosePath(null);
        }
        setTreeRefresh((n) => n + 1);
        setStatus(journalDeleted ? `saved ${targetPath}` : `saved ${targetPath} (journal cleanup deferred)`);
        debugMeasure("save", "save:start", "save:end");
      } catch (err) {
        setStatus(`save failed: ${errorMessage(err)}`);
      } finally {
        savingKeysRef.current.delete(saveKey);
      }
    },
    [deleteJournalForPath, path],
  );

  // Step 12: RecoveryPanel wiring — restore, discard, close.
  const handleRecoveryRestore = useCallback(
    async (item: string | RecoveryEntry): Promise<void> => {
      const entryPath = typeof item === "string" ? item : item.path;
      const record = journalMapRef.current.get(entryPath);
      if (record === undefined) {
        // (helium P2-6) a stale panel entry must not linger clickable forever
        setRecoveryEntries((prev) => prev.filter((e) => e.path !== entryPath));
        setStatus(`recovery entry vanished: ${entryPath}`);
        return;
      }
      if (recoveryBusyRef.current !== null) return; // (helium P2-6) sync re-entry guard
      recoveryBusyRef.current = entryPath;
      setRecoveryBusy(entryPath);
      const seq = ++navSeqRef.current; // (neon T4-1) restore is navigation too
      try {

      const wid = latestStoreState.activeWid;
      const rawBytes = byteLength(record.text);
      fileMetaCache.set(tabKey(wid, entryPath), {
        mtimeMs: record.mtimeBase,
        size: record.sizeBase,
      });

      buffers.markDirty(wid, entryPath, record.text);
      buffers.activate(wid, entryPath);

      store.update((s: StoreState) => {
        const opened = openTab(s, wid, entryPath, record.mtimeBase, record.sizeBase);
        const dirty = markDirty(opened, wid, entryPath, rawBytes);
        return setJournaled(dirty, wid, entryPath, true);
      });

      setEditorDoc(record.text);
      await applyLanguage(entryPath);
      if (seq !== navSeqRef.current) return; // (neon T4-1) superseded mid-restore
      recoveryBusyRef.current = null;
      setPath(entryPath);
      setConflict(null);
      setPendingClosePath(null);
      setRecoveryEntries((prev) => prev.filter((e) => e.path !== entryPath));
      saveState({ lastPath: entryPath });
      setStatus(`restored ${entryPath} from journal (unsaved)`);
      } catch (err) {
        // (helium P2-6) the void'd promise must never reject unhandled
        setStatus(`restore failed: ${errorMessage(err)}`);
      } finally {
        if (recoveryBusyRef.current === entryPath) recoveryBusyRef.current = null;
        setRecoveryBusy(null);
      }
    },
    [applyLanguage, setEditorDoc],
  );

  const handleRecoveryDiscard = useCallback(
    async (item: string | RecoveryEntry): Promise<void> => {
      const entryPath = typeof item === "string" ? item : item.path;
      const record = journalMapRef.current.get(entryPath);
      const rev = record?.rev ?? journalRevsRef.current.get(entryPath) ?? 0;

      // (helium P2-6) discard never SET busy on entry — duplicates were possible
      if (recoveryBusyRef.current !== null) return;
      recoveryBusyRef.current = entryPath;
      setRecoveryBusy(entryPath);
      try {
        await removeJournal(entryPath, rev);
        journalMapRef.current.delete(entryPath);
        journalRevsRef.current.delete(entryPath);
        // (neon T4-3) an OPEN tab must not keep journaled=true — its text is no
        // longer in the journal, and eviction trusts that flag (no-op if closed)
        store.update((s: StoreState) =>
          setJournaled(s, latestStoreState.activeWid, entryPath, false),
        );
        setRecoveryEntries((prev) => prev.filter((e) => e.path !== entryPath));
        setStatus(`discarded recovery entry ${entryPath}`);
      } catch (err) {
        if (isUnauthorizedError(err)) {
          setStatus("unauthorized (401): check bearer token");
        } else {
          setStatus(`discard failed: ${errorMessage(err)}`);
        }
      } finally {
        if (recoveryBusyRef.current === entryPath) recoveryBusyRef.current = null;
        setRecoveryBusy(null);
      }
    },
    [],
  );

  const handleRecoveryClose = useCallback((): void => {
    setRecoveryEntries([]);  }, []);

return (
  <div class="app">
    <header>
      {/* (astra ux P0) three zones: session | document | status */}
      <div class="session-zone">
        <button type='button' class='session-btn' title='settings' onClick={() => setSettingsOpen(true)}>⚙</button>
        <button
          type='button'
          class={status.includes('401') || status.includes('unauthorized') ? 'session-btn warn' : 'session-btn'}
          title='replace the bearer token for this origin'
          onClick={() => setSessionOpen(true)}
        >
          {status.includes('401') || status.includes('unauthorized') ? '⚠ session' : 'session'}
        </button>
        {/* (user request) remote stop — two-step inline confirm, then POST the
            gated /api/server/shutdown; the dev runner exits with the server */}
        <button
          type="button"
          class={stopArmed ? "session-btn warn" : "session-btn"}
          title={stopArmed ? "click again to STOP the server" : "stop the editor server"}
          onClick={async () => {
            if (!stopArmed) {
              setStopArmed(true);
              return;
            }
            setStopArmed(false);
            try {
              const res = await authFetch("/api/server/shutdown", { method: "POST" });
              setStatus(res.ok ? "server stopped — exit npm run dev window" : `stop failed: HTTP ${res.status}`);
            } catch {
              setStatus("server already stopped");
            }
          }}
          onBlur={() => setStopArmed(false)}
        >
          {stopArmed ? "confirm stop?" : "⏻ stop"}
        </button>
      </div>
      <div class="document-zone">
        <input
          class="path"
          type="text"
          value={path}
          onInput={(e) => setPath(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void openFileAtPath(path);
          }}
        />
        <button type="button" disabled={sessionOpen} onClick={() => void openFileAtPath(path)}>
          Open
        </button>
        <button type="button" disabled={sessionOpen} onClick={() => void save()}>
          Save
        </button>
      </div>
      <span class="status">{status}</span>
    </header>
    {sessionOpen && (
      <div class="session-overlay">
        <div class="session-dialog" role="dialog" aria-label="connect to your local editor">
          <h2>Connect to your local editor</h2>
          {(status.includes("401") || status.includes("unauthorized")) && (
            <p class="session-error">Token rejected — paste the current token from the dev terminal.</p>
          )}
          <input
            type="password"
            placeholder="paste the bearer token"
            value={tokenDraft}
            onInput={(e) => setTokenDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") connectSession();
            }}
          />
          <button type="button" class="session-connect" onClick={connectSession}>
            Connect
          </button>
          <p class="session-hint">
            `npm run dev` prints the token. It is saved for THIS origin only —
            127.0.0.1 and localhost each need their own connect.
            {` (build ${document.querySelector('meta[name="app-build"]')?.getAttribute("content") ?? "unknown"})`}
          </p>
        </div>
      </div>
    )}
{/* Settings dialog (E6) */}
{settingsOpen && (  <div
    class="session-overlay"
    onClick={(e) => {
      if (e.target === e.currentTarget) setSettingsOpen(false);
    }}
  >
    <div class="session-dialog" role="dialog" aria-modal="true" aria-label="Settings">
      <h2>Settings</h2>
      <label class="settings-row">
        <input
          type="checkbox"
          checked={showHidden}
          onChange={(e) => setShowHidden(e.currentTarget.checked)}
        />
        <span>Show hidden files in tree</span>
      </label>
      <label class="settings-row">
        <span>Right pane</span>
        <select
          value={splitRight}
          onChange={(e) => setSplit((e.currentTarget as HTMLSelectElement).value as SplitRight)}
        >
          <option value="none">none</option>
          <option value="preview">preview</option>
          <option value="editor">second pane</option>
        </select>
      </label>
      <label class="settings-row">
        <span>Token</span>
        <input
          type="password"
          value={tokenDraft}
          placeholder="bearer token (this origin)"
          onInput={(e) => setTokenDraft(e.currentTarget.value)}
          onBlur={() => {
            saveState({ token: tokenDraft.trim() });
            setBootNonce((n) => n + 1);
            setTreeRefresh((n) => n + 1);
            setStatus("token saved");
          }}
        />
      </label>
      <p class="session-hint">
        build{" "}
        {document.querySelector('meta[name="app-build"]')?.getAttribute("content") ??
          "unknown"}{" "}
        · origin: {location.host}
      </p>
      <button
        type="button"
        class="session-connect"
        onClick={() => setSettingsOpen(false)}
      >
        Close      </button>
    </div>
  </div>
)}
    <div class="main-split">
      <div class="tree-wrap" style={{ width: treeOpen ? treeWidth + 'px' : '30px' }}>
        <div class="tree-toolbar">
          <button type='button' class='tree-toggle' title='toggle file tree' onClick={() => setTreeOpen((v) => !v)}>{treeOpen ? '◧' : '☰'}</button>
          {treeOpen && <span class='tree-toolbar-label'>FILES</span>}
        </div>
        <aside class='filetree' ref={(el) => { treeElRef.current = el; }}>
        <FileTree
          onOpenFile={(p) => void openFileAtPath(p)}
          refreshSignal={treeRefresh}
          showHidden={showHidden}
          onMutated={(kind, from, to) => {
            // (planm1 §7) a renamed/deleted OPEN file must follow: retarget the
            // editor path or close its tab — server content already moved
            setTreeRefresh((n) => n + 1);
            if (kind === "renamed" && latestStoreState.activePath === from) {
              void openFileAtPath(to ?? from, true);
            } else if (kind === "deleted" && latestStoreState.tabs.some((t) => t.path === from)) {
              closeTabByPath(from);
            }
          }}
        />
      </aside>
      </div>
      <div
        class='tree-resize'
        title='drag to resize the file tree'
        onPointerDown={(ev) => {
          if (ev.button !== 0 || !treeOpen) return;
          ev.preventDefault();
          treeDrag.current = { active: true, startX: ev.clientX, startW: treeWidth };
          treeScrollSave.current = treeElRef.current?.scrollTop ?? 0;
          setPaneDragging(true); // (M3 D5) iframe pointer-events off during drags
          (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
        }}
        onPointerMove={(ev) => {
          const drag = treeDrag.current;
          if (!drag || !drag.active) return;
          const next = Math.max(140, Math.min(420, drag.startW + (ev.clientX - drag.startX)));
          setTreeWidth(next);
        }}
        onPointerUp={(ev) => {
          if (treeDrag.current && treeDrag.current.active) {
            treeDrag.current = null;
            setPaneDragging(false);
            localStorage.setItem('wsed.tree.w', String(treeWidth));
          }
        }}
      />
      <div class="main-col">
        <button
          type="button"
          class="split-preview-btn"
          title="toggle preview (Mod+Shift+V)"
          aria-pressed={splitRight === "preview"}
          onClick={() => togglePreview()}
        >
          ▣
        </button>
        <Tabs
          tabs={storeState.tabs}
          activePath={storeState.activePath}
          onSelect={(p) => void selectTabByPath(p)}
          onClose={(p) => closeTabByPath(p)}
          onRefresh={() => handleRefresh()}
          onDirtyCloseAttempt={(p) => handleDirtyCloseAttempt(p)}
        />
        <div class="editor-row">
          <div
            class="editor-host"
            ref={hostRef}
            style={splitRight !== "none" ? { width: (splitRatio * 100) + "%", flex: "none" } : undefined}
          />
          {splitRight !== "none" && (
            <>
              <div
                class="split-divider"
                role="separator"
                aria-orientation="vertical"
                aria-label="resize the split (arrow keys)"
                tabIndex={0}
                title="drag to resize the split"
                onPointerDown={(ev) => {
                  if (ev.button !== 0) return;
                  ev.preventDefault();
                  splitDrag.current = { startX: ev.clientX, startRatio: splitRatio };
                  setPaneDragging(true);
                  (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
                }}
                onPointerMove={(ev) => {
                  const drag = splitDrag.current;
                  if (!drag) return;
                  const row = (ev.currentTarget as HTMLElement).parentElement;
                  if (!row) return;
                  const w = row.getBoundingClientRect().width;
                  const ratio = Math.max(0.25, Math.min(0.75, drag.startRatio + ((ev.clientX - drag.startX) / w)));
                  setSplitRatio(ratio);
                  localStorage.setItem('wsed.split.ratio', String(ratio));
                }}
                onPointerUp={(ev) => {
                  splitDrag.current = null;
                  setPaneDragging(false);
                  (ev.currentTarget as HTMLElement).releasePointerCapture(ev.pointerId);
                }}
                onKeyDown={(ev) => {
                  // (astra UI#4) keyboard resizing: ArrowLeft/Right ±2%
                  const step = ev.key === "ArrowLeft" ? -0.02 : ev.key === "ArrowRight" ? 0.02 : 0;
                  if (step === 0) return;
                  ev.preventDefault();
                  const ratio = Math.max(0.25, Math.min(0.75, splitRatio + step));
                  setSplitRatio(ratio);
                  localStorage.setItem('wsed.split.ratio', String(ratio));
                }}
              />
              {splitRight === "preview" && (() => {
                const active = storeState.activePath;
                const activeWid = storeState.activeWid;
                const ext = active ? (active.split('.').pop() ?? '').toLowerCase() : '';
                const kind = ext === 'md' || ext === 'markdown' ? 'markdown' : ext === 'html' || ext === 'htm' ? 'html' : null;
                // (astra UI#3) no target → an explanatory panel, never a bare divider
                if (!active || !kind) {
                  return (
                    <div class="editor-host-second preview-empty">
                      <div>Open a Markdown or HTML file to preview it here.</div>
                      <button type="button" class="preview-btn" onClick={() => setSplit("none")}>close split</button>
                    </div>
                  );
                }
                const rec = buffers.record(activeWid, active);
                return (
                  <PreviewPane
                    open
                    kind={kind}
                    text={buffers.text(activeWid, active) ?? ''}
                    largeFile={rec !== undefined && rec.rawBytes > 512 * 1024}
                    dragging={paneDragging}
                    conflict={conflict !== null && conflict.path === active}
                    onClose={() => setSplit("none")}
                  />
                );
              })()}
              {splitRight === "editor" && (
                <div class="editor-host editor-host-second" style={{ width: ((1 - splitRatio) * 100) + "%", flex: "none" }}>
                  <div class="second-pane-note">The second editor pane is not available yet — open files in the left editor.</div>
                </div>
              )}
            </>
          )}
        </div>
        {/* (planm2 D4) M2 terminal dock */}
        <TerminalDock />
        {recoveryEntries.length > 0 && !recoveryCollapsed && (
          <RecoveryPanel
            entries={recoveryEntries}
            busy={recoveryBusy}
            onRestore={(item) => void handleRecoveryRestore(item)}
            onDiscard={(item) => void handleRecoveryDiscard(item)}
            onClose={() => {
              handleRecoveryClose();
              setRecoveryCollapsed(false);
            }}
          />
        )}
        {/* (astra ux P1) collapsed summary keeps editing unblocked */}
        {recoveryEntries.length > 0 && recoveryCollapsed && (
          <button
            type="button"
            class="recovery-summary"
            onClick={() => setRecoveryCollapsed(false)}
          >
            {`${recoveryEntries.length} unsaved draft${recoveryEntries.length === 1 ? "" : "s"} found · Review`}
          </button>
        )}
      </div>
    </div>
  </div>
);
}
