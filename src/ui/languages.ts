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
};

export function extLanguage(name: string): string | null {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return EXT_MAP[ext] ?? null;
}

export async function loadLanguage(id: string | null): Promise<Extension | null> {
  if (id === null) return null;
  const loader = loaders[id];
  return loader === undefined ? null : loader();
}
