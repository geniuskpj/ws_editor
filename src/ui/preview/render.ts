/** Pure Markdown/HTML preview rendering and sanitization pipeline (no DOM access).
 *
 *  (draft note) DOMPurify hooks need a DOM — in node --test runs addHook is a
 *  no-op here, so unit tests exercise uriPolicy/normalizeInput via __internals
 *  directly; full-pipeline hook coverage runs in the headless browser suite.
 *  (draft note) renderPreview is SYNCHRONOUS and relies on module-global
 *  activeRun — never await inside it; reentrancy is safe only because no
 *  async boundary exists between set/clear. */

import DOMPurify, { type Config } from "dompurify";
import { Marked } from "marked";
import { markedHighlight } from "marked-highlight";
import hljs from "highlight.js/lib/core";
import type { LanguageFn } from "highlight.js";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const GRAMMARS: ReadonlyArray<readonly [string, LanguageFn]> = [
  ["javascript", javascript], ["typescript", typescript], ["json", json],
  ["bash", bash], ["python", python], ["go", go], ["rust", rust], ["sql", sql],
  ["css", css], ["xml", xml], ["yaml", yaml], ["markdown", markdown],
  ["diff", diff], ["c", c], ["cpp", cpp], ["java", java],
];
for (const [name, grammar] of GRAMMARS) hljs.registerLanguage(name, grammar);

/** Input payload for preview rendering. */
export interface RenderInput {
  text: string;
  kind: "markdown" | "html";
}

/** Sanitized HTML output and non-fatal diagnostics. */
export interface RenderResult {
  html: string;
  warnings: string[];
}

const MAX_HIGHLIGHT_BYTES = 100 * 1024;
const FALLBACK_HTML = "<p>preview error</p>";
const textEncoder = new TextEncoder();

const URI_ATTRS = new Set([
  "href", "src", "xlink:href", "action", "formaction", "poster", "cite", "background", "longdesc",
]);

const forbidTags: readonly string[] = [
  "script", "style", "iframe", "frame", "frameset", "object", "embed", "applet",
  "form", "input", "button", "textarea", "select", "meta", "link", "base",
  "noscript", "template", "svg", "math", "foreignobject", "use", "animate", "set",
  "handler", "listener",
];

const FORBID_ATTRS: readonly string[] = [
  "srcdoc", "formaction", "xlink:href", "srcset", "ping", // (ds review #6) srcset bypasses uriPolicy — deny
  // (neon review #3) inline style attr denied: hljs themes come from the pane's
  // own <style> tag, never through sanitize — kills CSS overlay spoofing
  "style",
  "onerror", "onload", "onclick", "onmouseover", "onfocus", "onblur", "onsubmit", "oninput", "onchange",
];

/** DOMPurify configuration enforcing strict tag, event-handler, and URI policies.
 *  (neon review #2) RETURN_DOM/RETURN_DOM_FRAGMENT pinned false so the string-
 *  returning overload is selected under exactOptionalPropertyTypes. */
export const HOOKS_CFG: Config & {
  RETURN_DOM: false;
  RETURN_DOM_FRAGMENT: false;
  RETURN_TRUSTED_TYPE: false;
} = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: [...forbidTags],
  FORBID_ATTR: [...FORBID_ATTRS],
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP:
    // (neon review #4) data:image requires base64 payload; relative URLs allowed
    /^(?:(?:https?|mailto):|data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+|#|(?!\/\/|\\\\|\/\\|\\|[^/?#]*:))/i,
  RETURN_DOM: false,
  RETURN_DOM_FRAGMENT: false,
  RETURN_TRUSTED_TYPE: false,
};

interface RunContext {
  warnings: string[];
  strippedAttrs: number;
}

let activeRun: RunContext | null = null;
let hooksRegistered = false;

/** Strips a leading UTF-8 BOM and normalizes CRLF/CR newlines to LF. */
function normalizeInput(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** Allows http(s), mailto, safe relative/# anchors, and raster data:image URIs; blocks UNC/script schemes. */
function uriPolicy(raw: string): boolean {
  const trimmed = raw.trim();  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  if (/^(?:\\|\/\/|\/\\)/.test(trimmed)) return false;  if (trimmed.startsWith("#")) return true;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]?.toLowerCase() ?? "";
    if (scheme === "http" || scheme === "https") return /^https?:\/\/[^\\/\s]+[^\s]*$/i.test(trimmed);
    if (scheme === "mailto") return /^mailto:[^\s]+$/i.test(trimmed);
    // (neon review #4) base64 payload required — no data:image/svg, no url-encoded
    if (scheme === "data") return /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed);
    return false;
  }
  if (/^[^/?#]*:/.test(trimmed)) return false;
  return !trimmed.includes("\\");
}

function escapeHtml(code: string): string {
  return code
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ensureSanitizeHooks(): void {
  if (hooksRegistered || typeof DOMPurify.addHook !== "function") return;
  DOMPurify.addHook("uponSanitizeAttribute", (_node, data) => {
    const attr = data.attrName.toLowerCase();
    if (attr.startsWith("on")) {
      data.keepAttr = false;
      if (activeRun) activeRun.strippedAttrs += 1;
      return;
    }
    if (URI_ATTRS.has(attr) && !uriPolicy(data.attrValue)) {
      data.keepAttr = false;
      if (activeRun) activeRun.strippedAttrs += 1;
    }
  });
  hooksRegistered = true;
}

const markedInstance = new Marked(
  markedHighlight({
    langPrefix: "hljs language-",
    highlight(code: string, lang: string): string {
      const byteLen = textEncoder.encode(code).length;
      if (byteLen > MAX_HIGHLIGHT_BYTES) {
        activeRun?.warnings.push(
          `skipped syntax highlight for code fence (${byteLen} bytes > ${MAX_HIGHLIGHT_BYTES} bytes)`
        );
        return escapeHtml(code);
      }
      const id = lang.trim().toLowerCase();
      if (id && hljs.getLanguage(id)) {
        try {
          return hljs.highlight(code, { language: id, ignoreIllegals: true }).value;
        } catch (err: unknown) {
          activeRun?.warnings.push(`highlight error (${id}): ${errorMessage(err)}`);
          return escapeHtml(code);
        }
      }
      return escapeHtml(code);
    },
  })
);

/** Renders Markdown or HTML into sanitized preview HTML without ever throwing. */
export function renderPreview(input: RenderInput): RenderResult {
  const ctx: RunContext = { warnings: [], strippedAttrs: 0 };
  activeRun = ctx;
  try {
    // (neon review #1) fail-closed: DOMPurify without a DOM silently returns
    // input UNsanitized — refuse to render instead of trusting it
    if (!DOMPurify.isSupported) throw new Error("sanitizer unavailable");
    ensureSanitizeHooks();
    const rawHtml =
      input.kind === "markdown"
        ? markedInstance.parse(normalizeInput(input.text), { async: false })
        : input.text;
    const html = DOMPurify.sanitize(rawHtml, HOOKS_CFG);
    const removed = Array.isArray(DOMPurify.removed) ? DOMPurify.removed : [];
    const strippedTags = removed.filter((r) => "element" in r && Boolean(r.element)).length;    if (strippedTags > 0) ctx.warnings.push(`stripped ${strippedTags} blocked tag(s)`);
    if (ctx.strippedAttrs > 0) ctx.warnings.push(`stripped ${ctx.strippedAttrs} blocked attr(s)/URI(s)`);
    return { html, warnings: ctx.warnings };
  } catch (err: unknown) {    ctx.warnings.push(`preview parser error: ${errorMessage(err)}`);
    let html = FALLBACK_HTML;
    if (DOMPurify.isSupported) {
      try {
        html = DOMPurify.sanitize(FALLBACK_HTML, HOOKS_CFG);
      } catch {
        html = FALLBACK_HTML;
      }
    }
    return { html, warnings: ctx.warnings };
  } finally {
    activeRun = null;
  }
}

/** Test-only internal hooks for unit testing normalization, URI filtering, and tag blocklist. */
export const __internals = { normalizeInput, uriPolicy, forbidTags } as const;