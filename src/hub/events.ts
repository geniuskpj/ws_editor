/** Multiplexed fs-events WebSocket hub (planm1.md §4, plan.md §12).
 *  One connection, frames carry {wid, type, seq, ...}; per-wid monotonic seq;
 *  subscribe answers with {type:"resync", seq} FIRST — clients drop buffered
 *  frames with seq < that watermark. fs frames are droppable metadata:
 *  per-client backpressure drops ONLY "fs" frames past 4MB buffered; resync/
 *  pong always go through. Hardened per neon review-r2 (watcher-duplication
 *  race, URL/JSON crash guards, client error handlers, timing-safe token). */
import { timingSafeEqual } from "node:crypto";
import type { ServerType } from "@hono/node-server";
import { WebSocketServer, WebSocket } from "ws";
import { buildAllowlist } from "../middleware/requestGate";
import { isLoopbackHost, originAllowed, parseOrigin } from "../shared/net";
import { log } from "../shared/log";
import { LOCAL_WID } from "../shared/protocol";
import type { LocalWorkspace } from "../workspace/local";

const MAX_CLIENT_BUFFERED = 4 * 1024 * 1024;
const STREAM_IDLE_NONE = 0; // fs frames have no idle guard here (watch is push-based)

type ServerFrame =
  | { wid: string; type: "fs"; seq: number; payload: { path: string; kind: "change" | "rename" } }
  | { wid: string; type: "resync"; seq: number }
  | { wid: string; type: "pong" };

interface WidState {
  seq: number;
  sockets: Set<WebSocket>;
  unsub: (() => void) | null;
  /** true while workspace.watch() is still resolving — prevents duplicate watchers. */
  watching: boolean;
}

function originOk(origin: string | undefined, originExtra: readonly string[]): boolean {
  if (origin === undefined) return true; // non-browser client (M0-simple)
  const parsed = parseOrigin(origin);
  if (parsed !== null && isLoopbackHost(parsed.host)) return true;
  if (parsed === null) return false;
  return originAllowed(buildAllowlist(originExtra), origin);
}

function tokenMatches(got: string, expected: string): boolean {
  const a = Buffer.from(got, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function attachEventsHub(
  server: ServerType,
  workspace: LocalWorkspace,
  opts: { token: string; originExtra: readonly string[] },
): WebSocketServer {
  if (opts.token === "") throw new Error("attachEventsHub requires a non-empty token");
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 + 4096 });
  const states = new Map<string, WidState>();
  // (ds events #1) per-wid seq counters MUST outlive WidState — deleting the
  // state on last-socket-close reset seq to 0, colliding with delivered seqs
  const seqs = new Map<string, number>();

  const send = (client: WebSocket, frame: ServerFrame): void => {
    if (client.readyState !== WebSocket.OPEN) return;
    // (ds events #4) backpressure: resync is the only must-deliver frame —
    // droppable fs AND pong both yield under buffer pressure
    if (frame.type !== "resync" && client.bufferedAmount > MAX_CLIENT_BUFFERED) return;
    try {
      // (ds events #5) a throwing send must not abort the fan-out loop
      client.send(JSON.stringify(frame), (err) => {
        if (err) client.terminate();
      });
    } catch {
      client.terminate();
    }
  };

  const ensureWatch = (wid: string, st: WidState): void => {
    if (st.unsub !== null || st.watching) return; // one watcher per wid (neon R2-1)
    st.watching = true;
    void workspace
      .watch(".", (e) => {
        // (ds events #1) seq lives in the outliving map, never resets to 0
        const seq = (seqs.get(wid) ?? 0) + 1;
        seqs.set(wid, seq);
        st.seq = seq;
        const frame: ServerFrame = {
          wid,
          type: "fs",
          seq,
          payload: { path: e.filename ?? "", kind: e.kind },
        };
        for (const client of st.sockets) send(client, frame);
      })
      .then((unsub) => {
        st.unsub = unsub;
        st.watching = false;
        // (ds events #3) fs changes during the subscriber-less gap between the
        // resync frame and watcher attach never bumped seq — jump the watermark
        // and re-notify so clients know to re-read instead of trusting continuity
        const next = (seqs.get(wid) ?? 0) + 1;
        seqs.set(wid, next);
        st.seq = next;
        const resync: ServerFrame = { wid, type: "resync", seq: next };
        for (const client of st.sockets) send(client, resync);
        // the last client may have left while the watch was still resolving
        releaseIfIdle(wid, st);
      })
      .catch((err: unknown) => {
        // (ds events #2) watch failure = the client is blind — tell it, and
        // clean the state regardless of socket count (no leaking st.unsub=null)
        st.watching = false;
        log.error(`[events] watch failed: ${err instanceof Error ? err.message : String(err)}`);
        for (const client of st.sockets) {
          try {
            client.close(1011, "watch failed");
          } catch {
            client.terminate();
          }
        }
        st.sockets.clear();
        states.delete(wid);
      });
  };

  const releaseIfIdle = (wid: string, st: WidState): void => {
    if (st.sockets.size === 0 && st.unsub !== null && !st.watching) {
      st.unsub();
      st.unsub = null;
      states.delete(wid);
    }
  };

  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost"); // malformed URLs must not crash (neon R2-2)
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/api/ws/events") return; // let other listeners handle theirs
    const origin = req.headers.origin;
    if (!originOk(origin, opts.originExtra)) {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get("token");
    if (token === null || !tokenMatches(token, opts.token)) {
      socket.destroy();
      return;
    }
    // (neon-ev HIGH) dead-peer detection: ws has no server heartbeat by
    // default — half-open TCP peers held sockets + watchers + memory forever.
    // 30s ping; a peer missing one pong is terminated (close handler cleans up).
    const clientMeta = new WeakMap<WebSocket, { alive: boolean }>();
    const heartbeat = setInterval(() => {
      for (const st of states.values()) {
        for (const client of st.sockets) {
          const meta = clientMeta.get(client);
          if (meta === undefined) continue;
          if (!meta.alive) {
            client.terminate();
            continue;
          }
          meta.alive = false;
          client.ping();
        }
      }
    }, 30_000);
    heartbeat.unref?.(); // must never hold the process open (test runners hang)
    wss.on("close", () => clearInterval(heartbeat));

    wss.handleUpgrade(req, socket, head, (client) => {
      clientMeta.set(client, { alive: true });
      client.on("pong", () => {
        const meta = clientMeta.get(client);
        if (meta !== undefined) meta.alive = true;
      });
      client.on("error", (err) => {
        // unhandled 'error' events crash the process (neon R2-4); oversize
        // frames get a clean 1009 where possible (neon-ev LOW)
        if (err.message.includes("oversize") || err.message.includes("Max payload")) {
          client.close(1009, "message too big");
        } else {
          client.terminate();
        }
      });
      client.on("message", (data: unknown) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(data));
        } catch {
          return;
        }
        if (typeof parsed !== "object" || parsed === null) return; // JSON "null" guard (neon R2-3)
        const frame = parsed as { t?: string; wid?: unknown };
        if (frame.t === "ping") {
          send(client, { wid: "", type: "pong" });
          return;
        }
        if ((frame.t === "subscribe" || frame.t === "unsubscribe") && typeof frame.wid === "string") {
          const wid = frame.wid;
          if (wid !== LOCAL_WID) return; // remote wids arrive with M4/M4b
          if (frame.t === "unsubscribe") {
            const st = states.get(wid);
            if (st === undefined) return; // no state allocation on absent wid (neon R2-8)
            st.sockets.delete(client);
            releaseIfIdle(wid, st);
            return;
          }
          let st = states.get(wid);
          if (st === undefined) {
            // (helium V5) seed from the OUTLIVING seq map — a fresh WidState
            // with seq 0 would emit a resync watermark BEHIND delivered seqs
            st = { seq: seqs.get(wid) ?? 0, sockets: new Set(), unsub: null, watching: false };
            states.set(wid, st);
          }
          st.sockets.add(client);
          send(client, { wid, type: "resync", seq: st.seq });
          ensureWatch(wid, st);
        }
      });
      client.on("close", () => {
        clientMeta.delete(client);
        for (const [wid, st] of states) {
          if (st.sockets.delete(client)) releaseIfIdle(wid, st);
        }
      });
    });
  });

  return wss;
}
