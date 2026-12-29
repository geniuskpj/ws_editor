// UI build (plan.md §10.4): esm + splitting; lazy language chunks land in
// chunks/ and are excluded from the initial-load budget by measure.ts.
import { build } from "esbuild";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";

// (M3 wiring fix) stale chunks accumulated across builds (two xterm variants
// found in dist — assets.mjs then embedded ALL of them). Clean chunk dir first.
rmSync("dist/public/chunks", { recursive: true, force: true });

const result = await build({
  entryPoints: { app: "src/ui/index.tsx" },
  outdir: "dist/public",
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  splitting: true,
  minify: true,
  sourcemap: false,
  metafile: true,
  entryNames: "[name]",
  chunkNames: "chunks/[name]-[hash]",
  jsx: "automatic",
  jsxImportSource: "preact",
  logLevel: "info",
});

await mkdir("dist/public", { recursive: true });
// (smoke feedback — THE "very bad UI" root cause) the stylesheet was never
// copied: dist/public/styles.css held an M0-era `body{}` placeholder, so the
// whole app rendered unstyled (white/black, vertically stacked)
await copyFile("src/ui/styles.css", "dist/public/styles.css");
await copyFile("node_modules/@xterm/xterm/css/xterm.css", "dist/public/xterm.css");
// (smoke feedback) build stamp so the RUNNING UI is identifiable on sight —
// the session dialog shows it; a stale server/browser is instantly visible
const buildStamp = new Date().toISOString().replace("T", " ").slice(0, 19);
const indexHtml = await readFile("src/ui/index.html", "utf8");
await writeFile(
  "dist/public/index.html",
  indexHtml.replace("</head>", `  <meta name="app-build" content="${buildStamp}" />\n  </head>`),
);
await writeFile("dist/ui-meta.json", JSON.stringify(result.metafile, null, 2));
