import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { BufferManager } from "./buffers";
import type { LoadResult } from "./buffers";
import { createEditor, makeState } from "./editor";
import {
  flushPending,
  initJournalClient,
  listEntries,
  remove as removeJournal,
} from "./journalClient";
import { extLanguage, loadLanguage } from "./languages";
import { RecoveryPanel } from "./recovery";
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

interface JournalRecord {
  path: string;
  text: string;
  mtimeBase: number;
  sizeBase: number;
  rev: number;
  updatedAt: number;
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
    const meta = Buffer.from(
      JSON.stringify({
        path: tab.path,
        mtimeMs: tab.mtimeBase ?? 0,
        size: tab.sizeBase ?? 0,
        sha256: null,
        cursor: 0,
        scroll: 0,
      }),
    ).toString("base64url");
    const res = await authFetch(
      `/api/journal/entry?wid=${encodeURIComponent(tab.wid)}&windowId=${encodeURIComponent(windowId)}`,
      { method: "PUT", headers: { "content-type": "text/plain", "x-wsed-meta": meta }, body: text },
    );
    if (!res.ok && res.status !== 409) {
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
});

export function App() {
  // Step 2: React/Preact state mirror subscribed to module-scope store.
  const [storeState, setStoreState] = useState(latestStoreState);
  const [path, setPath] = useState(loadState().lastPath ?? "");
  const [status, setStatus] = useState("ready");
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [pendingClosePath, setPendingClosePath] = useState<string | null>(null);
  const [recoveryEntries, setRecoveryEntries] = useState<RecoveryEntry[]>([]);
  const [recoveryBusy, setRecoveryBusy] = useState<string | null>(null); // neon t2-1
  const [treeRefresh, setTreeRefresh] = useState(0);  const [showHidden, setShowHidden] = useState(false);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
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
    const lang = await loadLanguage(extLanguage(filePath));
    const view = viewRef.current;
    if (view !== null) {
      view.dispatch({
        effects: langComp.current.reconfigure(lang === null ? [] : [lang]),
      });
    }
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
      store.update((s: StoreState) => markDirty(s, wid, activePath, rawBytes));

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
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Step 2 & 13: store subscription + unload flush cleanup.
  useEffect(() => {
    const unsubscribe = store.subscribe((next: StoreState) => {
      setStoreState(next);
    });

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

  // Step 4 & 5: boot sequence — refresh journal client token, fetch journal entries, compute drift via /api/ws/stat.
  useEffect(() => {
    let cancelled = false;
    initJournalClient({
      wid: DEFAULT_WID,
      windowId,
      token: () => loadState().token ?? "",
    });

    const boot = async (): Promise<void> => {
      try {
        const entries = (await listEntries()) as JournalRecord[];
        if (cancelled) return;

        const nextRecovery: RecoveryEntry[] = [];
        for (const entry of entries) {
          journalMapRef.current.set(entry.path, entry);
          journalRevsRef.current.set(entry.path, entry.rev);

          let drift = false;
          try {
            const statRes = await authFetch(
              `/api/ws/stat?path=${encodeURIComponent(entry.path)}`,
            );
            if (statRes.status === 401) {
              if (!cancelled) {                setStatus("unauthorized (401): check bearer token");
              }
              return;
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
          setStatus(
            `found ${nextRecovery.length} recovery ${nextRecovery.length === 1 ? "entry" : "entries"}`,          );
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
  }, []);

  // Step 6: file open — GET /api/ws/file (via BufferManager.open) -> store.openTab -> buffers.activate -> view update.
  const openFileAtPath = useCallback(
    async (targetPath: string, forceReload = false): Promise<LoadResult> => {
      const trimmed = targetPath.trim();
      if (trimmed === "") return { text: "", mtimeMs: 0, size: 0 };

      const wid = latestStoreState.activeWid;
      debugMark("open:start");
      setStatus(forceReload ? `reloading ${trimmed}…` : `opening ${trimmed}…`);

      try {
        if (forceReload) {
          buffers.close(wid, trimmed);
        }
        await buffers.open(wid, trimmed);
        const text = buffers.text(wid, trimmed) ?? "";
        const meta = fileMetaCache.get(tabKey(wid, trimmed)) ?? {
          mtimeMs: 0,
          size: byteLength(text),
        };

        store.update((s: StoreState) => {          const opened = openTab(s, wid, trimmed, meta.mtimeMs, meta.size);
          return forceReload
            ? setJournaled(markSaved(opened, wid, trimmed, meta.mtimeMs, meta.size), wid, trimmed, false)
            : opened;
        });

        buffers.activate(wid, trimmed);
        setEditorDoc(text);
        await applyLanguage(trimmed);
        setPath(trimmed);
        setConflict(null);
        setPendingClosePath(null);
        saveState({ lastPath: trimmed });
        setStatus(forceReload ? `reloaded ${trimmed}` : `opened ${trimmed}`);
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
      await applyLanguage(targetPath);
      setPath(targetPath);
      setConflict(null);
      setPendingClosePath(null);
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

      buffers.close(wid, targetPath); // owns the view reset when the closed buffer was active
      store.update((s: StoreState) => closeTab(s, wid, targetPath));
      setPendingClosePath((prev) => (prev === targetPath ? null : prev));
      setConflict((prev) => (prev !== null && prev.path === targetPath ? null : prev));

      const nextActive = latestStoreState.activePath; // store subscriber runs synchronously
      if (nextActive !== null && nextActive !== "") {
        void selectTabByPath(nextActive);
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
    async (targetPath: string, wasJournaled: boolean): Promise<void> => {
      const knownRev = journalRevsRef.current.get(targetPath);
      if (knownRev === undefined && !wasJournaled) return;
      try {
        await removeJournal(targetPath, knownRev ?? 0);
      } catch (err) {
        if (isUnauthorizedError(err)) {
          setStatus("unauthorized (401): check bearer token");
        }
      } finally {
        journalRevsRef.current.delete(targetPath);
        journalMapRef.current.delete(targetPath);
        setRecoveryEntries((prev) => prev.filter((e) => e.path !== targetPath));
      }
    },
    [],
  );

  // Step 9 & 10: save 200 -> buffers.onSaved -> store.markSaved -> DELETE journal; 409 -> conflict UI.
  const save = useCallback(
    async (forceOverwrite = false): Promise<void> => {
      const view = viewRef.current;
      const wid = latestStoreState.activeWid;
      const targetPath = (latestStoreState.activePath ?? path).trim();
      if (view === null || targetPath === "") return;

      debugMark("save:start");
      setStatus(forceOverwrite ? `overwriting ${targetPath}…` : `saving ${targetPath}…`);

      const text = view.state.doc.toString();
      const tab = latestStoreState.tabs.find(
        (t) => t.wid === wid && t.path === targetPath,
      );
      const cachedMeta = fileMetaCache.get(tabKey(wid, targetPath));
      const baseMtime: number | undefined =
        tab !== undefined && (tab.mtimeBase ?? 0) > 0 && tab.mtimeBase !== null
          ? tab.mtimeBase
          : cachedMeta !== undefined && cachedMeta.mtimeMs > 0
            ? cachedMeta.mtimeMs
            : undefined;

      const payload: { path: string; text: string; base?: number } =
        forceOverwrite || baseMtime === undefined
          ? { path: targetPath, text }
          : { path: targetPath, text, base: baseMtime };

      try {
        const res = await authFetch("/api/ws/file", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),        });

        if (res.status === 401) {
          setStatus("unauthorized (401): check bearer token");
          return;
        }

        const body = (await res.json()) as { mtimeMs?: number; message?: string };

        if (res.status === 409) {
          const msg = body.message ?? "file changed on disk — reload or overwrite";
          setConflict({ path: targetPath, message: msg });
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

        buffers.onSaved(wid, targetPath, newMtime, newSize);
        store.update((s: StoreState) => {
          const opened = openTab(s, wid, targetPath, newMtime, newSize);
          const saved = markSaved(opened, wid, targetPath, newMtime, newSize);
          return setJournaled(saved, wid, targetPath, false);
        });

        await deleteJournalForPath(targetPath, tab?.journaled ?? false);
        setConflict(null);
        setPendingClosePath(null);
        setTreeRefresh((n) => n + 1);
        setStatus(`saved ${targetPath}`);
        debugMeasure("save", "save:start", "save:end");
      } catch (err) {
        setStatus(`save failed: ${errorMessage(err)}`);
      }
    },
    [deleteJournalForPath, path],
  );

  // Step 12: RecoveryPanel wiring — restore, discard, close.
  const handleRecoveryRestore = useCallback(
    async (item: string | RecoveryEntry): Promise<void> => {
      const entryPath = typeof item === "string" ? item : item.path;
      const record = journalMapRef.current.get(entryPath);
      if (record === undefined) return;
      setRecoveryBusy(entryPath); // neon t2-1: block duplicate restore/discard clicks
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
      setPath(entryPath);
      setConflict(null);
      setPendingClosePath(null);
      setRecoveryEntries((prev) => prev.filter((e) => e.path !== entryPath));
      saveState({ lastPath: entryPath });
      setStatus(`restored ${entryPath} from journal (unsaved)`);
      } finally {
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

      try {
        await removeJournal(entryPath, rev);
        journalMapRef.current.delete(entryPath);
        journalRevsRef.current.delete(entryPath);
        setRecoveryEntries((prev) => prev.filter((e) => e.path !== entryPath));
        setStatus(`discarded recovery entry ${entryPath}`);
      } catch (err) {
        if (isUnauthorizedError(err)) {
          setStatus("unauthorized (401): check bearer token");
        } else {
          setStatus(`discard failed: ${errorMessage(err)}`);
        }
      } finally {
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
      <input
        class="path"
        type="text"
        value={path}
        onInput={(e) => setPath(e.currentTarget.value)}
      />
      <button type="button" onClick={() => void openFileAtPath(path)}>
        Open
      </button>
      <button type="button" onClick={() => void save()}>
        Save
      </button>
      <span class="status">{status}</span>
    </header>
    {conflict !== null && (
      <div class="conflict-bar">
        <span>{conflict.message}</span>
        <button type="button" onClick={() => void openFileAtPath(conflict.path, true)}>
          Reload
        </button>
        <button type="button" onClick={() => void save(true)}>
          Overwrite
        </button>
        <button type="button" onClick={() => setConflict(null)}>
          Cancel
        </button>
      </div>
    )}
    {pendingClosePath !== null && (
      <div class="conflict-bar">
        <span>unsaved changes in {pendingClosePath}</span>
        <button type="button" onClick={() => closeTabByPath(pendingClosePath)}>
          Confirm close
        </button>
        <button type="button" onClick={() => setPendingClosePath(null)}>
          Cancel
        </button>
      </div>
    )}
    <div class="main-split">
      <aside class="filetree">
        <FileTree
          onOpenFile={(p) => void openFileAtPath(p)}
          refreshSignal={treeRefresh}
          showHidden={showHidden}        />
      </aside>
      <div class="main-col">
        <Tabs
          tabs={storeState.tabs}
          activePath={storeState.activePath}
          onSelect={(p) => void selectTabByPath(p)}
          onClose={(p) => closeTabByPath(p)}
          onRefresh={() => handleRefresh()}
          onDirtyCloseAttempt={(p) => handleDirtyCloseAttempt(p)}
        />
        <div class="editor-host" ref={hostRef} />
        {recoveryEntries.length > 0 && (
          <RecoveryPanel
            entries={recoveryEntries}
            busy={recoveryBusy}
            onRestore={(item) => void handleRecoveryRestore(item)}
            onDiscard={(item) => void handleRecoveryDiscard(item)}
            onClose={handleRecoveryClose}
          />
        )}
      </div>
    </div>
  </div>
);
}
