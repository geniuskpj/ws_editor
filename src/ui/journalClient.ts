export interface JournalClientOpts {
  wid: string;
  windowId: string;
  token: () => string;
  /** surfaces 409 mtime conflicts from journal PUTs (ds batchA #1) */
  onConflict?: (path: string, status: number) => void;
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
  attempts: number; // (helium V1) transient-failure retry cap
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
}

/** Browser-safe base64url meta encoder — Buffer is Node-only and must never
 *  appear in UI code (neon-app-std4 T1-1: App.tsx used Buffer.from and every
 *  journal PUT would throw ReferenceError at runtime). */
export function encodeJournalMeta(tab: JournalTabRef): string {
  return buildMetaHeader(tab);
}function putUrl(wid: string, windowId: string): string {
  // DEBUG-LATER: confirm exact PUT route path with server contract
  return `/api/journal/entry?wid=${encodeURIComponent(wid)}&windowId=${encodeURIComponent(windowId)}`;
}

export function initJournalClient(opts: JournalClientOpts): void {
  cfg = opts;
}

export async function listEntries(): Promise<JournalEntryLite[]> {
  const c = requireCfg();
  const url = `/api/journal/entries?wid=${encodeURIComponent(c.wid)}&windowId=${encodeURIComponent(c.windowId)}`;  let res = await fetch(url, {
    headers: { Authorization: `Bearer ${c.token()}` },
  });
  // (helium v1-harness) drainPath retries 401 once — listEntries must too
  if (res.status === 401) {
    res = await fetch(url, { headers: { Authorization: `Bearer ${c.token()}` } });
  }
  if (!res.ok) throw new Error(`listEntries failed: ${res.status}`);
  const data = (await res.json()) as { entries?: RawJournalEntry[] };
  // (ds batchA #10) defensive: a malformed body must not become a TypeError
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  return entries.map((e) => ({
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
    st.queued = undefined; // ds batchA #4: stale drainPath must not re-drain
    // (helium v1-harness) keep the map entry until the DELETE SUCCEEDS — a
    // 401/failure must not wipe local state while the server entry survives
    st.timer = undefined;
  } else {
    // no queued state — still proceed with the server DELETE (idempotent)
  }
  const url =
    `/api/journal/entry?wid=${encodeURIComponent(c.wid)}` +
    `&windowId=${encodeURIComponent(c.windowId)}` +
    `&path=${encodeURIComponent(path)}` +
    `&rev=${encodeURIComponent(String(rev))}`;
  let res = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${c.token()}` },
  });
  // (helium v1-harness) one refreshed-token retry, matching drainPath
  if (res.status === 401) {
    res = await fetch(url, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${c.token()}` },
    });
  }
  if (!res.ok) {
    // (helium v1-harness) delete failed server-side — keep any live state so
    // the queued path state is not silently diverged from the server
    throw new Error(`remove failed: ${res.status}`);
  }
  if (st) states.delete(path);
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
      attempts: 0,
    };
    states.set(tab.path, st);
  }

  // Identical-text no-op against queued, in-flight, or last-acked snapshot
  // (ds batchA #8 + neon-rerun: preserve onAck AND fire it on already-durable
  // text — a dropped ack hangs callers awaiting persistence)
  if (st.queued) {
    if (st.queued.text === text) {
      st.queued.onAck = onAck ?? st.queued.onAck;
      return;
    }
  } else if (st.inFlight) {
    if (st.inFlightText === text) {
      onAck?.(); // same text is on the wire — its failure requeues anyway
      return;
    }
  } else if (st.lastAckedText === text) {
    onAck?.(); // already persisted in the journal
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

  let settled = false;
  try {
    // (helium V4) a PUT completing after remove() must not retry/ack/conflict
    const live = (): boolean => states.get(path) === st;
    let res = await fetch(putUrl(payload.tab.wid, c.windowId), {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${c.token()}`,
        "x-wsed-meta": buildMetaHeader(payload.tab),
      },
      body: payload.text,
    });
    // (ds batchA #6) token may have been refreshed since enqueue — one retry on 401
    if (res.status === 401 && live()) {
      res = await fetch(putUrl(payload.tab.wid, c.windowId), {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${c.token()}`,
          "x-wsed-meta": buildMetaHeader(payload.tab),
        },
        body: payload.text,
      });
    }
    if (!live()) return; // (helium V4) removed/superseded — no ack, no conflict
    if (res.ok) {
      st.lastAckedText = payload.text; // (ds batchA #10) res.ok, not === 200
      payload.onAck?.();
      settled = true;
      st.attempts = 0;
    } else if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      // (neon-rerun FIX) permanent 4xx ONLY — the previous `>= 400` condition
      // swallowed ALL 5xx into this branch and silently dropped unsaved text
      // (helium v1-harness) a persistent 401 must surface too, not drop silently
      c.onConflict?.(payload.tab.path, res.status);
      settled = true;
    }
    // 408/429/5xx fall through: transient — requeued below with a cap
  } catch {
    // (ds batchA #1) network failure — payload requeued below with a cap
  } finally {
    st.inFlight = false;
    st.inFlightText = undefined;
    // (ds batchA #4) the map entry may have been remove()d while in flight —
    // a stale state object must not resurrect ops or re-drain
    if (states.get(path) !== st) return;
    // `as` defeats CFA narrowing from the pre-try `st.queued = undefined`
    const queued = st.queued as PendingPayload | undefined;
    if (!settled && queued === undefined) {
      // (ds batchA #1/#7 + helium V1) restore the payload and retry with
      // debounce backoff — capped, so a dead server cannot retry forever
      st.attempts += 1;
      if (st.attempts > 5) {
        // (helium generic-harness) reset so the NEXT user edit starts a fresh
        // retry budget — otherwise the path is locked out forever
        st.attempts = 0;
        c.onConflict?.(payload.tab.path, 0); // 0 = gave up (transport)
        return;
      }
      st.queued = payload;
      if (st.firstDirtyMs === undefined) st.firstDirtyMs = Date.now();
      // (helium V6) respect the 15s flush ceiling even in the retry path
      const ceilingLeft = Math.max(0, CEILING_MS - (Date.now() - st.firstDirtyMs));
      st.timer = window.setTimeout(() => {
        void drainPath(path);
      }, Math.min(debounceMsForSize(payload.bytes), ceilingLeft));
    } else if (queued !== undefined) {
      // (ds batchA #7) queued during flight — debounce, not an immediate drain
      st.timer = window.setTimeout(() => {
        void drainPath(path);
      }, debounceMsForSize(queued.bytes));
    } else {
      st.attempts = 0; // settled clean
    }
  }
}export function flushPending(): void {
  if (!cfg) return;
  const c = cfg;

  for (const [path, st] of states) {
    const payload = st.queued;
    if (!payload) continue;
    if (st.inFlight) continue; // (ds batchA #3) an in-flight PUT must not race the flush PUT
    if (payload.bytes > KEEPALIVE_MAX_BYTES) {
      // (ds batchA #2) too big for keepalive — RE-ARM the timer so the op is
      // not stranded forever when the page survives (pagehide often does)
      if (st.timer === undefined) {
        st.timer = window.setTimeout(() => {
          void drainPath(path);
        }, debounceMsForSize(payload.bytes));
      }
      continue;
    }
    if (payload.text === st.lastAckedText) continue;

    // clear the timer only now — the flush send is actually happening
    if (st.timer !== undefined) {
      clearTimeout(st.timer);
      st.timer = undefined;
    }
    st.queued = undefined;
    st.firstDirtyMs = undefined;
    // (helium V3) the keepalive PUT is a real in-flight op — mark it so a
    // surviving page's drainPath cannot invert stale-over-new against it
    st.inFlight = true;
    st.inFlightText = payload.text;

    const restore = (): void => {
      // (helium V2 + neon-rerun) a restored payload MUST carry a timer, and it
      // must NEVER clobber a NEWER queued payload (v2 was lost to stale v1)
      if (states.get(path) !== st) return;
      if (st.queued === undefined) st.queued = payload;
      if (st.firstDirtyMs === undefined) st.firstDirtyMs = Date.now();
      if (st.timer === undefined) {
        st.timer = window.setTimeout(() => {
          void drainPath(path);
        }, debounceMsForSize((st.queued ?? payload).bytes));
      }
    };
    try {
      void fetch(putUrl(payload.tab.wid, c.windowId), {
        method: "PUT",
        keepalive: true,
        headers: {
          Authorization: `Bearer ${c.token()}`,
          "x-wsed-meta": buildMetaHeader(payload.tab),
        },
        body: payload.text,
      })
        .then((res) => {
          if (states.get(path) !== st) return; // removed while in flight
          st.inFlight = false;
          st.inFlightText = undefined;
          if (res.ok) {
            st.lastAckedText = payload.text;
            payload.onAck?.();
            // (neon-rerun) an edit queued during the keepalive PUT needs a
            // drain timer — acking alone strands it until the next edit
            if (st.queued !== undefined && st.timer === undefined) {
              st.timer = window.setTimeout(() => {
                void drainPath(path);
              }, debounceMsForSize(st.queued.bytes));
            }
          } else {
            restore(); // non-ok on a surviving page — retry via the queue
          }
        })
        .catch(() => {
          st.inFlight = false;
          st.inFlightText = undefined;
          restore(); // (ds batchA #2) unload fetch failed — retry via the queue
        });
    } catch {
      st.inFlight = false;
      st.inFlightText = undefined;
      restore();
    }
  }
}
