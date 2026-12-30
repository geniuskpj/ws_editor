import { readFile } from "node:fs/promises";
import { Client } from "ssh2";
import type { HostKeyDecision, HostKeyVerifier } from "./knownHosts.js";

export type { HostKeyDecision, HostKeyVerifier };

export interface SshConnectOptions {
  host: string;
  port?: number;
  user: string;
  auth:
    | { kind: "password"; password: string }
    | { kind: "key"; keyPath: string; passphrase?: string }
    | { kind: "agent" };
}

export type SshState = "connecting" | "ready" | "failed" | "closed";

export interface SshConnInfo {
  wid: string;
  host: string;
  port: number;
  user: string;
  state: SshState;  note?: string;
}

export type ConnectErrorCode =
  | "timeout"
  | "auth"
  | "hostkey-changed"
  | "hostkey-first-use"
  | "unreachable"
  | "limit"
  | "closed";

export class ConnectError extends Error {
  readonly code: ConnectErrorCode;
  constructor(code: ConnectErrorCode, message: string, cause?: unknown) {
    if (cause !== undefined) super(message, { cause });
    else super(message);
    this.name = "ConnectError";
    this.code = code;
  }
}

/** SFTP surface the workspace adapter consumes (M4(4)/(5)). All methods are
 *  promisified ssh2 SFTP wrappers; errors carry sftp {code}s. */
export interface SftpHandle {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  fstat(): Promise<{ size: number; mtime: number; isDirectory(): boolean; isSymbolicLink(): boolean }>;
  close(): Promise<void>;
}

export interface SftpLike {
  readdir(path: string): Promise<unknown>;
  stat(path: string): Promise<{ size: number; mtime: number; isDirectory(): boolean; isSymbolicLink(): boolean }>;
  lstat(path: string): Promise<{ size: number; mtime: number; isDirectory(): boolean; isSymbolicLink(): boolean }>;
  open(path: string, flags: string): Promise<SftpHandle>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  writeFile(path: string, data: Buffer): Promise<void>;
  realpath(path: string): Promise<string>;
  ext_openssh_rename?(from: string, to: string): Promise<void>;
  ext_openssh_fsync?(path: string): Promise<void>;
}

export interface RawSftpLike {
  readdir(path: string, cb?: (err: Error | undefined, list?: unknown) => void): unknown;
}

export interface SshClientConnectConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: Buffer;
  passphrase?: string;
  agent?: string;
  keepaliveInterval: number;
  keepaliveCountMax: number;
  readyTimeout: number;
  hostHash: "sha256";
  /** ssh2 v1 hostVerifier: sync boolean OR (key, cb) async form — both official. */
  hostVerifier: (key: string | Buffer, done?: (valid: boolean) => void) => boolean | void;
}

export interface SshClientLike {
  on(event: "ready" | "end" | "close", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  off?(event: string, listener: (...args: never[]) => void): unknown;
  removeListener?(event: string, listener: (...args: never[]) => void): unknown;
  connect(config: SshClientConnectConfig): void;
  sftp(cb: (err: Error | undefined, sftp?: RawSftpLike) => void): void;
  end(): void;
  destroy?(): void;
}

export type SshClientFactory = () => SshClientLike;

export interface ConnectionManagerDeps {
  verifyHostKey: HostKeyVerifier;
  makeClient?: SshClientFactory;
  now?: () => number;
  maxConns?: number;
  idleMs?: number;}

const SECRET_KEYS = new Set(["password", "passphrase", "privateKey", "secret", "token"]);

/** Recursively redacts credential fields for safe logging or serialization.
 *  (critique F5) cyclic-safe, case-insensitive keys, Buffer/Error aware. */
export function redact(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string" || value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Buffer) return "[Buffer]";
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map((v) => redact(v, seen));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = SECRET_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : redact(v, seen);
      }
      return out;
    } finally {
      // (neon verify fix) unwind — shared DAG references are not cycles
      seen.delete(value);
    }
  }
  return value;
}

interface ConnEntry {
  /** (critique F4) in-flight sftp op count — idle GC skips busy conns */
  ops: { inflight: number };
  wid: string;
  host: string;  port: number;
  user: string;
  authKind: SshConnectOptions["auth"]["kind"];
  state: SshState;
  note: string | undefined;
  client: SshClientLike | null;
  sftp: SftpLike | null;
  failCount: number;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  cleanup: (() => void) | null;
  abortPending: ((err: ConnectError) => void) | null;
  closing: boolean;
  ended: boolean;
}

const MAX_CONSECUTIVE_FAILS = 3;
const DEFAULT_MAX_CONNS = 4;
const DEFAULT_IDLE_MS = 15 * 60 * 1000;

function toInfo(e: ConnEntry): SshConnInfo {
  const base: SshConnInfo = { wid: e.wid, host: e.host, port: e.port, user: e.user, state: e.state };
  return e.note !== undefined ? { ...base, note: e.note } : base;
}

function classifyError(err: unknown, hostErr: ConnectError | null): ConnectError {
  if (hostErr) return hostErr;
  if (err instanceof ConnectError) return err;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const level = (err as { level?: string } | null)?.level;
  if (level === "client-authentication" || /auth|permission denied|passphrase/i.test(msg)) {
    return new ConnectError("auth", "SSH authentication failed", err);
  }
  if (level === "client-timeout" || /timed?\s*out/i.test(msg)) {
    return new ConnectError("timeout", "SSH connection timed out", err);
  }
  return new ConnectError("unreachable", "SSH connection failed", err);
}

function wrapSftp(raw: RawSftpLike, onUse: () => void, ops: { inflight: number }): SftpLike {
  const tracked = <T>(p: Promise<T>): Promise<T> => {
    ops.inflight += 1;
    return p.finally(() => {
      ops.inflight -= 1;
      onUse();
    });
  };
  // (M4(4) note) the adapter consumes the FULL SftpLike — the real ssh2 SFTP
  // wrapper (promisifying every method + tracked()) lands with the adapter
  // wiring; the manager exposes the readdir path for its own tests.
  // (neon verify fix) must RETURN a rejected promise — a sync throw inside the
  // object literal would fire at construction, not per-call
  const stub = (name: string): Promise<never> =>
    Promise.reject(new Error(`SftpLike.${name}: available on the real ssh2 wrapper (M4(4) wiring)`));
  return {
    readdir(path: string): Promise<unknown> {
      return tracked(new Promise((resolve, reject) => {
        let done = false;
        const finish = (err: unknown, val?: unknown): void => {
          if (done) return;
          done = true;
          if (err !== undefined && err !== null) reject(err);
          else resolve(val);
        };        const ret = raw.readdir(path, (err, list) => finish(err, list));
        if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
          (ret as PromiseLike<unknown>).then((v) => finish(undefined, v), (e) => finish(e));
        }
      }));
    },
    stat: () => stub("stat"),
    lstat: () => stub("lstat"),
    open: () => stub("open"),
    mkdir: () => stub("mkdir"),
    rename: () => stub("rename"),
    unlink: () => stub("unlink"),
    rmdir: () => stub("rmdir"),
    writeFile: () => Promise.reject(stub("writeFile")),
    realpath: () => stub("realpath"),
  };
}

/** Manages SSH/SFTP connections with host-key bridging, concurrency caps, and idle GC. */
export class ConnectionManager {
  private readonly verifyHostKey: HostKeyVerifier;
  private readonly makeClient: SshClientFactory;
  private readonly now: () => number;
  private readonly maxConns: number;
  private readonly idleMs: number;
  private readonly conns = new Map<string, ConnEntry>();
  private readonly hostKeyCache = new Map<string, "match">();
  private readonly stateListeners = new Set<(info: SshConnInfo) => void>();
  private disposed = false;

  constructor(deps: ConnectionManagerDeps) {
    this.verifyHostKey = deps.verifyHostKey;
    this.makeClient = deps.makeClient ?? (() => new Client() as unknown as SshClientLike);
    this.now = deps.now ?? Date.now;
    this.maxConns = deps.maxConns ?? DEFAULT_MAX_CONNS;
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  }

  /** Opens or reconnects an SSH/SFTP session; resolves only once ready. */
  async connect(wid: string, opts: SshConnectOptions): Promise<SftpLike> {
    if (this.disposed) throw new ConnectError("closed", "ConnectionManager is disposed");
    const port = opts.port ?? 22;
    const prev = this.conns.get(wid);
    if (prev) {
      if (prev.state === "ready" && prev.sftp && prev.host === opts.host && prev.port === port && prev.user === opts.user && prev.authKind === opts.auth.kind) {
        this.touch(prev);
        return prev.sftp;
      }
      if (prev.state === "connecting") throw new ConnectError("limit", "Connection already in progress");
      if (prev.failCount >= MAX_CONSECUTIVE_FAILS) {
        throw new ConnectError("limit", "Max consecutive failures reached; close before reconnecting");
      }
    }

    // (critique F1) cap check BEFORE any teardown — never destroy a live
    // session because the cap is full
    let active = 0;
    for (const c of this.conns.values()) {
      if (c.wid !== wid && (c.state === "connecting" || c.state === "ready")) active += 1;
    }
    if (active >= this.maxConns) throw new ConnectError("limit", "Maximum concurrent connections reached");
    if (prev) this.teardownEntry(prev);

    const entry: ConnEntry = {
      wid, host: opts.host, port, user: opts.user, authKind: opts.auth.kind,
      state: "connecting", note: undefined, client: null, sftp: null,
      // (critique F4) failCount resets when the target changes — the cap is
      // per-target, not per-wid
      ops: { inflight: 0 },
      failCount:
        prev && prev.host === opts.host && prev.port === port && prev.user === opts.user
          ? prev.failCount
          : 0,
      lastUsedAt: this.now(),
      idleTimer: null, cleanup: null, abortPending: null, closing: false, ended: false,
    };
    this.conns.set(wid, entry);
    // (critique F2) a throwing listener must not strand a zombie "connecting"
    // slot — close/dispose are re-entrant safe (closing flag + settled guard)
    try { this.emit(entry); } catch { /* listener error is the listener's */ }

    const cfg: SshClientConnectConfig = {
      host: opts.host, port, username: opts.user,
      keepaliveInterval: 15_000, keepaliveCountMax: 3, readyTimeout: 10_000,
      hostHash: "sha256",
      hostVerifier: () => false,
    };
    try {
      if (opts.auth.kind === "password") {
        cfg.password = opts.auth.password;
      } else if (opts.auth.kind === "key") {
        cfg.privateKey = await readFile(opts.auth.keyPath);
        if (opts.auth.passphrase !== undefined) cfg.passphrase = opts.auth.passphrase;
      } else {
        const sock = process.env["SSH_AUTH_SOCK"];
        if (sock) cfg.agent = sock;
      }
    } catch (err) {
      entry.failCount += 1;
      this.setState(entry, "failed", "SSH authentication failed");
      throw new ConnectError("auth", "SSH authentication failed", err);
    }
    if (this.disposed || entry.closing) {
      this.setState(entry, "closed");
      throw new ConnectError("closed", "Connection closed");
    }

    const client = this.makeClient();
    entry.client = client;

    return new Promise<SftpLike>((resolve, reject) => {
      let settled = false;
      let hostErr: ConnectError | null = null;

      const failPending = (err: ConnectError): void => {
        if (settled) return;
        settled = true;
        entry.abortPending = null;
        this.teardownEntry(entry);
        client.end();
        client.destroy?.();
        if (entry.closing) {
          this.setState(entry, "closed");
        } else {
          entry.failCount += 1;
          this.setState(entry, "failed", err.message);
        }
        reject(err);
      };
      entry.abortPending = failPending;

      /** Async bridge: caches "match" by host:port:fp, settles ssh2 callback, never leaks rejections. */
      cfg.hostVerifier = (key: string | Buffer, done?: (valid: boolean) => void): boolean | void => {
        // (M4(6) fix) hostHash: "sha256" makes ssh2 hand the verifier the
        // ALREADY-HASHED fingerprint ("SHA256:<base64>") — do NOT hex-convert;
        // the pin store's FP_RE expects exactly that format
        const fp = typeof key === "string" && key.startsWith("SHA256:") ? key : `SHA256:${Buffer.from(key).toString("base64")}`;
        const cacheKey = `${opts.host}:${port}:${fp}`;
        if (this.hostKeyCache.get(cacheKey) === "match") {
          done?.(true);
          return true;
        }
        Promise.resolve()
          .then(() => this.verifyHostKey.verify(opts.host, port, fp))
          .then((decision: HostKeyDecision) => {
            if (decision === "match") {
              this.hostKeyCache.set(cacheKey, "match");
              if (settled || entry.closing || this.disposed) { done?.(false); return; }
              done?.(true);
              return;
            }
            hostErr = new ConnectError(
              decision === "changed" ? "hostkey-changed" : "hostkey-first-use",
              decision === "changed" ? "Host key changed" : "Host key not yet trusted",
            );
            done?.(false);
            failPending(hostErr);
          })
          .catch((err: unknown) => {
            hostErr = new ConnectError("unreachable", "Host key verification failed", err);
            done?.(false);
            failPending(hostErr);
          });
        return done ? undefined : false;
      };

            const onReady = (): void => {
        entry.failCount = 0; // (critique F4) success resets the consecutive-fail cap
        client.sftp((err, raw) => {
          if (settled || entry.closing || this.disposed) return;
          if (err || !raw) { failPending(classifyError(err, hostErr)); return; }
          settled = true;
          entry.abortPending = null;
          entry.failCount = 0;
          entry.sftp = wrapSftp(raw, () => this.touch(entry), entry.ops);
          this.setState(entry, "ready");
          this.touch(entry);
          resolve(entry.sftp);
        });
      };
      const onError = (err: Error): void => {
        if (!settled) { failPending(classifyError(err, hostErr)); return; }
        const note = /keepalive/i.test(err?.message ?? "") ? "keepalive timeout" : "connection error";
        this.teardownEntry(entry);
        if (entry.state !== "failed" && entry.state !== "closed") this.setState(entry, "failed", note);
      };
      const onEnd = (): void => {
        entry.ended = true;
        if (!settled) { failPending(hostErr ?? new ConnectError(entry.closing ? "closed" : "unreachable", "Connection ended")); return; }
        if (entry.state === "ready") { this.teardownEntry(entry); this.setState(entry, "closed"); }
      };
      const onClose = (): void => {        if (!settled) { failPending(hostErr ?? new ConnectError(entry.closing ? "closed" : "unreachable", "Connection closed")); return; }
        const wasReady = entry.state === "ready";        this.teardownEntry(entry);
        if (entry.state === "failed" || entry.state === "closed") return;
        if (entry.closing || entry.ended) this.setState(entry, "closed");
        else if (wasReady) this.setState(entry, "failed", "keepalive timeout");
      };

      const detach = (ev: string, fn: (...args: never[]) => void): void => {
        if (client.off) client.off(ev, fn);
        else client.removeListener?.(ev, fn);
      };
      entry.cleanup = () => {
        detach("ready", onReady);
        detach("error", onError);
        detach("end", onEnd);
        detach("close", onClose);
      };
      client.on("ready", onReady);
      client.on("error", onError);
      client.on("end", onEnd);
      client.on("close", onClose);
      try { client.connect(cfg); } catch (err) { failPending(classifyError(err, hostErr)); }
    });
  }

  sftp(wid: string): SftpLike | null {
    const entry = this.conns.get(wid);
    if (!entry || entry.state !== "ready" || !entry.sftp) return null;
    this.touch(entry);
    return entry.sftp;
  }

  info(wid: string): SshConnInfo | null {
    const entry = this.conns.get(wid);
    return entry ? toInfo(entry) : null;
  }

  list(): SshConnInfo[] {
    return Array.from(this.conns.values(), toInfo);
  }

  onState(cb: (info: SshConnInfo) => void): () => void {
    this.stateListeners.add(cb);
    return () => { this.stateListeners.delete(cb); };
  }

  async close(wid: string): Promise<void> {
    const entry = this.conns.get(wid);
    if (!entry) return;
    entry.closing = true;    const abort = entry.abortPending;
    const client = entry.client;
    this.conns.delete(wid);
    if (abort) {
      abort(new ConnectError("closed", "Connection closed"));
      return;
    }
    this.teardownEntry(entry);
    client?.end();
    client?.destroy?.();
    if (entry.state !== "closed") this.setState(entry, "closed");
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all(Array.from(this.conns.keys(), (wid) => this.close(wid)));
    this.conns.clear();
    this.hostKeyCache.clear();
    this.stateListeners.clear();
  }

  private touch(entry: ConnEntry): void {
    entry.lastUsedAt = this.now();
    this.scheduleIdle(entry, this.idleMs);
  }

  private scheduleIdle(entry: ConnEntry, delayMs: number): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (entry.state !== "ready" || this.disposed) { entry.idleTimer = null; return; }
    const t = setTimeout(() => this.expireIdle(entry), Math.max(0, delayMs));    t.unref?.();
    entry.idleTimer = t;
  }

  private expireIdle(entry: ConnEntry): void {
    if (entry.state !== "ready" || this.conns.get(entry.wid) !== entry) return;
    // (critique F4) an in-flight sftp op resets the idle window — never GC
    // a connection out from under a caller
    if (entry.ops.inflight > 0) { this.scheduleIdle(entry, this.idleMs); return; }
    const remaining = this.idleMs - (this.now() - entry.lastUsedAt);
    if (remaining > 0) { this.scheduleIdle(entry, remaining); return; }
    entry.closing = true;
    const client = entry.client;
    this.teardownEntry(entry);
    client?.end();
    client?.destroy?.();
    this.setState(entry, "closed", "idle timeout");
  }

  private teardownEntry(entry: ConnEntry): void {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    if (entry.cleanup) { const fn = entry.cleanup; entry.cleanup = null; fn(); }
    entry.client = null;
    entry.sftp = null;
  }

  private setState(entry: ConnEntry, state: SshState, note?: string): void {
    entry.state = state;
    entry.note = note;
    this.emit(entry);
  }

  private emit(entry: ConnEntry): void {
    const snapshot = toInfo(entry);
    for (const cb of [...this.stateListeners]) {
      try { cb(snapshot); } catch { /* isolate listener faults */ }
    }
  }
}