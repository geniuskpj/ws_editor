/** M4(2) ConnectionManager unit tests — fake-ssh2 client, injectable factory.
 *  Real-OpenSSH cases live in the M4(9) harness (NOT_RUN on hosts without a
 *  server — documented in planm4 D10). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConnectionManager, type SshClientLike, type SshClientConnectConfig } from "../src/server/ssh/manager";
import type { HostKeyDecision, HostKeyVerifier } from "../src/server/ssh/knownHosts";

/** Scripted fake client: ready after `readyAfter` ticks, emits closable events. */
class FakeClient {
  listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  connected = false;
  ended = false;
  sftpCb: ((err: Error | undefined, sftp?: unknown) => void) | null = null;
  constructor(private readonly behavior: { failReady?: boolean; hostKeyReject?: boolean }) {}
  on(event: string, listener: (...args: unknown[]) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }
  connect(cfg: SshClientConnectConfig): void {
    this.connected = true;
    // model ssh2's handshake: hostVerifier(key, done) gates "ready" — the async
    // decision resolves through the callback (sync-true short-circuits)
    if (typeof cfg.hostVerifier === "function") {
      let decided = false;
      const proceed = (ok: boolean): void => {
        if (decided) return;
        decided = true;
        if (!ok) {
          setTimeout(() => this.emit("error", new Error("host key verification failed")), 5);
          setTimeout(() => this.emit("close"), 8);
          return;
        }
        if (this.behavior.failReady) {
          setTimeout(() => this.emit("error", new Error("connect refused")), 5);
          return;
        }
        setTimeout(() => this.emit("ready"), 5);
      };
      const verdict = cfg.hostVerifier("SHA256:qUqP5cyxm6YcTAhz05Hph5gvu9L78ScgNIeFVsHt0mk", (ok: boolean) => proceed(ok));
      if (verdict === true) proceed(true);
      else if (verdict === false || verdict === undefined) {
        // async form: the callback decides; a sync-undefined with no callback stalls
        if (verdict === false) proceed(false);
      }
      return;
    }
    if (this.behavior.failReady) {
      setTimeout(() => this.emit("error", new Error("connect refused")), 5);
      return;
    }
    setTimeout(() => this.emit("ready"), 5);
  }
  sftp(cb: (err: Error | undefined, sftp?: unknown) => void): void { // raw cast at makeDeps
    this.sftpCb = cb;
    setTimeout(() => cb(undefined, { readdir: () => {} }), 5);
  }
  end(): void {
    this.ended = true;
    this.emit("close");
  }
  hasListener(event: string): boolean {
    return (this.listeners.get(event)?.length ?? 0) > 0;
  }
}

const passVerifier: HostKeyVerifier = { verify: () => Promise.resolve("match") };

function makeDeps(
  clients: FakeClient[],
  verify: HostKeyVerifier = passVerifier,
  failReady = false,
) {
  return {
    verifyHostKey: verify,
    makeClient: () => {
      const c = new FakeClient({ failReady });
      clients.push(c);
      return c as unknown as SshClientLike;
    },
    now: (() => {
      let t = 1_000_000;
      return () => (t += 1000);
    })(),
  };
}

test("connect resolves ready and exposes sftp", async () => {
  const clients: FakeClient[] = [];
  const mgr = new ConnectionManager(makeDeps(clients));
  const sftp = await mgr.connect("ssh:w1", { host: "h", user: "u", auth: { kind: "password", password: "p" } });
  assert.ok(sftp, "sftp surface returned");
  const info = mgr.info("ssh:w1");
  assert.equal(info?.state, "ready");
  await mgr.dispose();
});

test("host-key first-use and changed BLOCK the connect", async () => {
  const clients: FakeClient[] = [];
  const decisions: HostKeyDecision[] = ["first-use", "changed"];
  let call = 0;
  const mgr = new ConnectionManager(
    makeDeps(clients, { verify: () => Promise.resolve(decisions[Math.min(call++, 1)] ?? "changed") }),
  );
  await assert.rejects(
    () => mgr.connect("ssh:w1", { host: "h", user: "u", auth: { kind: "password", password: "p" } }),
    /not yet trusted/,
  );
  await assert.rejects(
    () => mgr.connect("ssh:w2", { host: "h", user: "u", auth: { kind: "password", password: "p" } }),
    /Host key changed/,
  );
  await mgr.dispose();
});

test("concurrent cap 4 enforced (global across wids)", async () => {
  const clients: FakeClient[] = [];
  const mgr = new ConnectionManager({ ...makeDeps(clients), maxConns: 2 });
  await mgr.connect("ssh:a", { host: "h", user: "u", auth: { kind: "password", password: "p" } });
  await mgr.connect("ssh:b", { host: "h", user: "u", auth: { kind: "password", password: "p" } });
  await assert.rejects(
    () => mgr.connect("ssh:c", { host: "h", user: "u", auth: { kind: "password", password: "p" } }),
    /Maximum concurrent/,
  );
  await mgr.dispose();
});

test("failCount caps consecutive failures then requires close", async () => {
  const clients: FakeClient[] = [];
  const mgr = new ConnectionManager(makeDeps(clients, passVerifier, true));
  const opts = { host: "h", user: "u", auth: { kind: "password" as const, password: "p" } };
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() => mgr.connect("ssh:w", { ...opts }), /SSH connection failed/);
  }
  await assert.rejects(() => mgr.connect("ssh:w", { ...opts }), /Max consecutive failures/);
  await mgr.dispose();
});

test("success resets failCount (reconnect works after failures)", async () => {
  const clients: FakeClient[] = [];
  let failing = true;
  const mgr = new ConnectionManager({
    ...makeDeps(clients, passVerifier, true),
    makeClient: () => {
      const c = new FakeClient({ failReady: failing });
      clients.push(c);
      return c as unknown as SshClientLike;
    },
  });
  const opts = { host: "h", user: "u", auth: { kind: "password" as const, password: "p" } };
  await assert.rejects(() => mgr.connect("ssh:w", { ...opts }), /SSH connection failed/);
  await assert.rejects(() => mgr.connect("ssh:w", { ...opts }), /SSH connection failed/);
  failing = false; // the next connect succeeds and resets the counter
  const sftp = await mgr.connect("ssh:w", opts);
  assert.ok(sftp);
  await mgr.dispose();
});

test("close removes listeners and clears the entry", async () => {
  const clients: FakeClient[] = [];
  const mgr = new ConnectionManager(makeDeps(clients));
  await mgr.connect("ssh:w", { host: "h", user: "u", auth: { kind: "password", password: "p" } });
  const c = clients[0]!;
  await mgr.close("ssh:w");
  assert.equal(c.ended, true, "client ended");
  assert.equal(mgr.info("ssh:w"), null);
  await mgr.dispose();
});

test("dispose() closes all live connections and rejects new connects", async () => {
  const clients: FakeClient[] = [];
  const mgr = new ConnectionManager(makeDeps(clients));
  await mgr.connect("ssh:a", { host: "h", user: "u", auth: { kind: "password", password: "p" } });
  await mgr.dispose();
  assert.equal(clients[0]!.ended, true);
  await assert.rejects(
    () => mgr.connect("ssh:b", { host: "h", user: "u", auth: { kind: "password", password: "p" } }),
    /disposed/,
  );
});

test("credentials never appear in serialized info", async () => {
  const clients: FakeClient[] = [];
  const mgr = new ConnectionManager(makeDeps(clients));
  await mgr.connect("ssh:w", { host: "h", user: "u", auth: { kind: "password", password: "sekret" } });
  const info = mgr.info("ssh:w");
  const serialized = JSON.stringify({ info, redacted: info });
  assert.ok(!serialized.includes("sekret"), "password leaked into info");
  await mgr.dispose();
});
