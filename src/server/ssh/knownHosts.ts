import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** Stored host-key pin entry. */
export interface PinRecord { fingerprint: string; alg: string; firstSeen: number; }
/** Verification outcome for a presented SSH host key. */
export type HostKeyDecision = "first-use" | "match" | "changed";

/** (M4(2)) the verifier contract the ConnectionManager consumes: async decision
 *  for a presented host-key fingerprint (SHA256:base64). Implementations wrap
 *  KnownHosts.verify() and surface first-use/changed to the UI for approval. */
export interface HostKeyVerifier {
  verify(host: string, port: number, fingerprint: string): Promise<HostKeyDecision>;
}

/** Typed error surfacing both stored and presented fingerprints on key mismatch. */export class HostKeyChangedError extends Error {
  readonly host: string;
  readonly port: number;
  readonly oldFp: string;
  readonly newFp: string;
  readonly alg: string;
  /** (critique F5) the ALGORITHM of the STORED pin — a changed key may also be
   *  a changed algorithm (ssh-ed25519 -> rsa); the UI warning shows both. */
  readonly oldAlg: string;
  constructor(host: string, port: number, oldFp: string, newFp: string, alg: string, oldAlg?: string) {
    super(`Host key changed for ${host}:${port}: expected ${oldAlg ?? "?"}:${oldFp}, got ${alg}:${newFp}`);
    this.name = "HostKeyChangedError";
    Object.setPrototypeOf(this, new.target.prototype);
    this.host = host; this.port = port; this.oldFp = oldFp; this.newFp = newFp; this.alg = alg;
    this.oldAlg = oldAlg ?? "";
  }
}

const FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const CTRL_OR_SPACE_RE = /[\s\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** (critique F2) canonical pin key — lowercase host, bracketed IPv6, fixed port.
 *  Every method MUST derive keys through this so "EXAMPLE.com", "example.com"
 *  and "[::1]" style variants share one pin. */
function canonicalKey(host: string, port: number): string {
  const h = host.toLowerCase().trim();
  const isV6 = h.includes(":");
  return `${isV6 ? `[${h}]` : h}:${port}`;
}
const DEFAULT_PATH = "data/known-hosts.json";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function assertInputs(host: string, port: number, fp: string, alg?: string): void {
  if (!host || CTRL_OR_SPACE_RE.test(host)) throw new Error("Invalid host");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
  // (M4(2)) alg is optional on verify() — approve() still requires it (callers)
  if (alg !== undefined && (!alg || CTRL_OR_SPACE_RE.test(alg))) throw new Error("Invalid algorithm");
  if (!FP_RE.test(fp)) throw new Error("Invalid fingerprint format");
}
function parseStore(raw: string): Map<string, PinRecord> {
  const parsed: unknown = JSON.parse(raw);
  if (!isObj(parsed)) throw new Error("Invalid store root");
  const out = new Map<string, PinRecord>();
  for (const [key, v] of Object.entries(parsed)) {
    if (!key || FORBIDDEN_KEYS.has(key) || !isObj(v)) throw new Error("Invalid pin entry");
    const { fingerprint, alg, firstSeen } = v;
    if (typeof fingerprint !== "string" || !FP_RE.test(fingerprint) || typeof alg !== "string" ||
      !alg || CTRL_OR_SPACE_RE.test(alg) ||
      // (critique F4) firstSeen must be a non-negative safe integer
      typeof firstSeen !== "number" || !Number.isSafeInteger(firstSeen) || firstSeen < 0) {
      throw new Error("Invalid pin record");    }
    out.set(key, { fingerprint, alg, firstSeen });
  }
  return out;
}

/** Persistent SSH host-key pin store with atomic writes and corrupt-file recovery. */export class KnownHosts {
  private readonly filePath: string;
  private readonly now: () => number;
  private records = new Map<string, PinRecord>();
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  constructor(filePath: string = DEFAULT_PATH, now: () => number = () => Date.now()) {
    this.filePath = filePath;
    this.now = now;
  }
  /** Idempotently loads pins; renames corrupt store to `.corrupt` and starts empty. */
  load(): Promise<void> {
    if (this.loadPromise === null) {
      this.loadPromise = this.loadInternal().catch((err: unknown) => { this.loadPromise = null; throw err; });
    }
    return this.loadPromise;
  }
  /** Verifies a presented host key without mutating persisted state. */
  /** (M4(2) contract alignment) the ConnectionManager passes the SSH wire
   *  fingerprint only — the alg check happens against the STORED pin's alg
   *  (a key-type change is itself a change signal). */
  async verify(host: string, port: number, fingerprint: string, alg?: string): Promise<HostKeyDecision> {
    assertInputs(host, port, fingerprint, alg);
    await this.load();
    const rec = this.records.get(canonicalKey(host, port));
    if (!rec) return "first-use";
    return rec.fingerprint === fingerprint && (alg === undefined || rec.alg === alg) ? "match" : "changed";
  }
  /** Returns the stored pin for `host:port`, if present (for constructing HostKeyChangedError). */
  async get(host: string, port: number): Promise<PinRecord | undefined> {
    await this.load();    const rec = this.records.get(canonicalKey(host, port));
    return rec ? { ...rec } : undefined;
  }
  /** Explicitly pins or re-pins a host key after user approval (sole pin writer).
   *  (critique F1) CAS: pass expectedOld (the pin the approver SAW) — the write
   *  lands only if the store still matches, so two racing approvals cannot
   *  silently overwrite each other. expectedOld undefined = expect first-use
   *  (pin ONLY when the store has no pin — a changed key requires the two-step
   *  re-pin: the UI shows old+new fingerprints and passes the old pin the user
   *  SAW as expectedOld. Design decision, test-locked in
   *  test/ssh-knownhosts.test.ts "CAS approve"). */
  async approve(
    host: string,
    port: number,
    fingerprint: string,
    alg: string,
    expectedOld?: PinRecord,
  ): Promise<boolean> {
    assertInputs(host, port, fingerprint, alg);
    const key = canonicalKey(host, port);
    return this.mutate((m) => {
      const current = m.get(key);
      if (expectedOld === undefined) {
        if (current !== undefined) return false; // raced: a pin appeared
      } else if (!current || current.fingerprint !== expectedOld.fingerprint || current.alg !== expectedOld.alg) {
        return false; // raced: the pin changed under us
      }
      m.set(key, { fingerprint, alg, firstSeen: current?.firstSeen ?? this.now() });
      return true;
    });
  }
  /** Lists all pinned host keys for settings UI. */
  async pins(): Promise<ReadonlyArray<{ key: string } & PinRecord>> {
    await this.load();
    return Array.from(this.records.entries(), ([key, rec]) => ({ key, ...rec }));
  }
  /** Removes a pin by `${host}:${port}` key; returns true if it existed. */
  async remove(key: string): Promise<boolean> {
    return this.mutate((m) => m.delete(key));
  }
  private async loadInternal(): Promise<void> {
    let raw: string;
    try {
      // (critique F4) bound the store — a runaway file is corruption, not data
      const st = await fs.stat(this.filePath);
      if (st.size > 1_048_576) throw new Error("known-hosts store exceeds 1MiB");
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err: unknown) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") { this.records = new Map(); return; }
      throw err;
    }
    try { this.records = parseStore(raw); } catch {
      this.records = new Map();
      await fs.rename(this.filePath, `${this.filePath}.corrupt`).catch(() => {});    }
  }
  private mutate(fn: (next: Map<string, PinRecord>) => boolean): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      await this.load();
      const next = new Map(this.records);
      if (!fn(next)) return false;
      await this.atomicPersist(next);
      this.records = next;
      return true;
    };
    const p = this.writeChain.then(run, run);
    this.writeChain = p.then(() => {}, () => {});
    return p;
  }
  private async atomicPersist(next: Map<string, PinRecord>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, process.platform === "win32" ? { recursive: true } : { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fh = await fs.open(tmp, "wx", 0o600);
    let closed = false;
    try {
      if (process.platform !== "win32") await fh.chmod(0o600).catch(() => {});
      const obj = Object.create(null) as Record<string, PinRecord>;
      for (const [k, v] of next) obj[k] = v;
      await fh.writeFile(JSON.stringify(obj, null, 2) + "\n", "utf8");
      await fh.sync(); await fh.close(); closed = true;
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      if (!closed) await fh.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});      throw err;
    }
    if (process.platform !== "win32") {
      const dfh = await fs.open(dir, "r").catch(() => null);
      if (dfh) { await dfh.sync().catch(() => {}); await dfh.close().catch(() => {}); }    }
  }
}