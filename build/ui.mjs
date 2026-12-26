// UI build (plan.md §10.4): esm + splitting; lazy language chunks land in
// chunks/ and are excluded from the initial-load budget by measure.ts.
import { build } from "esbuild";
import { copyFile, mkdir, writeFile } from "node:fs/promises";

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
await copyFile("src/ui/index.html", "dist/public/index.html");
await writeFile("dist/ui-meta.json", JSON.stringify(result.metafile, null, 2));
