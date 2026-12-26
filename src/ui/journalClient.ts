export interface JournalClientOpts {
  wid: string;
  windowId: string;
  token: () => string;
}

export interface JournalEntryLite {
  path: string;
  text: string;
  mtimeBase: number;
  sizeBase: number;
  rev: number;
  updatedAt: number;
}

export interface JournalTabRef {
  wid: string;
  path: string;
  mtimeBase: number;
  sizeBase: number;
}

interface RawJournalEntry {
  path: string;
  base: { mtimeMs: number; size: number; sha256: string };
  text: string;
  rev: number;
  updatedAt: number;
}

interface PendingPayload {
  tab: JournalTabRef;
  text: string;
  bytes: number;
  onAck: (() => void) | undefined;}

interface PathState {
  timer: number | undefined;
  firstDirtyMs: number | undefined;
  inFlight: boolean;
  inFlightText: string | undefined;
  lastAckedText: string | undefined;
  queued: PendingPayload | undefined;
}

const CEILING_MS = 15_000;
const KEEPALIVE_MAX_BYTES = 64 * 1024;
const encoder = new TextEncoder();
const states = new Map<string, PathState>();

let cfg: JournalClientOpts | undefined;

function requireCfg(): JournalClientOpts {
  if (!cfg) throw new Error("journalClient not initialized");
  return cfg;
}

function debounceMsForSize(bytes: number): number {
  if (bytes <= 256 * 1024) return 1_000;
  if (bytes <= 1024 * 1024) return 2_000;
  if (bytes <= 5 * 1024 * 1024) return 5_000;
  return 10_000;
}

function encodeBase64UrlJson(obj: unknown): string {
  const bytes = encoder.encode(JSON.stringify(obj));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function buildMetaHeader(tab: JournalTabRef): string {
  // DEBUG-LATER: compute real sha256 and pass live cursor/scroll from editor
  return encodeBase64UrlJson({
    path: tab.path,
    mtimeMs: tab.mtimeBase,
    size: tab.sizeBase,
    sha256: "",
    cursor: 0,
    scroll: 0,
  });
}function putUrl(wid: string, windowId: string): string {
  // DEBUG-LATER: confirm exact PUT route path with server contract
  return `/api/journal/entry?wid=${encodeURIComponent(wid)}&windowId=${encodeURIComponent(windowId)}`;
}

export function initJournalClient(opts: JournalClientOpts): void {
  cfg = opts;
}

export async function listEntries(): Promise<JournalEntryLite[]> {
  const c = requireCfg();
  const url = `/api/journal/entries?wid=${encodeURIComponent(c.wid)}&windowId=${encodeURIComponent(c.windowId)}`;  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${c.token()}` },
  });
  if (!res.ok) throw new Error(`listEntries failed: ${res.status}`); // DEBUG-LATER: structured error handling
  const data = (await res.json()) as { entries: RawJournalEntry[] };
  return data.entries.map((e) => ({
    path: e.path,
    text: e.text,
    mtimeBase: e.base.mtimeMs,
    sizeBase: e.base.size,
    rev: e.rev,
    updatedAt: e.updatedAt,
  }));
}

export async function remove(path: string, rev: number): Promise<void> {
  const c = requireCfg();
  const st = states.get(path);
  if (st) {
    if (st.timer !== undefined) clearTimeout(st.timer);
    states.delete(path);
  }
  const url =
    `/api/journal/entry?wid=${encodeURIComponent(c.wid)}` +
    `&windowId=${encodeURIComponent(c.windowId)}` +
    `&path=${encodeURIComponent(path)}` +
    `&rev=${encodeURIComponent(String(rev))}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${c.token()}` },
  });
  if (!res.ok) throw new Error(`remove failed: ${res.status}`); // DEBUG-LATER: ignore 404 if desired
}

export function scheduleJournal(
  tab: JournalTabRef,
  text: string,
  onAck?: () => void,
): void {
  requireCfg();
  let st = states.get(tab.path);  if (!st) {
    st = {
      timer: undefined,
      firstDirtyMs: undefined,
      inFlight: false,
      inFlightText: undefined,
      lastAckedText: undefined,
      queued: undefined,
    };
    states.set(tab.path, st);
  }

  // Identical-text no-op against queued, in-flight, or last-acked snapshot
  if (st.queued) {
    if (st.queued.text === text) return;
  } else if (st.inFlight) {
    if (st.inFlightText === text) return;
  } else if (st.lastAckedText === text) {
    return;
  }

  const now = Date.now();
  const bytes = encoder.encode(text).byteLength;
  st.queued = { tab, text, bytes, onAck };
  if (st.firstDirtyMs === undefined) st.firstDirtyMs = now;

  if (st.inFlight) return;

  const baseDelay = debounceMsForSize(bytes);
  const ceilingLeft = Math.max(0, CEILING_MS - (now - st.firstDirtyMs));
  const delay = Math.min(baseDelay, ceilingLeft);

  if (st.timer !== undefined) clearTimeout(st.timer);
  st.timer = window.setTimeout(() => {
    void drainPath(tab.path);
  }, delay);
}

async function drainPath(path: string): Promise<void> {
  const c = requireCfg();
  const st = states.get(path);
  if (!st || st.inFlight || !st.queued) return;

  if (st.timer !== undefined) {
    clearTimeout(st.timer);
    st.timer = undefined;
  }
  st.firstDirtyMs = undefined;

  const payload = st.queued;
  st.queued = undefined;
  if (payload.text === st.lastAckedText) return;

  st.inFlight = true;
  st.inFlightText = payload.text;

  try {
    const res = await fetch(putUrl(payload.tab.wid, c.windowId), {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${c.token()}`,
        "x-wsed-meta": buildMetaHeader(payload.tab),
      },
      body: payload.text,
    });
    if (res.status === 200) {
      st.lastAckedText = payload.text;
      payload.onAck?.();
    }
    // DEBUG-LATER: retry/backoff on 5xx or network failure
  } catch {
    // DEBUG-LATER: preserve payload or surface transient error
  } finally {
    st.inFlight = false;    st.inFlightText = undefined;
    if (st.queued) {
      // DEBUG-LATER: optionally re-apply debounce instead of immediate drain
      void drainPath(path);
    }
  }
}export function flushPending(): void {
  if (!cfg) return;
  const c = cfg;

  for (const [, st] of states) {
    if (st.timer !== undefined) {
      clearTimeout(st.timer);      st.timer = undefined;
    }
    const payload = st.queued;
    if (!payload) continue;
    if (payload.bytes > KEEPALIVE_MAX_BYTES) continue;
    if (payload.text === st.lastAckedText) continue;

    st.queued = undefined;
    st.firstDirtyMs = undefined;

    try {
      void fetch(putUrl(payload.tab.wid, c.windowId), {
        method: "PUT",
        keepalive: true,
        headers: {
          Authorization: `Bearer ${c.token()}`,
          "x-wsed-meta": buildMetaHeader(payload.tab),
        },
        body: payload.text,
      });
    } catch {
      // DEBUG-LATER: ignore unload fetch errors
    }
  }
}
