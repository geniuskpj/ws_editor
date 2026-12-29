/** Size measurement runner (plan.md §10.6): budgets from src/shared/limits.ts,
 *  report -> dist/reports/sizes.json, nonzero exit on breach. Decimal bytes.
 *  Initial-load set = static import graph from dist/ui-meta.json + top-level
 *  CSS + index.html; lazy-only chunks are reported but excluded from budgets. */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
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

// (M3 D8) preview-chunk cap + perf gate vs docs/perf-baseline.json (DEV budgets —
// the prod budgets land at M6; see docs/perf-baselines.md for the context)
const previewChunks = allOutputs
  .filter((o) => /render-/.test(o))
  .map((o) => {
    try {
      return statSync(o).size; // metafile paths are workspace-relative
    } catch {
      return 0;
    }
  });
const previewMax = previewChunks.length ? Math.max(...previewChunks) : 0;
const PERF_PREVIEW_CAP = 210_000;

interface PerfBaseline {
  coldLoad?: { p50?: number };
  warmOpen?: { p50?: number };
}
const baselineStat = await stat("docs/perf-baseline.json").catch(() => null);
const perfRows: Array<{ metric: string; value: string; cap: string; status: string }> = [];
if (baselineStat !== null) {
  const baseline = JSON.parse(await readFile("docs/perf-baseline.json", "utf8")) as PerfBaseline;
  const coldP50 = baseline.coldLoad?.p50 ?? 0;
  const warmP50 = baseline.warmOpen?.p50 ?? 0;
  const coldCap = Math.max(1800, Math.ceil(coldP50 * 1.45));
  const warmCap = Math.max(1400, Math.ceil(warmP50 * 1.4));
  // live perf numbers come from the CDP harness (npm run perf) — measure.ts
  // enforces the size caps here and records the perf caps for that runner
  perfRows.push(
    { metric: "perf.cold-load.p50", value: "cdp", cap: `${coldCap}ms`, status: "see npm run perf" },
    { metric: "perf.warm-open.p50", value: "cdp", cap: `${warmCap}ms`, status: "see npm run perf" },
  );
}
perfRows.push({
  metric: "preview-chunk.raw",
  value: `${previewMax}B`,
  cap: `${PERF_PREVIEW_CAP}B`,
  status: previewMax > PERF_PREVIEW_CAP ? "FAIL" : "PASS",
});

const report = {
  generatedAt: new Date().toISOString(),
  initialChunks: staticJs,
  lazyExcluded: allOutputs.filter((o) => !staticJs.includes(o)),
  budgets,
  perf: perfRows,
};
await mkdir("dist/reports", { recursive: true });
await writeFile("dist/reports/sizes.json", JSON.stringify(report, null, 2));
console.table(budgets);
if (perfRows.length) console.table(perfRows);
process.exit(budgets.some((b) => b.status === "FAIL") || perfRows.some((p) => p.status === "FAIL") ? 1 : 0);
