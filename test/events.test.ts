/** Multiplexed events hub test (planm1.md §8): resync-on-subscribe, per-wid
 *  seq fs frames, ping/pong, token rejection. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { createApp } from "../src/server";
import { attachEventsHub } from "../src/hub/events";
import type { EditorConfig } from "../src/config";
import type { EventsServerFrame } from "../src/shared/protocol";

function waitFrame(ws: WebSocket, pred: (f: EventsServerFrame) => boolean, ms = 5000): Promise<EventsServerFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`frame wait timeout (${ms}ms)`));
    }, ms);
    const onMsg = (data: unknown): void => {
      let f: EventsServerFrame;
      try {
        f = JSON.parse(String(data)) as EventsServerFrame;
      } catch {
        return;
      }
      if (pred(f)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(f);
      }
    };
    ws.on("message", onMsg);
  });
}

test("events hub: resync, fs frames with seq, ping/pong, auth", async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "wsed-events-"));
  const cfg: EditorConfig = {
    port: 0,
    host: "127.0.0.1",
    token: "test-token",
    tokenGenerated: false,
    workspaceRoot: tmpRoot,
    dataDir: tmpRoot,

    packaged: false,
    dev: false,
    originExtra: [],
  };
  const { app, workspace } = createApp(cfg);
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const hub = attachEventsHub(server, workspace, { token: cfg.token, originExtra: [] });
  const port = (server.address() as AddressInfo).port;

  t.after(async () => {
    hub.close();
    workspace.dispose();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  // unauthorized upgrade is destroyed (no open within a short window)
  const bad = new WebSocket(`ws://127.0.0.1:${port}/api/ws/events?token=WRONG`);
  const badOutcome = await new Promise<string>((resolve) => {
    const t2 = setTimeout(() => resolve("no-open"), 800);
    bad.on("open", () => {
      clearTimeout(t2);
      resolve("opened");
    });
    bad.on("error", () => {
      clearTimeout(t2);
      resolve("error");
    });
  });
  assert.notEqual(badOutcome, "opened", "wrong token must not open the hub");

  // authorized client: subscribe -> resync(seq) FIRST
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws/events?token=test-token`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const resync = waitFrame(ws, (f) => f.type === "resync");
  ws.send(JSON.stringify({ t: "subscribe", wid: "local" }));
  const resyncFrame = (await resync) as { type: "resync"; seq: number; wid: string };
  assert.equal(resyncFrame.type, "resync");
  assert.equal(resyncFrame.wid, "local");
  assert.equal(resyncFrame.seq, 0);

  // fs change -> frame with seq >= 1
  const fsFrameP = waitFrame(ws, (f) => f.type === "fs");
  await writeFile(path.join(tmpRoot, "evt.txt"), "hello");
  const fsFrame = (await fsFrameP) as { type: "fs"; seq: number; payload: { path: string; kind: string } };
  assert.equal(fsFrame.type, "fs");
  assert.ok(fsFrame.seq >= 1);
  assert.equal(fsFrame.payload.path, "evt.txt");

  // ping -> pong
  const pongP = waitFrame(ws, (f) => f.type === "pong");
  ws.send(JSON.stringify({ t: "ping" }));
  assert.equal(((await pongP) as { type: string }).type, "pong");

  // second client: resync carries the CURRENT seq (watermark), not 0
  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/api/ws/events?token=test-token`);
  await new Promise<void>((resolve, reject) => {
    ws2.once("open", resolve);
    ws2.once("error", reject);
  });
  const resync2P = waitFrame(ws2, (f) => f.type === "resync");
  ws2.send(JSON.stringify({ t: "subscribe", wid: "local" }));
  const resync2 = (await resync2P) as { seq: number };
  assert.ok(resync2.seq >= 1, `second client resync seq should be >=1, got ${resync2.seq}`);

  ws.close();
  ws2.close();
});
