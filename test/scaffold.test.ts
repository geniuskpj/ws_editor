/** Scaffold smoke (plan.md §10.6, SC-01..08). Runs the app in-process — no
 *  subprocess, so tests stay fast and portable. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/server";
import type { EditorConfig } from "../src/config";
import { assets } from "../src/ui-assets";

test("scaffold smoke SC-01..08", async (t) => {
  const tmpRoot = path.join(process.cwd(), "dist", "test-workspace");
  const publicDir = path.join(process.cwd(), "dist", "public");
  await mkdir(tmpRoot, { recursive: true });
  await mkdir(publicDir, { recursive: true });
  await writeFile(path.join(publicDir, "index.html"), "<html>wsedit-disk</html>");
  await writeFile(path.join(publicDir, "app.js"), "// wsedit-disk-js");
  await writeFile(path.join(publicDir, "styles.css"), "body{}");
  await writeFile(path.join(tmpRoot, "hello.txt"), "hello wsedit");

  const cfg: EditorConfig = {
    port: 0,
    host: "127.0.0.1",
    token: "test-token",
    tokenGenerated: false,
    workspaceRoot: tmpRoot,
    packaged: false,
    dev: false,
    originExtra: [],
  };
  const { app, workspace } = createApp(cfg);
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const auth = { headers: { authorization: "Bearer test-token" } };

  t.after(async () => {
    workspace.dispose();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  // SC-01 boot/health
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { ok: boolean }).ok, true);

  // SC-02..04 UI doc + js + css from disk
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/app.js`)).status, 200);
  assert.equal((await fetch(`${base}/styles.css`)).status, 200);

  // SC-05 unauthorized / SC-06 authorized
  assert.equal((await fetch(`${base}/api/ws/files?path=.`)).status, 401);
  const files = await fetch(`${base}/api/ws/files?path=.`, auth);
  assert.equal(files.status, 200);
  const body = await files.json() as { entries: Array<{ name: string }> };
  assert.ok(body.entries.some((e) => e.name === "hello.txt"));

  // file round-trip over HTTP (workspace write/read path)
  const put = await fetch(`${base}/api/ws/file`, {
    ...auth,
    method: "PUT",
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ path: "round.txt", text: "abc" }),
  });
  assert.equal(put.status, 200);
  const get = await fetch(`${base}/api/ws/file?path=round.txt`, auth);
  assert.equal((await get.json() as { text: string }).text, "abc");

  // containment 403 over HTTP
  assert.equal((await fetch(`${base}/api/ws/file?path=../outside.txt`, auth)).status, 403);

  // SC-08 embedded UI in packaged mode
  assets["/index.html"] = Buffer.from("<html>wsedit-embedded</html>").toString("base64");
  t.after(() => {
    delete assets["/index.html"];
  });
  const packed = createApp({ ...cfg, packaged: true }).app;
  const pserver = serve({ fetch: packed.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => pserver.once("listening", r));
  const pport = (pserver.address() as AddressInfo).port;
  const page = await fetch(`http://127.0.0.1:${pport}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /wsedit-embedded/);
  await new Promise<void>((r) => pserver.close(() => r()));

  // SC-07 clean shutdown == the t.after server.close() above
});
