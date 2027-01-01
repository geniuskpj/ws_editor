export interface AgentPtyStream {
  write(s: string): void;
  onData(cb: (chunk: string) => void): () => void;
  onClose(cb: (note: string) => void): () => void; // (astra agent#6) M4b contract note: the channel MUST send an explicit exit kind ("exit"|"eof" for process exit) vs connection drops — classifyCloseNote maps exit/eof -> closed("process exited"), everything else -> failed("connection lost")
  resize(cols: number, rows: number): void;
  close(): void;
}

export type TerminalSessionState = "opening" | "open" | "closing" | "closed" | "failed";

export interface ReplayResult {  readonly data: string;
  readonly nextCursor: number;
  readonly truncated: boolean;
}

export interface TerminalSession {
  readonly id: string;
  readonly state: TerminalSessionState;
  readonly reason: string | null;
  readonly cursor: number;
  readonly createdAt: number;
  start(): Promise<void>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(reason?: string): Promise<void>;
  replayFrom(cursor: number): ReplayResult;
  onData(cb: (chunk: string, cursor: number) => void): () => void;
  onState(cb: (state: TerminalSessionState, reason?: string) => void): () => void;
}

export interface AgentTerminalSessionDeps {  readonly id: string;
  readonly openPty: (opts: { cols: number; rows: number }) => Promise<AgentPtyStream>;
  readonly cols: number;
  readonly rows: number;
  readonly now?: () => number;}

export const ALLOWED_TRANSITIONS: Readonly<
  Record<TerminalSessionState, ReadonlySet<TerminalSessionState>>
> = {
  opening: new Set<TerminalSessionState>(["open", "closing", "closed", "failed"]),
  open: new Set<TerminalSessionState>(["closing", "closed", "failed"]),
  closing: new Set<TerminalSessionState>(["closed", "failed"]),
  closed: new Set<TerminalSessionState>(),
  failed: new Set<TerminalSessionState>(),
};

const REPLAY_CAPACITY = 256 * 1024;
const COALESCE_MS = 30;
const COALESCE_BYTES = 16 * 1024;
const INPUT_CAP_BYTES = 64 * 1024;const FLOOD_LIMIT_BYTES = 4 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

class ByteRing {
  private readonly buf: Uint8Array;
  private head = 0;
  private size = 0;
  private total = 0;

  constructor(private readonly cap: number) {
    this.buf = new Uint8Array(cap);
  }

  get cursor(): number {
    return this.total;
  }

  push(bytes: Uint8Array): number {
    const n = bytes.byteLength;
    if (n === 0) return this.total;
    if (n >= this.cap) {      this.buf.set(bytes.subarray(n - this.cap), 0);
      this.head = 0;
      this.size = this.cap;
    } else {
      const writePos = (this.head + this.size) % this.cap;
      const first = Math.min(n, this.cap - writePos);
      this.buf.set(bytes.subarray(0, first), writePos);
      if (first < n) this.buf.set(bytes.subarray(first), 0);
      const nextSize = this.size + n;
      if (nextSize > this.cap) {
        this.head = (this.head + (nextSize - this.cap)) % this.cap;
        this.size = this.cap;
      } else {
        this.size = nextSize;
      }
    }
    this.total += n;
    return this.total;
  }

  replayFrom(cursor: number): ReplayResult {
    const min = this.total - this.size;
    const req = Number.isFinite(cursor) ? Math.max(0, Math.floor(cursor)) : 0;
    if (req >= this.total) return { data: "", nextCursor: this.total, truncated: false };
    const truncated = req < min;
    const from = truncated ? min : req;
    const len = this.total - from;
    const out = new Uint8Array(len);    const start = (this.head + (from - min)) % this.cap;
    const first = Math.min(len, this.cap - start);
    out.set(this.buf.subarray(start, start + first), 0);
    if (first < len) out.set(this.buf.subarray(0, len - first), first);
    let skip = 0;
    while (skip < out.length && ((out[skip] ?? 0) & 0xc0) === 0x80) skip++;
    return {      data: decoder.decode(skip > 0 ? out.subarray(skip) : out),
      nextCursor: this.total,
      truncated,
    };
  }
}

function assertDims(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
    throw new RangeError(`Invalid terminal dimensions: ${cols}x${rows}`);
  }
}

function classifyCloseNote(note: string): { state: "closed" | "failed"; reason: string } {
  if (/\b(exit|exited|eof)\b/i.test(note)) return { state: "closed", reason: "process exited" };
  return { state: "failed", reason: "connection lost" };
}

export class AgentTerminalSession implements TerminalSession {
  readonly id: string;
  readonly createdAt: number;
  private readonly openPty: (opts: { cols: number; rows: number }) => Promise<AgentPtyStream>;
  private readonly now: () => number;
  private readonly ring = new ByteRing(REPLAY_CAPACITY);
  private readonly dataListeners = new Set<(chunk: string, cursor: number) => void>();
  private readonly stateListeners = new Set<(state: TerminalSessionState, reason?: string) => void>();

  private _state: TerminalSessionState = "opening";
  private _reason: string | null = null;
  private cols: number;
  private rows: number;
  private stream: AgentPtyStream | null = null;
  private unsubData: (() => void) | null = null;
  private unsubClose: (() => void) | null = null;
  private startPromise: Promise<void> | null = null;
  private pendingChunks: string[] = [];
  private closePromise: Promise<void> | null = null;
  private pendingBytes = 0;
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(deps: AgentTerminalSessionDeps) {
    assertDims(deps.cols, deps.rows);
    this.id = deps.id;
    this.openPty = deps.openPty;
    this.cols = deps.cols;
    this.rows = deps.rows;
    this.now = deps.now ?? Date.now;
    this.createdAt = this.now();
  }

  get state(): TerminalSessionState { return this._state; }
  get reason(): string | null { return this._reason; }
  get cursor(): number { return this.ring.cursor; }

  start(): Promise<void> {
    if (this.startPromise !== null) return this.startPromise;
    if (this._state !== "opening") return Promise.resolve();
    const openCols = this.cols;
    const openRows = this.rows;
    this.startPromise = this.openPty({ cols: openCols, rows: openRows }).then(
      (stream) => {
        if (this._state !== "opening") {
          try { stream.close(); } catch { /* ignore */ }
          return;
        }
        // (astra agent#4) an init throw after a successful openPty must clean
        // up the stream and fail the session — not leave it dangling
        try {
          this.stream = stream;
          this.unsubData = stream.onData((chunk) => this.handleData(chunk));        this.unsubClose = stream.onClose((note) => this.handleStreamClose(note));          this.transition("open");
          if (this.cols !== openCols || this.rows !== openRows) {
            stream.resize(this.cols, this.rows);
          }
        } catch (err: unknown) {
          // (astra verify agent#3) finish() owns stream cleanup — a direct
          // close here double-closes and can bury the init-failure state
          this.finish("failed", "session init failed");
          throw err;
        }
      },
      (err: unknown) => {
        if (this._state === "opening") this.finish("failed", "connection lost");
        throw err;
      },
    );
    return this.startPromise;
  }  write(data: string): void {
    if (this._state !== "open" || this.stream === null) {
      throw new Error(`Cannot write in state "${this._state}"`);
    }
    if (encoder.encode(data).byteLength > INPUT_CAP_BYTES) {
      throw new RangeError(`Input exceeds ${INPUT_CAP_BYTES} byte cap`);
    }
    this.stream.write(data);
  }  resize(cols: number, rows: number): void {
    assertDims(cols, rows);
    this.cols = cols;
    this.rows = rows;
    if (this._state === "open" && this.stream !== null) this.stream.resize(cols, rows);
  }

  close(reason = "closed"): Promise<void> {
    // (astra verify agent#1) the promise is stored BEFORE transition() — a
    // closing subscriber calling close() re-entrantly must get THIS promise
    if (this.closePromise !== null) return this.closePromise;
    if (this._state === "closed" || this._state === "failed") {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => { release = resolve; });
    this.closePromise = promise;
    const wasOpening = this._state === "opening";
    this.transition("closing", reason);
    this.clearPending();
    this.finish("closed", reason);
    if (wasOpening && this.startPromise !== null) {
      // (astra verify agent#2) a close during openPty() resolves only after the
      // in-flight start settles and its cleanup ran — cap slots stay honest
      void this.startPromise.catch(() => {}).then(() => release());
    } else {
      release();
    }
    return promise;
  }

  replayFrom(cursor: number): ReplayResult { return this.ring.replayFrom(cursor); }

  onData(cb: (chunk: string, cursor: number) => void): () => void {
    if (this._state === "closed" || this._state === "failed") return () => {};
    this.dataListeners.add(cb);
    return () => { this.dataListeners.delete(cb); };
  }

  onState(cb: (state: TerminalSessionState, reason?: string) => void): () => void {
    if (this._state === "closed" || this._state === "failed") return () => {};
    this.stateListeners.add(cb);
    return () => { this.stateListeners.delete(cb); };
  }

  private handleData(chunk: string): void {
    if (this._state !== "open" || chunk.length === 0) return;
    const byteLen = encoder.encode(chunk).byteLength;
    // (astra agent#2) the flood kill guards UNSENT pending output — a 1s
    // cumulative window killed sessions for merely being busy
    if (this.pendingBytes + byteLen > FLOOD_LIMIT_BYTES) {
      this.clearPending();
      this.finish("failed", "output flood limit exceeded");
      return;
    }
    this.pendingChunks.push(chunk);
    this.pendingBytes += byteLen;
    if (this.pendingBytes >= COALESCE_BYTES) {
      this.flushOutput();
    } else if (this.coalesceTimer === null) {
      this.coalesceTimer = setTimeout(() => {
        this.coalesceTimer = null;
        this.flushOutput();
      }, COALESCE_MS);
    }
  }

  private handleStreamClose(note: string): void {
    if (this._state === "closed" || this._state === "failed") return;    this.flushOutput();
    if (this._state === "closing") {
      this.finish("closed", this._reason ?? "closed");
      return;
    }
    const mapped = classifyCloseNote(note);    this.finish(mapped.state, mapped.reason);
  }

  private flushOutput(): void {
    if (this.coalesceTimer !== null) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    if (this.pendingChunks.length === 0) return;
    const data = this.pendingChunks.length === 1 ? (this.pendingChunks[0] ?? "") : this.pendingChunks.join("");
    this.pendingChunks = [];
    this.pendingBytes = 0;
    const cursor = this.ring.push(encoder.encode(data));
    // (astra agent#1) one throwing subscriber must not block the others
    for (const cb of [...this.dataListeners]) {
      try { cb(data, cursor); } catch { /* listener error is the listener's */ }
    }
  }

  private clearPending(): void {
    if (this.coalesceTimer !== null) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.pendingChunks = [];
    this.pendingBytes = 0;
  }

  private transition(next: TerminalSessionState, reason?: string): boolean {
    if (!ALLOWED_TRANSITIONS[this._state].has(next)) return false;
    this._state = next;
    if (reason !== undefined) this._reason = reason;
    if (next !== "closed" && next !== "failed") {
      // (astra agent#1) per-subscriber isolation
      for (const cb of [...this.stateListeners]) {
        try { if (reason !== undefined) cb(next, reason); else cb(next); } catch { /* isolated */ }
      }    }
    return true;
  }

  private finish(target: "closed" | "failed", reason: string): void {
    if (!this.transition(target, reason)) return;
    this.clearPending();
    // (astra agent#5) each unsubscribe isolated — a throw must not skip the rest
    try { this.unsubData?.(); } catch { /* isolated */ }
    try { this.unsubClose?.(); } catch { /* isolated */ }
    this.unsubData = null;
    this.unsubClose = null;
    const s = this.stream;
    this.stream = null;
    if (s !== null) {
      try { s.close(); } catch { /* ignore */ }
    }
    // (astra agent#1) per-subscriber isolation on the terminal state event too
    for (const cb of [...this.stateListeners]) {
      try { cb(target, reason); } catch { /* isolated */ }
    }
    this.dataListeners.clear();
    this.stateListeners.clear();
  }}