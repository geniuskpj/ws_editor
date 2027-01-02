/** Terminal routes + dedicated WS transport (planm2.md commit 3, D2/D5).
 *  REST under /api/terminal/* (requestGate-protected like all /api routes).
 *  WS at /api/ws/terminal: NO token in the URL — the first frame within
 *  attachTimeoutMs must be {t:"attach", token, id, after} (D5); loopback +
 *  origin are enforced at upgrade time; <= pendingCap unauthenticated
 *  sockets. Frames per the planm2 wire spec; data is base64 (binary-safe). */
import { createHash, timingSafeEqual } from "node:crypto";
import type { ServerType } from "@hono/node-server";
import { WebSocketServer, WebSocket } from "ws";
import { AppError } from "../shared/errors";
import { log } from "../shared/log";
/** (M6 lazy hub) the structural surface the routes consume — LocalTerminal
   *  and LazyTerminalHub both satisfy it. */
/** (M6 lazy hub) the per-session surface the WS attach path consumes —
 *  structurally satisfied by LocalSession (terminal/local). */
export interface TerminalSessionLike {
  readonly id: string;
  readonly info: import("../terminal/types").TerminalInfo;
  /** (byte cursor) the ack clamp + overlap trim read this */
  readonly totalEver: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(cb: (chunk: string) => void): () => void;
  onState(cb: (s: import("../terminal/types").TerminalState, note?: string) => void): () => void;
  replayFrom(after: number | null): { data: string; from: number; next: number; truncated: boolean };
  close(): Promise<void>;
}

export interface TerminalHubLike {
  open(opts: { cols: number; rows: number }): Promise<{
    id: string;
    info: { id: string; state: string; backend: string };
  }>;
  sessions(): readonly { id: string; state: string; backend: string }[];
  session(id: string): TerminalSessionLike | null;
  close(id: string): Promise<void>;
  reset(id: string): Promise<void>;
}
import { isLoopbackHost, originAllowed, parseOrigin } from "../shared/net";
import { buildAllowlist } from "../middleware/requestGate";

const FRAME_MAX = 24 * 1024;
const ATTACH_TIMEOUT_MS = 3_000;
const PENDING_CAP = 8;
const UNACKED_LIMIT = 64 * 1024;
const ACK_STALL_MS = 10_000;

function tokenMatches(got: string, expected: string): boolean {
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(expected).digest();
  return a.length === b.length && timingSafeEqual(a, b);
}

export function attachTerminalRoutes(
  server: ServerType,
  app: { get: (p: string, h: unknown) => void; post: (p: string, h: unknown) => void; delete: (p: string, h: unknown) => void },
  hub: TerminalHubLike,
  opts: { token: string; originExtra: readonly string[]; host: string; attachTimeoutMs?: number; pendingCap?: number },
): void {
  // (planm2 D5) the terminal is arbitrary code execution behind the token —
  // loopback-only binds only; non-loopback disables the terminal entirely
  if (!isLoopbackHost(opts.host)) {
    log.info("[terminal] disabled (non-loopback bind)");
    return;
  }

  const attachTimeout = opts.attachTimeoutMs ?? ATTACH_TIMEOUT_MS;
  const pendingCap = opts.pendingCap ?? PENDING_CAP;

  app.get("/api/terminal/sessions", (c: { json: (v: unknown) => Response }) => c.json({ sessions: hub.sessions() }));

  app.post("/api/terminal/sessions", async (c: { req: { json: () => Promise<unknown> }; json: (v: unknown) => Response }) => {
    // (neon-rt T1-4) a valid JSON `null` body survived the catch and crashed
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as { cols?: unknown; rows?: unknown };
    const cols = typeof body.cols === "number" && Number.isFinite(body.cols) ? Math.floor(body.cols) : 80;
    const rows = typeof body.rows === "number" && Number.isFinite(body.rows) ? Math.floor(body.rows) : 24;
    if (cols < 2 || cols > 500 || rows < 1 || rows > 200) {
      throw AppError.badRequest("cols must be 2-500, rows 1-200");
    }
    const session = await hub.open({ cols, rows });
    return c.json({ id: session.id, info: session.info });
  });

  app.delete("/api/terminal/sessions/:id", (c: { req: { param: (k: string) => string }; json: (v: unknown) => Response }) => {
    const id = c.req.param("id");
    void hub.close(id); // idempotent (planm2 D3)
    return c.json({ closed: true, id });
  });

  app.post("/api/terminal/sessions/:id/reset", (c: { req: { param: (k: string) => string }; json: (v: unknown) => Response }) => {
    const id = c.req.param("id");
    void hub.reset(id).catch(() => {}); // unknown id → no-op reset (D3)
    return c.json({ resetting: true, id });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: FRAME_MAX });
  let pending = 0;

  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/api/ws/terminal") return; // other listeners own theirs
    // (planm2 D5) loopback + origin enforced at upgrade time
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const parsed = parseOrigin(origin);
      // (neon-rt T1-3) honor originExtra on the WS upgrade too, not just REST
      const allowed =
        (parsed !== null && isLoopbackHost(parsed.host)) ||
        (parsed !== null && originAllowed(buildAllowlist(opts.originExtra), origin));
      if (!allowed) {
        socket.destroy();
        return;
      }
    }
    // (neon-rt T1-1/T1-2) pending counts unauthenticated sockets only:
    // released at successful bind, socket close, or handleUpgrade abort —
    // the old code decremented at handshake (bypassing the cap) and leaked
    // on aborted upgrades (permanent DoS)
    if (pending >= pendingCap) {
      socket.destroy();
      return;
    }
    pending += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      pending = Math.max(0, pending - 1);
    };
    socket.once("close", release); // covers the handleUpgrade-abort case too
    wss.handleUpgrade(req, socket, head, (client) => {
      client.once("bind", () => {
        release(); // authenticated — no longer pending
      });
      client.once("close", release);
      handleAttach(client, release);
    });
  });

  function handleAttach(client: WebSocket, release: () => void): void {
    let bound = false;
    let unsubData: (() => void) | null = null;
    let unsubState: (() => void) | null = null;
    let ackNext = 0;
    let lastAckAt = Date.now();
    let session: TerminalSessionLike | null = null;

    const fail = (reason: string): void => {
      try {
        client.close(1008, reason.slice(0, 100));
      } catch {
        client.terminate();
      }
      // (neon-rt T1-5) a stalled peer may never complete the close handshake
      setTimeout(() => client.terminate(), 500).unref?.();
    };

    const attachTimer = setTimeout(() => {
      if (!bound) fail("attach frame timeout");
    }, attachTimeout);
    attachTimer.unref?.();

    const send = (frame: object): void => {
      if (client.readyState !== WebSocket.OPEN) return;
      client.send(JSON.stringify(frame));
    };

    client.on("error", () => client.terminate());
    client.on("close", () => {
      clearTimeout(attachTimer);
      unsubData?.();
      unsubState?.();
    });

    client.on("message", (raw: Buffer) => {
      let frame: {
        t?: string;
        token?: unknown;
        id?: unknown;
        after?: unknown;
        at?: unknown;
        b64?: unknown;
        next?: unknown;
        cols?: unknown;
        rows?: unknown;
      };
      try {
        frame = JSON.parse(String(raw));
        // (neon-rt T2-1 CRITICAL) JSON.parse("null")/"5"/"\"s\"" are VALID —
        // a non-object frame threw TypeError on frame.t and CRASHED the
        // message listener (uncaught under node:test → frames died)
        if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
          fail("bad frame");
          return;
        }
      } catch (err) {
        fail(`bad json: ${err instanceof Error ? err.message.slice(0, 40) : "parse"}`);
        return;
      }

      // ---- attach gate: the FIRST frame must carry the token ----
      if (!bound) {
        if (frame.t !== "attach") {
          fail("attach frame required");
          return;
        }
        if (typeof frame.token !== "string" || !tokenMatches(frame.token, opts.token)) {
          clearTimeout(attachTimer);
          fail("token rejected");
          return;
        }
        if (typeof frame.id !== "string" || frame.id === "") {
          fail("attach id required");
          return;
        }
        const target = hub.session(frame.id);
        if (target === null) {
          clearTimeout(attachTimer);
          fail("unknown session");
          return;
        }
        bound = true;
        client.emit("bind"); // (neon-rt T1-1) release the pending slot
        // (planm2 wire spec) replay + live subscribe share one ordered cursor
        const after = typeof frame.after === "number" && Number.isFinite(frame.after) ? frame.after : null;
        const replay = target.replayFrom(after);
        // (neon-rt T2-3) ack cursor starts at the replay point; the stale-
        // ack ignore + stall detector need a defined baseline
        ackNext = replay.next;
        lastAckAt = Date.now();
        session = target;
        // (W-05 race fix) the session may flush a PENDING chunk after attach
        // that overlaps the replay window — deliver only the uncovered tail
        const attachCursor = replay.next;
        unsubData = target.onData((chunk) => {
          // (neon-rt T2-2) byte-accurate overlap trim: chunk → Buffer FIRST,
          // slice bytes (at is a UTF-8 byte cursor; string slicing mixed
          // UTF-16 indices with byte offsets and corrupted multibyte output)
          const buf = Buffer.from(chunk, "utf8");
          const at = target.totalEver - buf.length;
          let out: Buffer = buf;
          let start = at;
          if (at < attachCursor) {
            const skip = attachCursor - at;
            if (skip >= buf.length) return; // fully covered by replay
            out = buf.subarray(skip);
            start = attachCursor;
          }
          send({ t: "data", at: start, b64: out.toString("base64") });
          // (planm2 D3) unacked-output backpressure: stall → detach
          if (target.totalEver - ackNext > UNACKED_LIMIT && Date.now() - lastAckAt > ACK_STALL_MS) {
            fail("ack stall");
          }
        });
        unsubState = target.onState((s, note) => {
          send({ t: "exit", code: s === "closed" ? 0 : null, reason: note ?? s });
        });
        send({
          t: "ready",
          from: replay.from,
          next: replay.next,
          truncated: replay.truncated,
        });
        if (replay.data.length > 0) {
          send({ t: "data", at: replay.from, b64: Buffer.from(replay.data, "utf8").toString("base64") });
        }
        return;
      }

      // ---- bound frames ----
      if (frame.t === "data") {
        if (typeof frame.b64 !== "string") {
          fail("data.b64 required");
          return;
        }
        const text = Buffer.from(frame.b64, "base64").toString("utf8");
        if (Buffer.byteLength(text, "utf8") > 16 * 1024) {
          fail("data frame over 16KiB");
          return;
        }
        session!.write(text);
        return;
      }
      if (frame.t === "resize") {
        if (typeof frame.cols !== "number" || typeof frame.rows !== "number" || frame.cols < 2 || frame.cols > 500 || frame.rows < 1 || frame.rows > 200) {
          fail("resize cols/rows out of range");
          return;
        }
        session!.resize(Math.floor(frame.cols), Math.floor(frame.rows));
        return;
      }
      if (frame.t === "ack") {
        // (neon-rt T2-3) clamp to totalEver — an unbounded client ack would
        // disable the stall detector forever
        if (typeof frame.next !== "number" || !Number.isFinite(frame.next) || frame.next < ackNext || frame.next > session!.totalEver) {
          return; // stale/dup/bogus ack — ignore
        }
        ackNext = frame.next;
        lastAckAt = Date.now();
        return;
      }
      fail(`unknown frame ${String(frame.t).slice(0, 20)}`);
    });
  }
}
