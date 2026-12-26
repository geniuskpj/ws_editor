// `bun build --compile` wrapper (plan.md §10.4). Flags VERIFY per installed Bun
// (CI pins Bun 1.4.4); bun is not required on the dev box until D07.
import { spawnSync } from "node:child_process";
import process from "node:process";

const target =
  process.argv[2] ?? (process.platform === "win32" ? "bun-windows-x64" : "bun-linux-x64");
const args = [
  "build",
  "dist/server/index.js",
  "--compile",
  `--target=${target}`,
  "--outfile",
  "dist/ws_editor.exe",
];
console.log(`[compile] bun ${args.join(" ")}`);
const r = spawnSync("bun", args, { stdio: "inherit" });
if (r.error !== undefined && r.error !== null) {
  console.error(`[compile] bun not found (${r.error.message}) — install Bun 1.4.x first`);
  process.exit(1);
}
process.exit(r.status ?? 1);
