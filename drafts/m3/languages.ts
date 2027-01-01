/** Lazy language registry (plan.md D1): dynamic imports keep language packs out
 *  of the initial-load budget — scripts/measure.ts walks the STATIC import
 *  graph only, so these chunks are excluded until actually loaded. */
import type { Extension } from "@codemirror/state";

const loaders: Record<string, () => Promise<Extension>> = {
  javascript: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  typescript: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  jsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true })),
  html: () => import("@codemirror/lang-html").then((m) => m.html()),
  css: () => import("@codemirror/lang-css").then((m) => m.css()),
  json: () => import("@codemirror/lang-json").then((m) => m.json()),
  markdown: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  // (M3 D7) pack completion — each dynamic import builds its own lazy chunk
  python: () => import("@codemirror/lang-python").then((m) => m.python()),
  xml: () => import("@codemirror/lang-xml").then((m) => m.xml()),
  sql: () => import("@codemirror/lang-sql").then((m) => m.sql()),
  rust: () => import("@codemirror/lang-rust").then((m) => m.rust()),
  java: () => import("@codemirror/lang-java").then((m) => m.java()),
  cpp: () => import("@codemirror/lang-cpp").then((m) => m.cpp()),
};

const EXT_MAP: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "tsx",
  jsx: "jsx",
  html: "html",
  htm: "html",
  css: "css",
  json: "json",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  xml: "xml",
  sql: "sql",
  rs: "rust",
  java: "java",
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
};

export function extLanguage(name: string): string | null {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return EXT_MAP[ext] ?? null;
}

/** (M3 D6) files above this size load with NO parser/wrap/fold (plan.md Q3). */
export const LARGE_FILE_BYTES = 5 * 1024 * 1024;

export async function loadLanguage(
  id: string | null,
  sizeBytes: number | null = null,
): Promise<Extension | null> {
  if (id === null) return null;
  if (sizeBytes !== null && sizeBytes > LARGE_FILE_BYTES) return null;
  const loader = loaders[id];
  return loader === undefined ? null : loader();
}
