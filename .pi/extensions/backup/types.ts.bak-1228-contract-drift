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
}

export interface TerminalSession {
  readonly id: string;
  readonly info: TerminalInfo;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Subscribe to output; returns unsubscribe. */
  onData(cb: (chunk: string) => void): () => void;
  onState(cb: (s: TerminalState, note?: string) => void): () => void;
  /** Ring-buffer replay for (re)attach. */
  replay(): string;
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
