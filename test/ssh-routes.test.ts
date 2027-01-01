/** M4(6) SSH route tests — HubError-style mapping + credential redaction. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { attachSshRoutes } from "../src/server/ssh/routes";
import { ConnectionManager, type SshClientLike } from "../src/server/ssh/manager";
import { KnownHosts } from "../src/server/ssh/knownHosts";
import { WorkspaceRouter } from "../src/server/ssh/workspaceRouter";
import { LocalWorkspace } from "../src/workspace/local";

const PINNED_FP = "SHA256:qUqP5cyxm6YcTAhz05Hph5gvu9L78ScgNIeFVsHt0mk"; // 43 unpadded b64
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

class FakeClient {
  listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  on(ev: string, l: (...args: unknown[]) => void) {
    const a = this.listeners.get(ev) ?? [];
    a.push(l);
    this.listeners.set(ev, a);
    return this;
  }
  emit(ev: string, ...args: unknown[]) {
    for (const l of this.listeners.get(ev) ?? []) l(...args);
  }
  connect(cfg: Parameters<SshClientLike["connect"]>[0]) {
    if (typeof cfg.hostVerifier === "function") {
      cfg.hostVerifier(PINNED_FP, (ok: boolean) => {
        if (ok) setTimeout(() => this.emit("error", new Error("connect refused")), 5);
      });
    }
  }
  sftp(cb: (err: Error | undefined) => void) { cb(undefined); }
  end() { this.emit("close"); }
}

type JsonRoute = (body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;

function setup() {
  const storePath = join(mkdtempSync(join(tmpdir(), "sshroutes-")), "kh.json");
  const knownHosts = new KnownHosts(storePath, () => 1000);
  const manager = new ConnectionManager({
    verifyHostKey: knownHosts,
    makeClient: () => new FakeClient() as unknown as SshClientLike,
    now: (() => { let t = 0; return () => (t += 1000); })(),
  });
  const captured: Record<string, unknown> = {};
  const fakeApp = {
    get: (_p: string, _h: unknown) => {},
    post: (p: string, h: unknown) => { captured[p] = h; },
    delete: (_p: string, _h: unknown) => {},
  };
  attachSshRoutes(fakeApp as Parameters<typeof attachSshRoutes>[0], { manager, knownHosts, workspaceRouter: new WorkspaceRouter(new LocalWorkspace(process.cwd())) });
  const connectRoute = captured["/api/ssh/connect"] as (c: { req: { json: () => Promise<unknown> }; json: (v: unknown, status?: number) => Response }) => Promise<Response>;
  const call: JsonRoute = async (body) => {
    try {
      const res = await connectRoute({ req: { json: () => Promise.resolve(body) }, json: (v: unknown, status?: number) => ({ status: status ?? 200, body: v } as unknown as Response) });
      return { status: (res as unknown as { status: number }).status, body: (res as unknown as { body: Record<string, unknown> }).body };
    } catch (err) {
      // (the real server's error middleware) AppError → its own status
      const e = err as { status?: number; message?: string };
      return { status: e.status ?? 500, body: { error: "app", message: e.message ?? "" } };
    }
  };
  const cleanup = () => rmSync(join(storePath, ".."), { recursive: true, force: true });
  return { call, cleanup, manager, knownHosts };
}

test("connect: bad auth → 400", async () => {
  const { call, cleanup } = setup();
  const res = await call({ wid: "w", host: "h", user: "u", auth: { kind: "password", password: "" } });
  assert.equal(res.status, 400);
  cleanup();
});

test("connect: unreachable → 502 with a sanitized label (no ssh2 banner)", async () => {
  const { call, cleanup, knownHosts } = setup();
  // pre-pin so the verifier says "match" and the fake's connect failure surfaces
  await knownHosts.approve("h", 22, PINNED_FP, "ssh-ed25519");
  const res = await call({ wid: "w", host: "h", user: "u", auth: { kind: "password", password: "sekret" } });
  assert.equal(res.status, 502);
  assert.equal(String(res.body.error), "unreachable");
  assert.ok(!JSON.stringify(res.body).includes("sekret"));
  assert.ok(!JSON.stringify(res.body).includes("connect refused"), "raw ssh2 error leaked");
  cleanup();
});

test("connect: hostkey-first-use → 409 + decision surfaced", async () => {
  const { call, cleanup } = setup();
  const res = await call({ wid: "w", host: "h", user: "u", auth: { kind: "password", password: "x" }, approveFingerprint: undefined });
  // first-use (no approveFingerprint) → the verifier says first-use → 409
  assert.equal(res.status, 409);
  assert.equal(String(res.body.error), "hostkey-first-use");
  cleanup();
});

test("connect: approved fingerprint pins then proceeds (still fails on fake connect)", async () => {
  const { call, cleanup } = setup();
  const res = await call({
    wid: "w", host: "h", user: "u", auth: { kind: "password", password: "x" },
    approveFingerprint: PINNED_FP, alg: "ssh-ed25519",
  });
  assert.equal(res.status, 502); // pinned, then the fake's connect fails
  cleanup();
});
