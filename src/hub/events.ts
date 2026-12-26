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

  const send = (client: WebSocket, frame: ServerFrame): void => {
    if (client.readyState !== WebSocket.OPEN) return;
    // backpressure: drop only droppable "fs" metadata; resync/pong always go
    if (frame.type === "fs" && client.bufferedAmount > MAX_CLIENT_BUFFERED) return;
    client.send(JSON.stringify(frame));
  };

  const ensureWatch = (wid: string, st: WidState): void => {
    if (st.unsub !== null || st.watching) return; // one watcher per wid (neon R2-1)
    st.watching = true;
    void workspace
      .watch(".", (e) => {
        const frame: ServerFrame = {
          wid,
          type: "fs",
          seq: ++st.seq,
          payload: { path: e.filename ?? "", kind: e.kind },
        };
        for (const client of st.sockets) send(client, frame);
      })
      .then((unsub) => {
        st.unsub = unsub;
        st.watching = false;
        // the last client may have left while the watch was still resolving
        releaseIfIdle(wid, st);
      })
      .catch((err: unknown) => {
        st.watching = false;
        log.error(`[events] watch failed: ${err instanceof Error ? err.message : String(err)}`);
        if (st.sockets.size === 0) states.delete(wid);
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
    wss.handleUpgrade(req, socket, head, (client) => {
      client.on("error", () => {
        client.terminate(); // unhandled 'error' events crash the process (neon R2-4)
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
            st = { seq: 0, sockets: new Set(), unsub: null, watching: false };
            states.set(wid, st);
          }
          st.sockets.add(client);
          send(client, { wid, type: "resync", seq: st.seq });
          ensureWatch(wid, st);
        }
      });
      client.on("close", () => {
        for (const [wid, st] of states) {
          if (st.sockets.delete(client)) releaseIfIdle(wid, st);
        }
      });
    });
  });

  return wss;
}
