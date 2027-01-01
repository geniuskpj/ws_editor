/** Terminal contracts (plan.md §3, §10.3). M0 ships the contract + capability
 *  stub; the local hub lands in M2, the ssh2/agent backends in M5 (D8). */
export type TerminalState = "opening" | "ready" | "closed" | "failed";

export interface TerminalInfo {
  id: string;
  state: TerminalState;
  backend: "local" | "ssh" | "agent";
}

export interface TerminalCapabilities {
  interactive: boolean;
  resize: boolean;
  replay: boolean;
}

export interface TerminalSessionOptions {
  cols: number;
  rows: number;
  /** M5 note (D8): ssh/agent backends extend this with cwd/env/auth — the
   *  local hub ignores anything beyond cols/rows today. */
}

export interface TerminalSession {
  readonly id: string;
  readonly info: TerminalInfo;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Subscribe to output; returns unsubscribe. */
  onData(cb: (chunk: string) => void): () => void;
  onState(cb: (s: TerminalState, note?: string) => void): () => void;
  /** Convenience: full retained ring as one string (tests, logs). */
  replay(): string;
  /** (contract fix: review pass caught drift) Byte-accurate replay for
   *  (re)attach — bytes strictly AFTER the exclusive cursor `after` (null =
   *  all retained). Returns the replay payload, the cursor it starts at
   *  (`from`), the new live-subscribe cursor (`next`), and whether older
   *  bytes were evicted (client shows a gap marker). Cursor semantics per
   *  planm2 wire spec; routes.ts depends on this — NOT on replay(). */
  replayFrom(after: number | null): { data: string; from: number; next: number; truncated: boolean };
  close(): Promise<void>;
}

export interface TerminalHub {
  capabilities(): TerminalCapabilities;
  sessions(): readonly TerminalInfo[];
  open(opts: TerminalSessionOptions): Promise<TerminalSession>;
  reset(id: string): Promise<void>;
  close(id: string): Promise<void>;
  dispose(): Promise<void>;
}
