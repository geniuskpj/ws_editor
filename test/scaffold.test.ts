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
    dataDir: tmpRoot,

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

  // journal REST round-trip (planm1.md §4): raw body + base64url meta header
  const meta = Buffer.from(
    JSON.stringify({ path: "jr.txt", mtimeMs: 1, size: 3, sha256: null, cursor: 0, scroll: 0 }),
  ).toString("base64url");
  const jput = await fetch(`${base}/api/journal/entry?wid=local&windowId=win-test`, {
    ...auth,
    method: "PUT",
    headers: { authorization: "Bearer test-token", "content-type": "text/plain", "x-wsed-meta": meta },
    body: "abc",
  });
  assert.equal(jput.status, 200);
  assert.equal((await jput.json() as { rev: number }).rev, 1);
  const jlist = await fetch(`${base}/api/journal/entries?wid=local&windowId=win-test`, auth);
  assert.equal((await jlist.json() as { entries: unknown[] }).entries.length, 1);
  const jdel = await fetch(`${base}/api/journal/entry?wid=local&windowId=win-test&path=jr.txt&rev=1`, {
    ...auth,
    method: "DELETE",
  });
  assert.equal(jdel.status, 200);
  assert.equal((await jdel.json() as { removed: boolean }).removed, true);
  // idempotent re-delete after removal -> 200 (glm G7: intent already recorded)
  const jdel2 = await fetch(`${base}/api/journal/entry?wid=local&windowId=win-test&path=jr.txt&rev=1`, {
    ...auth,
    method: "DELETE",
  });
  assert.equal(jdel2.status, 200);
  assert.equal((await jdel2.json() as { removed: boolean }).removed, true);

  // (user request) remote shutdown: gated POST fires the injected hook
  {
    let stopped = false;
    const stoppedApp = createApp(cfg, { onShutdown: () => { stopped = true; } }).app;
    const sserver = serve({ fetch: stoppedApp.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((r) => sserver.once("listening", r));
    const sbase = `http://127.0.0.1:${(sserver.address() as AddressInfo).port}`;
    const noAuth = await fetch(`${sbase}/api/server/shutdown`, { method: "POST" });
    assert.equal(noAuth.status, 401); // gate protects the destructive route
    const yes = await fetch(`${sbase}/api/server/shutdown`, { ...auth, method: "POST" });
    assert.equal(yes.status, 200);
    assert.deepEqual((await yes.json()) as { stopping: boolean }, { stopping: true });
    await new Promise((r) => setTimeout(r, 250)); // the hook fires deferred (response-first)
    assert.equal(stopped, true);
    sserver.close();
  }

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
