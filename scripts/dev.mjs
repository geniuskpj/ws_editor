// Dev runner (plan.md §10.2): quick UI build, then the server via tsx with
// WSEDIT_DEV=1 (static UI served from dist/public on disk).
// (smoke feedback) assets.mjs ALSO runs — an app-creation-time snapshot of
// dist/public plus a stale embedded manifest meant a long-lived dev process
// served the ancient M0 UI no matter how often the browser cache was cleared.
import { spawn, spawnSync } from "node:child_process";
import process from "node:process";

const ui = spawnSync(process.execPath, ["build/ui.mjs"], { stdio: "inherit" });
if (ui.status !== 0) process.exit(ui.status ?? 1);
const assets = spawnSync(process.execPath, ["build/assets.mjs"], { stdio: "inherit" });
if (assets.status !== 0) process.exit(assets.status ?? 1);

const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
  stdio: "inherit",
  env: { ...process.env, WSEDIT_DEV: "1" },
});
child.on("exit", (code) => process.exit(code ?? 0));

// (user bug: node lingers in ps after Ctrl+C) forward signals to the child and
// never outlive it. On msys/git-bash a console Ctrl+C or a killed wrapper used
// to orphan the server child (no signal delivery on Windows console chains).
let forwarded = false;
const forward = (sig) => {
  if (forwarded) return;
  forwarded = true;
  try { child.kill(sig); } catch { /* child already gone */ }
  // do not exit immediately: give the child a moment, then hard-exit so the
  // wrapper can never linger even if the child ignores everything
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGINT", () => forward("SIGINT"));
process.on("SIGTERM", () => forward("SIGTERM"));
if (process.stdin && process.stdin.isTTY) { // TTY-only: background EOF must not kill the child
  process.stdin.once("close", () => forward("SIGINT"));
  process.stdin.once("end", () => forward("SIGINT"));
}
