/** Size measurement runner (plan.md §10.6): budgets from src/shared/limits.ts,
 *  report -> dist/reports/sizes.json, nonzero exit on breach. Decimal bytes.
 *  Initial-load set = static import graph from dist/ui-meta.json + top-level
 *  CSS + index.html; lazy-only chunks are reported but excluded from budgets. */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LIMITS } from "../src/shared/limits";
import {
  budgetResult,
  collectStaticJs,
  measureFile,
  type EsbuildMetafile,
  type FileMeasure,
} from "../src/shared/measure";

const uiMeta = (await readFile("dist/ui-meta.json", "utf8")
  .then((s) => JSON.parse(s) as EsbuildMetafile)
  .catch(() => null)) as EsbuildMetafile | null;
if (uiMeta === null) {
  console.error("[measure] dist/ui-meta.json missing — run npm run build:ui first");
  process.exit(1);
}

const staticJs = collectStaticJs(uiMeta, "src/ui/index.tsx");
if (staticJs.length === 0) {
  // an empty static set would make every budget PASS vacuously
  console.error("[measure] UI entry not found in dist/ui-meta.json — metafile stale? rerun npm run build:ui");
  process.exit(1);
}
const jsMeasures: FileMeasure[] = [];
// metafile output keys are repo-relative (e.g. dist/public/app.js)
for (const rel of staticJs) {
  jsMeasures.push(await measureFile(path.resolve(rel)));
}

const dirEntries = await readdir("dist/public", { withFileTypes: true }).catch(() => []);
const cssMeasures: FileMeasure[] = [];
for (const d of dirEntries) {
  if (d.isFile() && d.name.endsWith(".css")) {
    cssMeasures.push(await measureFile(path.join("dist", "public", d.name)));
  }
}
const htmlMeasure = await measureFile(path.join("dist", "public", "index.html")).catch(() => null);

const sum = (ms: FileMeasure[], key: "rawBytes" | "brotliBytes"): number =>
  ms.reduce((s, m) => s + m[key], 0);
const rawBytes = sum(jsMeasures, "rawBytes") + sum(cssMeasures, "rawBytes") + (htmlMeasure?.rawBytes ?? 0);
const brotliBytes =
  sum(jsMeasures, "brotliBytes") + sum(cssMeasures, "brotliBytes") + (htmlMeasure?.brotliBytes ?? 0);

const serverStat = await stat("dist/server/index.js").catch(() => null);
const exeStat = await stat("dist/ws_editor.exe").catch(() => null);

const budgets = [
  budgetResult("ui.raw", rawBytes, LIMITS.uiRawBytes),
  budgetResult("ui.brotli", brotliBytes, LIMITS.uiBrotliBytes),
];
if (serverStat !== null) budgets.push(budgetResult("server.js", serverStat.size, LIMITS.serverJsBytes));
if (exeStat !== null) budgets.push(budgetResult("packaged.exe", exeStat.size, LIMITS.executableBytes));

const allOutputs = Object.keys(uiMeta.outputs ?? {});
const report = {
  generatedAt: new Date().toISOString(),
  initialChunks: staticJs,
  lazyExcluded: allOutputs.filter((o) => !staticJs.includes(o)),
  budgets,
};
await mkdir("dist/reports", { recursive: true });
await writeFile("dist/reports/sizes.json", JSON.stringify(report, null, 2));
console.table(budgets);
process.exit(budgets.some((b) => b.status === "FAIL") ? 1 : 0);
