import { StringDecoder } from "node:string_decoder";
import type { TerminalInfo, TerminalSession, TerminalState } from "./types.js";

const RING_CAP_BYTES = 256 * 1024;
const COALESCE_MS = 30;
const COALESCE_BYTES = 16 * 1024;const MAX_WRITE_BYTES = 64 * 1024;
const FLOOD_LIMIT_BYTES = 4 * 1024 * 1024;
const CLOSE_TIMEOUT_MS = 2_000;

/** Complete allowed state transition table (terminal states have no exits). */
const ALLOWED_TRANSITIONS: Readonly<Record<TerminalState, ReadonlySet<TerminalState>>> = {
  opening: new Set<TerminalState>(["ready", "closed", "failed"]),
  ready: new Set<TerminalState>(["closed", "failed"]),
  closed: new Set<TerminalState>(),
  failed: new Set<TerminalState>(),
};

/** Minimal ssh2 shell channel contract consumed by SshTerminalSession. */
export interface SshStreamLike {
  write(s: string): boolean;
  on(ev: "data" | "close" | "exit" | "error", cb: (a?: unknown) => void): unknown;
  removeListener(ev: "data" | "close" | "exit" | "error", cb: (a?: unknown) => void): unknown;
  setWindow(rows: number, cols: number, w: number, h: number): void;
  close(): void;
  signal?: ((sig: string) => void) | undefined;
}

/** Constructor dependencies for SshTerminalSession. */
export interface SshTerminalDeps {
  id: string;
  openStream: (opts: { cols: number; rows: number }) => Promise<SshStreamLike>;
  cols: number;
  rows: number;
  now?: (() => number) | undefined;
}

interface RingChunk {
  readonly data: string;
  readonly start: number;
  readonly end: number;
}

function skipUtf8Continuation(buf: Buffer, offset: number): number {
  let i = offset;
  while (i < buf.length) {
    const b = buf[i];
    if (b === undefined || (b & 0xc0) !== 0x80) break;
    i++;  }
  return i;
}

function truncateUtf8(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0) {
    const b = buf[end];
    if (b === undefined || (b & 0xc0) !== 0x80) break;
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function tailUtf8(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  return buf.subarray(skipUtf8Continuation(buf, buf.length - maxBytes)).toString("utf8");
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const fn = (timer as { unref?: unknown }).unref;
    if (typeof fn === "function") (fn as () => void).call(timer);
  }
}

class ByteRing {
  readonly #cap: number;
  #chunks: RingChunk[] = [];
  #headIdx = 0;
  #head = 0;
  #tail = 0;

  constructor(cap = RING_CAP_BYTES) {
    this.#cap = cap;
  }

  push(chunk: string): void {
    if (chunk.length === 0) return;
    const byteLen = Buffer.byteLength(chunk, "utf8");    const end = this.#tail + byteLen;
    if (byteLen > this.#cap) {      const kept = tailUtf8(chunk, this.#cap);
      const keptBytes = Buffer.byteLength(kept, "utf8");
      this.#chunks = keptBytes > 0 ? [{ data: kept, start: end - keptBytes, end }] : [];
      this.#headIdx = 0;
      this.#head = end - keptBytes;
      this.#tail = end;
      return;
    }    this.#chunks.push({ data: chunk, start: this.#tail, end });
    this.#tail = end;
    while (this.#tail - this.#head > this.#cap && this.#headIdx < this.#chunks.length) {
      this.#headIdx++;
      const next = this.#chunks[this.#headIdx];
      this.#head = next !== undefined ? next.start : this.#tail;
    }
    if (this.#headIdx > 64 && this.#headIdx * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#headIdx);
      this.#headIdx = 0;
    }
  }

  replay(): string {
    if (this.#headIdx >= this.#chunks.length) return "";
    const parts: string[] = [];
    for (let i = this.#headIdx; i < this.#chunks.length; i++) {
      const c = this.#chunks[i];
      if (c !== undefined) parts.push(c.data);
    }
    return parts.join("");
  }

  /**
   * Cursor semantics (global UTF-8 byte offsets `[head, tail)`):
   * - `after === null`: returns all retained bytes (`from = head`, `next = tail`, `truncated = head > 0`).
   * - `after >= tail` (incl. `+Infinity`): clamped to `tail` (`data = ""`, `from = next = tail`, `truncated = false`).
   * - `after < 0` or `NaN`: clamped to `0`; non-integers floored.
   * - `cursor < head`: evicted gap detected (`from = head`, `next = tail`, `truncated = true`).
   * - `head <= cursor < tail`: exact suffix (advances past UTF-8 continuation bytes if mid-char; `truncated = false`).
   */
  replayFrom(after: number | null): { data: string; from: number; next: number; truncated: boolean } {
    if (after === null) {
      return { data: this.replay(), from: this.#head, next: this.#tail, truncated: this.#head > 0 };
    }
    const cursor =
      Number.isNaN(after) || after <= 0 ? 0 : after >= this.#tail ? this.#tail : Math.floor(after);
    if (cursor >= this.#tail) {
      return { data: "", from: this.#tail, next: this.#tail, truncated: false };
    }
    if (cursor < this.#head) {
      return { data: this.replay(), from: this.#head, next: this.#tail, truncated: true };
    }
    const parts: string[] = [];
    let from = cursor;    for (let i = this.#headIdx; i < this.#chunks.length; i++) {
      const c = this.#chunks[i];
      if (c === undefined || c.end <= cursor) continue;
      if (c.start >= cursor) {
        parts.push(c.data);
      } else {
        const buf = Buffer.from(c.data, "utf8");
        const offset = skipUtf8Continuation(buf, cursor - c.start);
        from = c.start + offset;
        if (offset < buf.length) parts.push(buf.subarray(offset).toString("utf8"));
      }
    }
    return { data: parts.join(""), from, next: this.#tail, truncated: false };
  }
}

/**
 * Wraps an ssh2 shell channel as a TerminalSession with replay ring, output coalescing,
 * input/flood caps, and strict lifecycle transitions (`opening -> ready|closed|failed`,
 * `ready -> closed|failed`). Never auto-reconnects (use tmux remotely for persistence).
 */
export class SshTerminalSession implements TerminalSession {
  readonly id: string;
  readonly #now: () => number;
  readonly #ring = new ByteRing(RING_CAP_BYTES);
  readonly #decoder = new StringDecoder("utf8");
  readonly #dataSubs = new Set<(chunk: string) => void>();  readonly #stateSubs = new Set<(s: TerminalState, note?: string) => void>();

  #state: TerminalState = "opening";
  #stream: SshStreamLike | null = null;
  #cols: number;
  #rows: number;
  #resizedWhileOpening = false;
  #pendingChunks: string[] = [];
  #pendingBytes = 0;
  #pendingSince = 0;
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  #closePromise: Promise<void> | null = null;

  constructor(deps: SshTerminalDeps) {
    this.id = deps.id;
    this.#cols = deps.cols;
    this.#rows = deps.rows;
    this.#now = deps.now ?? Date.now;
    try {
      void deps.openStream({ cols: this.#cols, rows: this.#rows }).then(
        (stream) => this.#onStreamOpen(stream),
        () => this.#onOpenFailed(),
      );
    } catch {
      void Promise.resolve().then(() => this.#onOpenFailed());
    }
  }

  get info(): TerminalInfo {
    return { id: this.id, state: this.#state, backend: "ssh" };
  }

  /** Writes UTF-8 input (<= 64KiB, else truncated with note); silently dropped unless ready. */
  write(data: string): void {
    if (this.#state !== "ready" || this.#stream === null || data.length === 0) return;
    let payload = data;    if (Buffer.byteLength(data, "utf8") > MAX_WRITE_BYTES) {
      payload = truncateUtf8(data, MAX_WRITE_BYTES);
      this.#emitState(this.#state, "input truncated");
      if (this.#state !== "ready" || this.#stream === null) return;
    }
    try {
      this.#stream.write(payload);
    } catch {      this.#onDrop();
    }
  }

  resize(cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
    const c = Math.floor(cols);
    const r = Math.floor(rows);
    this.#cols = c;
    this.#rows = r;
    if (this.#state === "opening") {
      this.#resizedWhileOpening = true;
      return;
    }
    if (this.#state === "ready" && this.#stream !== null) {
      this.#stream.setWindow(r, c, 0, 0);
    }
  }

  onData(cb: (chunk: string) => void): () => void {
    if (this.#isTerminal()) return () => {};
    this.#dataSubs.add(cb);
    return () => {
      this.#dataSubs.delete(cb);
    };
  }

  onState(cb: (s: TerminalState, note?: string) => void): () => void {
    if (this.#isTerminal()) return () => {};
    this.#stateSubs.add(cb);
    return () => {
      this.#stateSubs.delete(cb);
    };
  }

  replay(): string {
    return this.#ring.replay();
  }

  /** Replays retained bytes strictly after `after` (see `ByteRing.replayFrom` cursor rules). */
  replayFrom(after: number | null): { data: string; from: number; next: number; truncated: boolean } {
    return this.#ring.replayFrom(after);
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    if (!ALLOWED_TRANSITIONS[this.#state].has("closed")) {
      this.#closePromise = Promise.resolve();
      return this.#closePromise;
    }
    this.#clearPending();
    const stream = this.#stream;
    this.#detachListeners();
    this.#stream = null;
    this.#state = "closed";
    if (stream === null) {
      this.#closePromise = Promise.resolve();
    } else {
      this.#closePromise = new Promise<void>((resolve) => {
        let settled = false;
        const onCloseDone = (): void => finish();
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          stream.removeListener("close", onCloseDone);
          stream.removeListener("error", onCloseDone);
          resolve();
        };
        const timer = setTimeout(finish, CLOSE_TIMEOUT_MS);
        unrefTimer(timer);
        stream.on("close", onCloseDone);
        stream.on("error", onCloseDone);
        try {
          stream.close();
        } catch {
          finish();
        }
      });
    }
    this.#emitState("closed");
    this.#clearSubscribers();    return this.#closePromise;
  }

  #isTerminal(): boolean {
    return this.#state === "closed" || this.#state === "failed";
  }

  #onStreamOpen(stream: SshStreamLike): void {
    if (!ALLOWED_TRANSITIONS[this.#state].has("ready")) {
      try {
        stream.close();
      } catch {
        /* ignore */
      }
      return;
    }
    this.#stream = stream;
    stream.on("data", this.#onData);
    stream.on("exit", this.#onExit);
    stream.on("close", this.#onDrop);    stream.on("error", this.#onDrop);
    this.#transition("ready");
    if (this.#state === "ready" && this.#resizedWhileOpening && this.#stream !== null) {
      this.#resizedWhileOpening = false;
      this.#stream.setWindow(this.#rows, this.#cols, 0, 0);
    }
  }

  #onOpenFailed(): void {
    if (!ALLOWED_TRANSITIONS[this.#state].has("failed")) return;
    this.#clearPending();    this.#transition("failed", "connection lost");
    this.#clearSubscribers();
  }

  readonly #onData = (raw?: unknown): void => {
    if (this.#isTerminal()) return;    let text = "";
    if (Buffer.isBuffer(raw)) {
      text = this.#decoder.write(raw);
    } else if (raw instanceof Uint8Array) {
      text = this.#decoder.write(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength));
    } else if (typeof raw === "string") {
      text = this.#decoder.write(Buffer.from(raw, "utf8"));
    }
    if (text.length === 0) return;
    const bytes = Buffer.byteLength(text, "utf8");
    if (this.#pendingBytes + bytes > FLOOD_LIMIT_BYTES) {
      this.#forceFail("output flood");
      return;
    }
    this.#ring.push(text);
    if (this.#pendingChunks.length === 0) this.#pendingSince = this.#now();
    this.#pendingChunks.push(text);
    this.#pendingBytes += bytes;
    if (this.#pendingBytes >= COALESCE_BYTES || this.#now() - this.#pendingSince >= COALESCE_MS) {
      this.#flush();
    } else if (this.#flushTimer === null) {
      this.#flushTimer = setTimeout(() => this.#flush(), COALESCE_MS);
    }
  };

  readonly #onExit = (): void => {
    if (this.#isTerminal()) return;
    this.#detachListeners();    this.#stream = null;
    this.#flushDecoderTail();
    this.#flush();
    if (!this.#transition("closed", "process exited")) return;
    this.#clearSubscribers();
  };  readonly #onDrop = (): void => {
    if (this.#isTerminal()) return;
    this.#detachListeners();
    this.#stream = null;
    this.#flushDecoderTail();
    this.#flush();
    if (!this.#transition("failed", "connection lost")) return;
    this.#clearSubscribers();
  };

  #forceFail(note: string): void {
    if (this.#isTerminal()) return;
    this.#clearPending();
    const stream = this.#stream;
    this.#detachListeners();
    this.#stream = null;
    if (stream !== null) {
      const ignoreErr = (): void => {};
      stream.on("error", ignoreErr);
      try {
        stream.close();
      } catch {
        /* ignore */
      } finally {
        stream.removeListener("error", ignoreErr);
      }
    }
    this.#transition("failed", note);
    this.#clearSubscribers();  }

  #flushDecoderTail(): void {
    const tail = this.#decoder.end();
    if (tail.length === 0) return;
    this.#ring.push(tail);
    this.#pendingChunks.push(tail);
    this.#pendingBytes += Buffer.byteLength(tail, "utf8");
  }  #flush(): void {
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#pendingChunks.length === 0) {
      this.#pendingBytes = 0;
      this.#pendingSince = 0;
      return;
    }
    const payload = this.#pendingChunks.join("");
    this.#pendingChunks = [];    this.#pendingBytes = 0;
    this.#pendingSince = 0;
    if (this.#isTerminal()) return;    for (const cb of [...this.#dataSubs]) {
      if (this.#isTerminal()) break;
      if (!this.#dataSubs.has(cb)) continue;
      try {
        cb(payload);
      } catch {
        /* isolate subscriber throw */
      }
    }
  }

  #clearPending(): void {
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    this.#pendingChunks = [];
    this.#pendingBytes = 0;
    this.#pendingSince = 0;
  }

  #clearSubscribers(): void {
    this.#dataSubs.clear();
    this.#stateSubs.clear();
  }  #detachListeners(): void {
    const stream = this.#stream;
    if (stream === null) return;
    stream.removeListener("data", this.#onData);
    stream.removeListener("exit", this.#onExit);
    stream.removeListener("close", this.#onDrop);
    stream.removeListener("error", this.#onDrop);
  }

  #transition(next: TerminalState, note?: string): boolean {
    if (!ALLOWED_TRANSITIONS[this.#state].has(next)) return false;
    this.#state = next;
    this.#emitState(next, note);
    return true;
  }

  #emitState(state: TerminalState, note?: string): void {
    for (const cb of [...this.#stateSubs]) {
      if (this.#state !== state) break;      if (!this.#stateSubs.has(cb)) continue;
      try {
        if (note !== undefined) cb(state, note);
        else cb(state);
      } catch {
        /* isolate subscriber throw */
      }
    }
  }
}