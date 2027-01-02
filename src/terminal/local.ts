/** Local terminal hub (planm2.md commit 2): sessions run bash through the
 *  PROVEN bridge from probe.ts (script.exe msys pty, or conhost --headless
 *  ConPTY). Zero native builds; spawn/taskkill are injectable so node:test
 *  covers the lifecycle with fake processes.
 *  Session model (planm2 D3): ring-buffer replay (256 KiB), 30 ms output
 *  coalescing (16 KiB early flush), kill tree via taskkill /T /F with a 5 s
 *  bounded wait, idempotent close/dispose, reset = kill + respawn same id. */
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { AppError } from "../shared/errors";
import type {
  TerminalCapabilities,
  TerminalHub,
  TerminalInfo,
  TerminalSession,
  TerminalSessionOptions,
} from "./types";
import { pickBridge, type Bridge } from "./probe";

const RING_CAP_BYTES = 256 * 1024;
const FLUSH_MS = 30;
const FLUSH_EARLY_BYTES = 16 * 1024;
const KILL_WAIT_MS = 5_000;

export interface LocalTerminalOpts {
  /** PROVEN bridge from pickBridge() — never assumed. */
  bridge: Bridge;
  /** bash.exe that the bridge spawns. */
  bashPath: string;
  workspaceRoot: string;
  /** injectable for tests (default: node child_process.spawn). */
  spawnImpl?: (exe: string, args: string[], opts: { windowsHide: boolean; cwd: string }) => ChildProcessWithoutNullStreams;
  /** injectable for tests (default: taskkill /PID <pid> /T /F from System32). */
  taskkillImpl?: (pid: number) => void;
}

/** Byte ring with whole-chunk eviction + global byte cursors (planm2 wire
 *  spec: replay-from-cursor needs offsets that survive eviction). */
export class ByteRing {
  #chunks: Array<{ buf: Buffer; off: number }> = [];
  #totalEver = 0;
  #evicted = 0;
  constructor(private readonly cap: number = RING_CAP_BYTES) {}
  push(buf: Buffer): void {
    this.#chunks.push({ buf, off: this.#totalEver });
    this.#totalEver += buf.length;
    while (this.#totalEver - this.#evicted > this.cap && this.#chunks.length > 1) {
      const first = this.#chunks[0] as { buf: Buffer; off: number };
      this.#evicted = first.off + first.buf.length;
      this.#chunks.shift();
    }
  }
  toString(): string {
    return this.replayFrom(null).data;
  }
  get bytes(): number {
    return this.#totalEver - this.#evicted;
  }
  get totalEver(): number {
    return this.#totalEver;
  }
  /** Bytes from the exclusive cursor `after` (null = all retained). A cursor
   *  behind the eviction point sets `truncated` and replays what remains. */
  replayFrom(after: number | null): { data: string; from: number; next: number; truncated: boolean } {
    const floor = this.#evicted;
    const requested = after ?? floor;
    const from = Math.max(requested, floor);
    const truncated = requested < floor;
    const pieces: Buffer[] = [];
    for (const c of this.#chunks) {
      const end = c.off + c.buf.length;
      if (end <= from) continue;
      const sliceFrom = Math.max(from, c.off) - c.off;
      pieces.push(c.buf.subarray(sliceFrom));
    }
    return { data: Buffer.concat(pieces).toString("utf8"), from, next: this.#totalEver, truncated };
  }
}

function taskkillTree(pid: number): void {
  // absolute System32 path — never PATH-searched (pi-web-ui prior art)
  const sysroot = process.env.SystemRoot ?? "C:\\Windows";
  try {
    const tk = nodeSpawn(path.join(sysroot, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    // (neon-loc #4) async ENOENT/EACCES bypass try/catch — swallow here
    tk.on("error", () => {});
  } catch {
    /* best-effort tree cleanup (planm2 D1) */
  }
}

export /** (stty-fix, ported from pi-web-ui's proven pattern) spawn-time sizing: the rc
 *  applies stty ONCE inside the session startup - invisible to the user (it
 *  runs before the prompt, never typed into the shell). The old live-resize
 *  wrote stty cols/rows into the input line on every dock resize: visible
 *  garbage repeated on every layout tick (user report: 10+ stty lines). */
let rcFileCache: string | null = null;
function ensureRcFile(): string | null {
  if (rcFileCache !== null) return rcFileCache;
  try {
    const { mkdirSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const p = require("node:path") as typeof import("node:path");
    const dir = p.join(tmpdir(), "ws-editor-terminal");
    mkdirSync(dir, { recursive: true });
    const file = p.join(dir, "rc.sh");
    const NL = String.fromCharCode(10);
    // (desktop-fix, astra round-4) the pipes tier previously got NO prompt:
    // PS1 + HISTFILE live here now (pi-web-ui's ensureRcFile pattern). stty
    // stays guarded (it fails harmlessly without a tty); the WINCH nudge
    // makes readline re-read the grid after stty (grok r4).
    const body =
      "# ws-editor terminal shell integration (generated on server boot)" + NL +
      "stty cols $WSEDIT_TERM_COLS rows $WSEDIT_TERM_ROWS 2>/dev/null || true" + NL +
      "kill -s WINCH $$ 2>/dev/null || true" + NL +
      "[ -t 0 ] || HISTFILE=/dev/null" + NL +
      "HISTCONTROL=ignoredups:ignorespace" + NL +
      "PS1='\\[\u001b[01;32m\\]\\u\\[\u001b[0m\\]:\\[\u001b[01;34m\\]\\w\\[\u001b[0m\\]\\$ '" + NL;
    writeFileSync(file, body, "utf8");
    rcFileCache = file;
    return file;
  } catch {
    return null;
  }
}
export class LocalSession implements TerminalSession {
  readonly id: string;
  readonly info: TerminalInfo; // replaced wholesale on state change (reassigned, not mutated)
  #child: ChildProcessWithoutNullStreams;
  #opts: LocalTerminalOpts;
  #spawnOpts: TerminalSessionOptions;
  #ring = new ByteRing();
  #dataSubs = new Set<(chunk: string) => void>();
  #stateSubs = new Set<(s: TerminalInfo["state"], note?: string) => void>();
  #pending = "";
  #pendingBytes = 0;
  #flushTimer: NodeJS.Timeout | null = null;
  #closed = false;
  #exitWait: Promise<void>;

  constructor(
    id: string,
    child: ChildProcessWithoutNullStreams,
    opts: LocalTerminalOpts,
    spawnOpts: TerminalSessionOptions,
  ) {
    this.id = id;
    this.info = { id, state: "opening", backend: "local" };
    this.#child = child;
    this.#opts = opts;
    this.#spawnOpts = spawnOpts;
    // (neon-loc #2) 'exit' fires before stdio drains — the 'close' event is
    // the AFTER-drain signal; resolve the kill wait and mark closed there.
    // 'error' ALSO resolves (an unhandled EPIPE otherwise hangs close() 5s).
    this.#exitWait = new Promise<void>((resolve) => {
      child.on("close", () => resolve());
      child.on("error", () => resolve());
    });

    // (neon-loc #2) an unhandled stdin EPIPE crashes the process — register
    // ONCE (fakes may lack .on → optional call)
    child.stdin.on?.("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => this.#onOutput(chunk));
    child.stderr.on("data", (chunk: Buffer) => this.#onOutput(chunk));
    child.on("error", (err: Error) => this.#setState("failed", err.message));
    child.on("close", (code) => {
      this.#flush();
      this.#setState("closed", `exit code ${code ?? "null"}`);
    });
    this.#setState("ready");
  }

  #dead(): boolean {
    return this.#closed || this.info.state === "closed" || this.info.state === "failed";
  }

  write(data: string): void {
    if (this.#dead()) return; // (neon-loc #2) failed sessions take no input
    try {
      this.#child.stdin.write(data, "utf8");
    } catch {
      /* dead pipe — the close/exit path reports it */
    }
  }

  resize(cols: number, rows: number): void {
    // (stty-fix, pi-web-ui pattern) resize is INFORMATIONAL for the script tier:
    // no live-resize channel exists into script.exe's pty, so record the grid
    // for the next spawn (reset/restart applies it). The old stty-typing made
    // every dock resize print a visible command line (user report).
    this.#spawnOpts = {
      ...this.#spawnOpts,
      cols: Math.max(2, Math.floor(cols)),
      rows: Math.max(1, Math.floor(rows)),
    };
  }

  onData(cb: (chunk: string) => void): () => void {
    this.#dataSubs.add(cb);
    return () => this.#dataSubs.delete(cb);
  }

  onState(cb: (s: TerminalInfo["state"], note?: string) => void): () => void {
    this.#stateSubs.add(cb);
    return () => this.#stateSubs.delete(cb);
  }

  replay(): string {
    return this.#ring.toString();
  }

  /** (routes) byte-cursor replay for the WS attach frame. */
  replayFrom(after: number | null): { data: string; from: number; next: number; truncated: boolean } {
    return this.#ring.replayFrom(after);
  }

  /** (routes) global output cursor for ack/backpressure accounting. */
  get totalEver(): number {
    return this.#ring.totalEver;
  }

  #closePromise: Promise<void> | null = null; // (neon-loc #1) concurrent closes share one

  async close(): Promise<void> {
    // (neon-loc #1) a second close() must AWAIT the in-flight one, not return
    // while the child is still dying
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#setState("closed", "close requested");
    const pid = this.#child.pid;
    // (neon-loc #4) taskkillImpl returns void — `?.() ?? taskkillTree()` ran
    // BOTH; explicit branch. taskkillTree spawns async: attach an error guard.
    if (pid !== undefined) {
      if (this.#opts.taskkillImpl !== undefined) this.#opts.taskkillImpl(pid);
      else taskkillTree(pid);
    } else {
      this.#child.kill();
    }
    // bounded wait for the process tree to die (planm2 D1: 5 s) — the losing
    // timer is cleared, not leaked (neon-loc #1)
    this.#closePromise = new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => resolve(), KILL_WAIT_MS);
      killTimer.unref?.();
      void this.#exitWait.then(() => {
        clearTimeout(killTimer);
        this.#cleanup();
        resolve();
      });
    });
    return this.#closePromise;
  }

  #cleanup(): void {
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    this.#pending = "";
    this.#pendingBytes = 0;
  }

  #onOutput(chunk: Buffer): void {
    if (this.#closed) return;
    this.#ring.push(chunk);
    this.#pending += chunk.toString("utf8");
    this.#pendingBytes += chunk.length;
    if (this.#pendingBytes >= FLUSH_EARLY_BYTES) {
      this.#flush();
      return;
    }
    if (this.#flushTimer === null) {
      this.#flushTimer = setTimeout(() => this.#flush(), FLUSH_MS);
    }
  }

  #flush(): void {
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#pending === "" || this.#dataSubs.size === 0) {
      this.#pending = "";
      this.#pendingBytes = 0;
      return;
    }
    const out = this.#pending;
    this.#pending = "";
    this.#pendingBytes = 0;
    for (const cb of this.#dataSubs) cb(out);
  }

  #setState(state: TerminalInfo["state"], note?: string): void {
    (this as { info: TerminalInfo }).info = { ...this.info, state };
    for (const cb of this.#stateSubs) cb(state, note);
  }
}

export class LocalTerminal implements TerminalHub {
  #opts: LocalTerminalOpts;
  #sessions = new Map<string, LocalSession>();
  #lastOpts = new Map<string, TerminalSessionOptions>();
  #seq = 0;
  #disposed = false;

  constructor(opts: LocalTerminalOpts) {
    this.#opts = opts;
  }

  capabilities(): TerminalCapabilities {
    return { interactive: true, resize: true, replay: true };
  }

  sessions(): readonly TerminalInfo[] {
    return [...this.#sessions.values()].map((s) => s.info);
  }

  /** (routes) direct session lookup for the WS attach frame. */
  session(id: string): LocalSession | null {
    return this.#sessions.get(id) ?? null;
  }

  async open(opts: TerminalSessionOptions): Promise<TerminalSession> {
    if (this.#disposed) throw AppError.notImplemented("terminal hub disposed");
    const id = `term-${++this.#seq}`;
    return this.#spawnSession(id, opts);
  }

  async reset(id: string): Promise<void> {
    // (planm2 D3) kill + respawn, SAME id — the dock keeps its tab
    const last = this.#lastOpts.get(id);
    if (last === undefined) throw AppError.notFound(`no terminal session ${id}`);
    const existing = this.#sessions.get(id);
    if (existing !== undefined) await existing.close();
    this.#sessions.delete(id);
    await this.#spawnSession(id, last);
  }

  async close(id: string): Promise<void> {
    const session = this.#sessions.get(id);
    if (session === undefined) return; // idempotent (planm2 D3)
    await session.close();
    this.#sessions.delete(id);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await Promise.all([...this.#sessions.values()].map((s) => s.close()));
    this.#sessions.clear();
  }

  async #spawnSession(id: string, opts: TerminalSessionOptions): Promise<LocalSession> {
    this.#lastOpts.set(id, opts);
    const { bridge, bashPath, workspaceRoot } = this.#opts;
    const spawnImpl = this.#opts.spawnImpl ?? nodeSpawn;
    let child: ChildProcessWithoutNullStreams;
    if (bridge.kind === "script") {
      // (planm2 D1) script.exe wraps bash in a real msys pty; POSIX-style path
      const posix = bashPath.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_m, d) => `/${d.toLowerCase()}`);
      const rc = ensureRcFile();
      const inner =
        rc !== null
          ? `cd "${workspaceRoot.replace(/\\/g, "/")}" && exec bash --rcfile "${rc.replace(/\\/g, "/")}" -i`
          : `cd "${workspaceRoot.replace(/\\/g, "/")}" && exec bash -i`;
      child = spawnImpl(
        bridge.exe,
        ["-q", "-f", "-c", `"${posix}" -i -c "${inner}"`, "/dev/null"],
        {
          windowsHide: true,
          cwd: workspaceRoot,
          // (stty-fix) pi-web-ui pattern: the spawn env carries the session
          // grid; the rc applies stty once + a self-addressed WINCH (bash
          // overwrites COLUMNS/LINES at startup, so dedicated vars feed the rc)
          env: {
            ...process.env,
            // (pi-web-ui pattern) TERM without a tty emits colors; programs that
            // honor TERM behave like a real terminal (the R-artifact fix: bash's
            // readline [6n answerback echo depends on a sane TERM)
            TERM: "xterm-256color",
            WSEDIT_TERM_COLS: String(Math.max(2, opts.cols)),
            WSEDIT_TERM_ROWS: String(Math.max(1, opts.rows)),
          },
        } as never,
      );
    } else if (bridge.kind === "pipes") {
      // (M6, pi-web-ui pattern) the pipes tier: bash DIRECTLY (no script.exe
      // wrapper) - no pty probe needed, works headless (the GUI context).
      // (desktop-fix, astra round-4) the rc MUST ride here too: without it
      // bash -i over pipes renders NO prompt (PS1 lives in the rc) - the dock
      // looks unresponsive and bash exits -> 'disconnected'. --noprofile
      // skips the user profile (pi-web-ui requirement); --rcfile precedes -i.
      const rc = ensureRcFile();
      child = spawnImpl(
        bridge.exe,
        rc !== null
          ? ["--noprofile", "--rcfile", rc.replace(/\\/g, "/"), "-i"]
          : ["--noprofile", "-i"],
        {
          windowsHide: true,
          cwd: workspaceRoot,
          env: {
            ...process.env,
            TERM: "xterm-256color",
            // (astra round-4) fallbacks so the grid vars are never empty
            COLUMNS: String(Math.max(2, opts.cols || 80)),
            LINES: String(Math.max(1, opts.rows || 25)),
          },
        } as never,
      );
    } else {
      child = spawnImpl(
        bridge.exe,
        [
          "--headless",
          "--headless",
          "--width",
          String(Math.max(2, opts.cols)),
          "--height",
          String(Math.max(1, opts.rows)),
          bashPath,
          "-i",
        ],
        { windowsHide: true, cwd: workspaceRoot },
      );
    }
    const session = new LocalSession(id, child, this.#opts, opts);
    this.#sessions.set(id, session);
    return session;
  }
}
