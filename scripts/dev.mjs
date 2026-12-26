// Dev runner (plan.md §10.2): quick UI build, then the server via tsx with
// WSEDIT_DEV=1 (static UI served from dist/public on disk).
import { spawn, spawnSync } from "node:child_process";
import process from "node:process";

const ui = spawnSync(process.execPath, ["build/ui.mjs"], { stdio: "inherit" });
if (ui.status !== 0) process.exit(ui.status ?? 1);

const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
  stdio: "inherit",
  env: { ...process.env, WSEDIT_DEV: "1" },
});
child.on("exit", (code) => process.exit(code ?? 0));
