/** LocalTerminal hub tests (planm2.md commit 2) — fake processes keep the
 *  lifecycle deterministic: open/echo/replay, coalesced flush, ring eviction,
 *  kill tree on close, reset same-id, idempotent dispose. */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { LocalTerminal, type LocalTerminalOpts } from "../src/terminal/local";

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter & { write?: unknown };
  stderr: EventEmitter;
  stdin: { write: (data: string, enc?: string) => boolean };
  kill: () => void;
}

function fakeChild(pid: number): ChildProcessWithoutNullStreams {
  const child = new EventEmitter();
  const written: string[] = [];
  const fake = {
    pid,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: {
      write: (data: string) => {
        written.push(data);
        return true;
      },
    },
    kill: () => true,
    __written: written,
  };
  Object.assign(child, fake);
  return child as unknown as ChildProcessWithoutNullStreams;
}

function harness() {
  const children: ChildProcessWithoutNullStreams[] = [];
  const killed: number[] = [];
  const opts: LocalTerminalOpts = {
    bridge: { kind: "script", exe: "script.exe", label: "test" },
    bashPath: "C:\\Git\\usr\\bin\\bash.exe",
    workspaceRoot: "C:\\tmp",
    spawnImpl: () => {
      const c = fakeChild(1000 + children.length + 1);
      children.push(c);
      return c;
    },
    taskkillImpl: (pid) => {
      killed.push(pid);
      // real taskkill /T /F makes the child exit — emit so close() resolves fast
      const c = children.find((x) => x.pid === pid);
      c?.emit("exit", 0, null);
    },
  };
  const hub = new LocalTerminal(opts);
  return { hub, opts, children, killed };
}

test("T-01 open → ready → stdout reaches onData; replay returns it", async () => {
  const h = harness();
  const session = await hub_open(h, 80, 24);
  const got: string[] = [];
  session.onData((c) => got.push(c));
  const child = h.children[0]!;
  child.stdout.emit("data", Buffer.from("hello "));
  child.stdout.emit("data", Buffer.from("world"));
  await new Promise((r) => setTimeout(r, 45)); // 30ms coalescing window
  assert.equal(got.join(""), "hello world");
  assert.equal(session.replay(), "hello world");
  assert.equal(session.info.state, "ready");
});

test("T-02 writes forward to the child stdin", async () => {
  const h = harness();
  const session = await hub_open(h, 80, 24);
  session.write("ls\r");
  const child = h.children[0] as unknown as { __written: string[] };
  assert.deepEqual(child.__written, ["ls\r"]);
  await session.close();
});

test("T-03 close kills the process tree via taskkill /T /F", async () => {
  const h = harness();
  const session = await hub_open(h, 80, 24);
  await session.close();
  assert.deepEqual(h.killed, [1001]);
  assert.equal(session.info.state, "closed");
});

test("T-04 ring evicts whole chunks at the 256KiB cap", async () => {
  const h = harness();
  const session = await hub_open(h, 80, 24);
  const big = Buffer.alloc(200 * 1024, 0x61); // 200KB 'a'
  session.onData(() => {});
  h.children[0]!.stdout.emit("data", big);
  h.children[0]!.stdout.emit("data", big);
  h.children[0]!.stdout.emit("data", big); // 600KB pushed → ring keeps ~last 256KB
  const replay = session.replay();
  assert.ok(replay.length <= 256 * 1024, `replay ${replay.length} over cap`);
  assert.ok(replay.startsWith("a"), "eviction is chunk-atomic (still valid utf8)");
});

test("T-05 reset respawns with the SAME id", async () => {
  const h = harness();
  const session = await hub_open(h, 80, 24);
  await h.hub.reset(session.id);
  assert.deepEqual(h.killed, [1001]);
  const infos = h.hub.sessions();
  assert.equal(infos.length, 1);
  assert.equal(infos[0]?.id, session.id);
  assert.equal(h.children.length, 2); // a NEW child process
  await h.hub.close(session.id);
});

test("T-06 close is idempotent; unknown close is a no-op", async () => {
  const h = harness();
  const session = await hub_open(h, 80, 24);
  await session.close();
  await session.close(); // second call must not throw or re-kill
  await h.hub.close("term-999"); // unknown id — no-op
  assert.deepEqual(h.killed, [1001]);
});

test("T-07 dispose closes every session and rejects new opens", async () => {
  const h = harness();
  const session = await hub_open(h, 80, 24);
  const s2 = await h.hub.open({ cols: 80, rows: 24 });
  await h.hub.dispose();
  assert.deepEqual(h.killed, [1001, 1002]);
  await assert.rejects(() => h.hub.open({ cols: 80, rows: 24 }));
  await s2.close(); // idempotent after dispose
});

test("T-08 capabilities report a fully interactive local terminal", () => {
  const h = harness();
  assert.deepEqual(h.hub.capabilities(), { interactive: true, resize: true, replay: true });
});

// helper: open through the hub and wait for the ready transition
async function hub_open(h: ReturnType<typeof harness>, cols: number, rows: number) {
  const session = await h.hub.open({ cols, rows });
  return session;
}
