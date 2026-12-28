/** Terminal transport tests (planm2.md commit 3): attach-frame auth, replay,
 *  data/resize/ack frames, backpressure — fake processes, real HTTP+WS. */
import test from "node:test";
import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import WebSocket from "ws";
import { Hono } from "hono";
import { createApp } from "../src/server";
import { loadConfig } from "../src/config";
import { attachTerminalRoutes } from "../src/terminal/routes";
import { LocalTerminal, type LocalTerminalOpts } from "../src/terminal/local";

const PORT_RE = /127\.0\.0\.1:\d+/;

function fakeChild(pid: number): ChildProcessWithoutNullStreams {
  const child = new EventEmitter();
  const written: string[] = [];
  Object.assign(child, {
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
  });
  return child as unknown as ChildProcessWithoutNullStreams;
}

async function setup(attachTimeoutMs = 400) {
  const cfg = loadConfig({ ...process.env, WSEDIT_TOKEN: "test-token-123456", WSEDIT_PORT: "0" });
  const children: ChildProcessWithoutNullStreams[] = [];
  const opts: LocalTerminalOpts = {
    bridge: { kind: "script", exe: "script.exe", label: "test" },
    bashPath: "C:\\Git\\usr\\bin\\bash.exe",
    workspaceRoot: cfg.workspaceRoot,
    spawnImpl: () => {
      const c = fakeChild(2000 + children.length + 1);
      children.push(c);
      return c;
    },
    taskkillImpl: (pid) => {
      const c = children.find((x) => x.pid === pid);
      c?.emit("close", 0, null); // real taskkill /T /F makes the child close
    },
  };
  const hub = new LocalTerminal(opts);
  const { app } = createApp(cfg);
  const wrapped = new Hono();
  wrapped.route("/", app);
  const server = serve({ fetch: wrapped.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", r));
  attachTerminalRoutes(server, wrapped, hub, { token: cfg.token, originExtra: cfg.originExtra, host: cfg.host, attachTimeoutMs });
  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}/api/ws/terminal`;
  const auth = { headers: { authorization: "Bearer test-token-123456" } };
  return {
    hub,
    children,
    base,
    wsBase,
    auth,
    close: () => {
      // open WS/keep-alive sockets must not hold close() (ServerType union
      // lacks closeAllConnections — narrow to the http Server)
      const http = server as unknown as { closeAllConnections?: () => void };
      http.closeAllConnections?.();
      server.close();
    },
  };
}

function onceOpen(ws: WebSocket): Promise<void> {
  return new Promise((r) => ws.on("open", r));
}

/** (fix: listener-registration race) frames can arrive BETWEEN awaits — a
 *  once-per-call listener loses them. ONE permanent listener feeds a queue;
 *  next() drains it or waits. */
function frameQueue(ws: WebSocket): {
  next: (timeoutMs?: number) => Promise<Record<string, unknown>>;
} {
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(f: Record<string, unknown>) => void> = [];
  let closed = false;
  ws.on("message", (raw) => {
    const f = JSON.parse(String(raw)) as Record<string, unknown>;
    const w = waiters.shift();
    if (w !== undefined) w(f);
    else queue.push(f);
  });
  ws.on("close", (code) => {
    closed = true;
    const w = waiters.shift();
    if (w !== undefined) w({ t: "__closed", code });
  });
  return {
    next(timeoutMs = 2000): Promise<Record<string, unknown>> {
      const q = queue.shift();
      if (q !== undefined) return Promise.resolve(q);
      if (closed) return Promise.resolve({ t: "__closed" });
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("frame timeout")), timeoutMs);
        waiters.push((f) => {
          clearTimeout(t);
          resolve(f);
        });
      });
    },
  };
}

test("W-01 REST: session open/list/delete through the guarded routes", async () => {
  const t = await setup();
  const noAuth = await fetch(`${t.base}/api/terminal/sessions`, { method: "POST" });
  assert.equal(noAuth.status, 401); // gate protects terminal REST too
  const opened = await fetch(`${t.base}/api/terminal/sessions`, {
    ...t.auth,
    method: "POST",
    headers: { ...t.auth.headers, "content-type": "application/json" },
    body: JSON.stringify({ cols: 100, rows: 30 }),
  });
  assert.equal(opened.status, 200);
  const { id } = (await opened.json()) as { id: string };
  const listed = await fetch(`${t.base}/api/terminal/sessions`, t.auth);
  assert.equal(((await listed.json()) as { sessions: { id: string }[] }).sessions.length, 1);
  const closed = await fetch(`${t.base}/api/terminal/sessions/${id}`, { ...t.auth, method: "DELETE" });
  assert.equal(closed.status, 200);
  t.close();
});

test("W-02 attach without a token frame times out and closes", async () => {
  const t = await setup(250);
  const ws = new WebSocket(t.wsBase);
  await onceOpen(ws);
  const frames = frameQueue(ws);
  const last = await frames.next(1500);
  assert.equal(last.t, "__closed"); // attach timeout → close, no data
  t.close();
});

test("W-03 attach with a WRONG token is rejected", async () => {
  const t = await setup(2000);
  const ws = new WebSocket(t.wsBase);
  await onceOpen(ws);
  ws.send(JSON.stringify({ t: "attach", token: "wrong", id: "term-1", after: null }));
  const frames = frameQueue(ws);
  const last = await frames.next(1500);
  assert.equal(last.t, "__closed");
  t.close();
});

test("W-04 attach → ready+replay → data frame → child stdin written", async () => {
  const t = await setup();
  const session = await t.hub.open({ cols: 80, rows: 24 });
  t.children[0]!.stdout.emit("data", Buffer.from("boot output"));
  const ws = new WebSocket(t.wsBase);
  const frames = frameQueue(ws); // (fix) ONE permanent listener — frames arriving
  // between awaits must queue, not be lost to a late once() registration
  await onceOpen(ws);
  ws.send(JSON.stringify({ t: 'attach', token: 'test-token-123456', id: session.id, after: null }));
  const ready = await frames.next();
  assert.equal(ready.t, "ready");
  assert.equal(ready.truncated, false);
  const data = await frames.next();
  assert.equal(data.t, "data");
  const text = Buffer.from(String(data.b64), "base64").toString("utf8");
  assert.equal(text, "boot output");
  // input frame → child stdin
  ws.send(JSON.stringify({ t: "data", b64: Buffer.from("ls\r", "utf8").toString("base64") }));
  await new Promise((r) => setTimeout(r, 30));
  const child = t.children[0] as unknown as { __written: string[] };
  assert.ok(child.__written.includes("ls\r"));
  await session.close();
  t.close();
});

test("W-05 replay from a byte cursor resumes mid-stream", async () => {
  const t = await setup();
  const session = await t.hub.open({ cols: 80, rows: 24 });
  t.children[0]!.stdout.emit("data", Buffer.from("abcdef"));
  const ws = new WebSocket(t.wsBase);
  await onceOpen(ws);
  ws.send(JSON.stringify({ t: "attach", token: "test-token-123456", id: session.id, after: 3 }));
  const frames = frameQueue(ws);
  const ready = await frames.next();
  assert.equal(ready.t, "ready");
  assert.equal(ready.from, 3);
  const data = await frames.next();
  const text = Buffer.from(String(data.b64), "base64").toString("utf8");
  assert.equal(text, "def"); // exclusive cursor 3 → only def
  ws.close();
  await session.close();
  t.close();
});

test("W-06 attach to an unknown session is rejected", async () => {
  const t = await setup(2000);
  const ws = new WebSocket(t.wsBase);
  await onceOpen(ws);
  ws.send(JSON.stringify({ t: "attach", token: "test-token-123456", id: "term-404", after: null }));
  const frames = frameQueue(ws);
  const last = await frames.next(1500);
  assert.equal(last.t, "__closed");
  t.close();
});
