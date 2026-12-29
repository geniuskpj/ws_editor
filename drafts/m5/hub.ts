import type { LocalTerminal } from "./local";
import { SshTerminalSession, type SshStreamLike } from "./ssh";
import { AgentTerminalSession, type AgentPtyStream } from "./agent";
import type { TerminalInfo, TerminalSession, TerminalState } from "./types";

export type TerminalBackend = "local" | "ssh" | "agent";
export type HubErrorCode = "unavailable" | "no-connection" | "limit" | "bad-backend" | "closed";
export type AgentPtyLike = SshStreamLike;

export interface HubOpenOptions {
  cols: number;
  rows: number;
  backend?: TerminalBackend;
}

export interface SshBackendDeps {
  maxSessions: number;
  openShell: (wid: string, opts: { cols: number; rows: number }) => Promise<SshStreamLike>;
  isReady: (wid: string) => boolean;
  connectionNote: (wid: string) => string;
}

export interface AgentBackendDeps {
  maxSessions: number;
  openPty: (wid: string, opts: { cols: number; rows: number }) => Promise<AgentPtyLike>;
  isReady: (wid: string) => boolean;
  connectionNote: (wid: string) => string;
}

export interface TerminalHubDeps {
  local: LocalTerminal;
  ssh?: SshBackendDeps;
  agent?: AgentBackendDeps;
  now?: () => number;
}

const HUB_ERROR_HTTP: Readonly<Record<HubErrorCode, number>> = {
  unavailable: 501,
  "no-connection": 409,
  limit: 429,
  "bad-backend": 400,
  closed: 409,
};

const GLOBAL_REMOTE_MAX = 8;
const TOMBSTONE_MS = 2 * 60 * 1000;

/** Typed hub error with HTTP status mapping. */
export class HubError extends Error {
  readonly code: HubErrorCode;
  readonly http: number;
  readonly msg: string;

  constructor(code: HubErrorCode, msg: string) {
    super(msg);
    this.name = "HubError";
    this.code = code;
    this.http = HUB_ERROR_HTTP[code];
    this.msg = msg;
  }
}

interface RegistryEntry {
  readonly id: string;
  readonly session: TerminalSession;
  readonly backend: TerminalBackend;
  readonly wid: string;
  readonly cols: number;
  readonly rows: number;
  readonly order: number;
  state: TerminalState;
  unsub: (() => void) | undefined;
  tombstoneTimer: ReturnType<typeof setTimeout> | undefined;
  /** (astra verify V2) close in flight — counts against caps until resolved */
  pendingClose: Promise<void> | undefined;
}

interface ResolvedRemote {
  maxSessions: number;
  openStream: (cols: number, rows: number) => Promise<SshStreamLike | AgentPtyStream>;
}

function isTerminalState(state: TerminalState): boolean {
  return state === "closed" || state === "failed";
}

/** Dispatches terminal sessions across local (M2), SSH, and agent backends. */
export class TerminalHub {
  private readonly local: LocalTerminal;
  private readonly ssh: SshBackendDeps | undefined;
  private readonly agent: AgentBackendDeps | undefined;
  /** (astra verify V4) in-flight reset re-opens — close(id) cancels; concurrent
   *  resets await the same promise instead of racing a second re-open */
  private readonly reopenReserved = new Map<string, { cancelled: boolean; promise: Promise<void> }>();
  /** (astra hub#2) set at dispose() entry; open()/reset() re-check after awaits */
  private disposed = false;
  private readonly now: () => number;
  private readonly registry = new Map<string, RegistryEntry>();
  private seq = 0;
  private order = 0;

  constructor(deps: TerminalHubDeps) {
    this.local = deps.local;
    this.ssh = deps.ssh;
    this.agent = deps.agent;
    this.now = deps.now ?? Date.now;
  }

  /** Opens a terminal session on the requested backend (default: "local"). */
  async open(wid: string, opts: HubOpenOptions): Promise<TerminalSession> {
    const backend = opts.backend ?? "local";
    if (backend === "local") {
      const session = await this.local.open(wid, { cols: opts.cols, rows: opts.rows });
      // (astra hub#2) an open() in flight during dispose() must not re-register
      if (this.disposed) {
        await session.close().catch(() => {});
        throw new HubError("closed", "TerminalHub is disposed");
      }
      this.register(session.id, session, "local", wid, opts.cols, opts.rows);
      return session;
    }
    if (this.disposed) throw new HubError("closed", "TerminalHub is disposed");
    if (backend !== "ssh" && backend !== "agent") {
      throw new HubError("bad-backend", `Unsupported terminal backend: ${String(backend)}`);
    }
    const remote = this.resolveRemote(backend, wid);
    this.assertRemoteCaps(backend, remote.maxSessions);
    const id = `${backend}:${wid}:${++this.seq}`;
    // (astra hub#4) the agent backend MUST construct AgentTerminalSession —
    // the old code built SshTerminalSession for both
    const session = this.newRemoteSession(backend, id, remote, opts.cols, opts.rows);
    this.register(id, session, backend, wid, opts.cols, opts.rows);
    return session;
  }

  /** (astra hub#4) per-backend remote session construction. */
  private newRemoteSession(
    backend: "ssh" | "agent",
    id: string,
    remote: ResolvedRemote,
    cols: number,
    rows: number,
  ): TerminalSession {
    if (backend === "agent") {
      return new AgentTerminalSession({
        id,
        openPty: () => remote.openStream(cols, rows) as Promise<AgentPtyStream>,
        cols,
        rows,
        now: this.now,
      });
    }
    return new SshTerminalSession({
      id,
      openStream: () => remote.openStream(cols, rows) as Promise<SshStreamLike>,
      cols,
      rows,
      now: this.now,
    });
  }

  /** Lists sessions across all backends, ordered newest first. */
  sessions(): readonly TerminalInfo[] {
    const items: Array<{ info: TerminalInfo; order: number }> = [];    const localList = this.local.sessions();
    for (let i = 0; i < localList.length; i += 1) {
      const info = localList[i]!;
      const tracked = this.registry.get(info.id);
      items.push({ info, order: tracked ? tracked.order : -i - 1 });
    }
    for (const entry of this.registry.values()) {
      if (entry.backend === "local") continue;
      items.push({
        info: { id: entry.id, state: entry.state, backend: entry.backend },
        order: entry.order,
      });
    }
    items.sort((a, b) => b.order - a.order);
    return items.map((item) => item.info);
  }

  /** Returns an active or tombstoned session by id. */
  get(id: string): TerminalSession | undefined {    return this.registry.get(id)?.session;
  }

  /** Closes a session via its owning backend; retains tombstone for replay. */
  async close(id: string): Promise<void> {
    // (astra verify V4) an in-flight reset re-open for this id is cancelled
    const reserved = this.reopenReserved.get(id);
    if (reserved !== undefined) reserved.cancelled = true;
    const entry = this.registry.get(id);
    if (!entry) {
      if (this.local.sessions().some((s) => s.id === id)) {
        await this.local.close(id);
      }
      return;
    }
    if (entry.backend === "local") {
      await this.local.close(id);
    } else {
      // (astra verify V2) the cap slot stays occupied until close() resolves
      const closePromise = entry.session.close();
      entry.pendingClose = closePromise;
      try {
        await closePromise;
      } finally {
        entry.pendingClose = undefined;
      }
    }
    if (this.registry.get(id) === entry) {
      if (!isTerminalState(entry.state)) entry.state = "closed";
      this.scheduleTombstone(entry);
    }
  }

  /** Resets a session (local delegates to M2; ssh/agent closes and reopens with same cols/rows). */
  async reset(id: string): Promise<void> {
    const entry = this.registry.get(id);
    if (!entry) {
      if (this.local.sessions().some((s) => s.id === id)) {
        await this.local.reset(id);
      }
      return;
    }
    if (entry.backend === "local") {
      await this.local.reset(id);
      return;
    }
    const { backend, wid, cols, rows } = entry;
    const remote = this.resolveRemote(backend, wid);
    // (astra verify V4) single re-open per id: concurrent resets AWAIT the
    // existing work; close(id) cancels the reservation
    const existing = this.reopenReserved.get(id);
    if (existing !== undefined) {
      await existing.promise;
      return;
    }
    let cancelled = false;
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => { release = resolve; });
    this.reopenReserved.set(id, { cancelled, promise });
    try {
      this.clearEntryResources(entry);
      entry.state = "closed";
      // (astra verify V2) the session keeps its cap slot until close() resolves
      const closePromise = entry.session.close();
      entry.pendingClose = closePromise;
      try {
        await closePromise;
      } finally {
        entry.pendingClose = undefined;
        if (this.registry.get(id) === entry) {
          this.registry.delete(id);
        }
      }
      if (cancelled || this.disposed) return; // close(id) won the race
      this.assertRemoteCaps(backend, remote.maxSessions);
      const session = this.newRemoteSession(backend, id, remote, cols, rows);
      this.register(id, session, backend, wid, cols, rows);
    } finally {
      this.reopenReserved.delete(id);
      release();
    }
  }

  /** Closes all SSH/agent sessions and clears hub timers/listeners without disposing local M2. */
  async dispose(): Promise<void> {
    // (astra hub#2) flag FIRST — in-flight open()/reset() re-check after await
    this.disposed = true;
    const entries = [...this.registry.values()];
    const closing: Promise<void>[] = [];
    for (const entry of entries) {      this.clearEntryResources(entry);
      this.registry.delete(entry.id);
      if (entry.backend !== "local" && !isTerminalState(entry.state)) {
        entry.state = "closed";
        // (astra verify V2) dispose waits for the actual close
        const closePromise = entry.session.close();
        entry.pendingClose = closePromise;
        closing.push(closePromise.finally(() => { entry.pendingClose = undefined; }));
      } else if (entry.pendingClose !== undefined) {
        closing.push(entry.pendingClose); // a reset already closing this entry
      }
    }
    await Promise.allSettled(closing);
  }

  private resolveRemote(backend: "ssh" | "agent", wid: string): ResolvedRemote {
    if (backend === "ssh") {
      const cfg = this.ssh;
      if (!cfg) throw new HubError("unavailable", "SSH terminal backend is unavailable");
      if (!cfg.isReady(wid)) throw new HubError("no-connection", cfg.connectionNote(wid));
      return {
        maxSessions: cfg.maxSessions,
        openStream: (cols, rows) => cfg.openShell(wid, { cols, rows }),
      };
    }    const cfg = this.agent;
    if (!cfg) throw new HubError("unavailable", "Agent terminal backend is unavailable");
    if (!cfg.isReady(wid)) throw new HubError("no-connection", cfg.connectionNote(wid));
    return {
      maxSessions: cfg.maxSessions,
      openStream: (cols, rows) => cfg.openPty(wid, { cols, rows }),
    };  }

  private assertRemoteCaps(backend: "ssh" | "agent", maxForBackend: number): void {
    let backendCount = 0;
    let remoteTotal = 0;
    for (const entry of this.registry.values()) {
      if (entry.backend === "local" || isTerminalState(entry.state)) continue;
      remoteTotal += 1;
      if (entry.backend === backend) backendCount += 1;
    }
    if (backendCount >= maxForBackend) {
      throw new HubError("limit", `${backend} session limit (${maxForBackend}) reached`);
    }
    if (remoteTotal >= GLOBAL_REMOTE_MAX) {
      throw new HubError("limit", `Global remote session limit (${GLOBAL_REMOTE_MAX}) reached`);
    }
  }

  private register(
    id: string,
    session: TerminalSession,
    backend: TerminalBackend,
    wid: string,
    cols: number,
    rows: number,
  ): void {
    const prev = this.registry.get(id);
    if (prev) this.purgeEntry(prev);
    const entry: RegistryEntry = {
      id,
      session,
      backend,
      wid,      cols,
      rows,
      order: ++this.order,
      state: "opening" as TerminalState,
      unsub: undefined,
      tombstoneTimer: undefined,
      pendingClose: undefined, // (astra turn-3 catch) required field, register() literal missed it
    };
    this.registry.set(id, entry);
    const maybeUnsub = session.onState((nextState: TerminalState) => {
      if (this.registry.get(id) !== entry) return;
      entry.state = nextState;
      if (isTerminalState(nextState)) {
        this.scheduleTombstone(entry);
      } else if (entry.tombstoneTimer !== undefined) {
        clearTimeout(entry.tombstoneTimer);
        entry.tombstoneTimer = undefined;
      }    });
    if (typeof maybeUnsub === "function") {
      entry.unsub = maybeUnsub;
    }
  }

  private scheduleTombstone(entry: RegistryEntry): void {
    if (entry.tombstoneTimer !== undefined) return;
    const timer = setTimeout(() => {
      if (this.registry.get(entry.id) === entry) {
        this.purgeEntry(entry);
      }
    }, TOMBSTONE_MS);
    timer.unref();
    entry.tombstoneTimer = timer;
  }

  private clearEntryResources(entry: RegistryEntry): void {
    if (entry.tombstoneTimer !== undefined) {
      clearTimeout(entry.tombstoneTimer);
      entry.tombstoneTimer = undefined;
    }
    if (entry.unsub !== undefined) {
      const unsub = entry.unsub;
      entry.unsub = undefined;
      unsub();
    }
  }

  private purgeEntry(entry: RegistryEntry): void {
    this.clearEntryResources(entry);
    if (this.registry.get(entry.id) === entry) {
      this.registry.delete(entry.id);
    }
  }
}