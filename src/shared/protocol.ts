/** Wire frames (plan.md §3). One JSON object per WS text message.
 *  /api/ws/term lands in M2/M5 — frame shapes fixed now so the client and the
 *  future ssh backend share one contract. /api/ws/fs-events is live from M0. */

// --- /api/ws/term (M2 local, M5 ssh) ---
export type TermClientFrame =
  | { t: "open"; wid: string; cols: number; rows: number }
  | { t: "i"; id: string; data: string }
  | { t: "resize"; id: string; cols: number; rows: number }
  | { t: "attach"; id: string }
  | { t: "close"; id: string }
  | { t: "reset"; id: string }
  | { t: "ping" };

export type TermServerFrame =
  | { t: "d"; id: string; data: string }
  | { t: "replay"; id: string; data: string }
  | { t: "clear"; id: string }
  | { t: "state"; id: string; s: unknown }
  | { t: "pong" };

// --- /api/ws/events (M0/M1: wid-multiplexed, per-wid monotonic seq) ---
export type EventsClientFrame =
  | { t: "subscribe"; wid: string }
  | { t: "unsubscribe"; wid: string }
  | { t: "ping" };

export type EventsServerFrame =
  | { wid: string; type: "fs"; seq: number; payload: { path: string; kind: "change" | "rename" } }
  | { wid: string; type: "resync"; seq: number }
  | { wid: string; type: "pong" }
  | { wid: string; type: "transport"; transport: "ssh" | "agent"; status: string; error?: string };

// --- workspace ids (M0 ships the local workspace only) ---
export const LOCAL_WID = "local";
