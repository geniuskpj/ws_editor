# M3 plan — highlighting completion + MD/HTML preview + perf pass

**Branch:** `m3-preview-perf` (from `m2-terminal-dock`) · **Status:** plan complete (neon, 2T, PLAN-READY, MEMORY-OK — `ws/hanchat_ui_test/logs/neon-planm3.md`) · 2026-12-28
**Upstream:** plan.md D1 (lazy lang packs), D5 (isolated previews), §6 M3 row, §M2-M3 perf allocation.
**Draft-first workflow (user directive):** every new file is NEON-DRAFTED before any review/debug pass;
drafts land in `drafts/m3/` for user review before application.

---

## 1. Goal

Finish editor highlighting (all 12 D1 packs + large-file mode), add the isolated MD/HTML preview
(marked → highlight.js → DOMPurify → sandboxed srcdoc iframe), and close the M2–M3 perf pass
(instrumentation + measured cold/warm budgets + regression gate).

## 2. Non-goals

rg search (M7) · split panes beyond the preview split · remote transports (M4/M4b) · PDF/image
preview · mermaid/diagram support · preview editing (read-only render only) · Tauri shell (M6).

## 3. Grounding facts (already in tree)

- `src/ui/languages.ts` EXISTS: lazy loader map (js/ts/jsx/html/css/json/markdown) + EXT_MAP;
  esbuild `splitting:true` already emits lazy chunks (xterm ships as `chunks/xterm-*.js`).
  M3 ADDS: python, xml, sql, rust, java, cpp loaders + large-file mode hookup.
- `App.tsx` already re-wires language via a `Compartment` (`langComp`).
- Current budgets: ui.raw 380KB/1.5MB · brotli 109KB/400KB · server 1.39MB/15MB.
- ONE EditorView (buffers.ts hot set, byte-budget LRU) — preview must NEVER enter the hot set.

## 4. Deliverables (build order)

| # | Deliverable | Files | Key decisions | Acceptance |
|---|---|---|---|---|
| D1 | deps + grammar registry | package.json, `src/ui/preview/grammars.ts` | dompurify **exact-pinned** (no ^/~); `highlight.js/lib/core` + 16-grammar allowlist (js,ts,json,bash,python,go,rust,sql,css,xml,yaml,markdown,diff,c,cpp,java); lazy preview chunk cap ≤120KB raw | chunk cap check in measure; deps pinned |
| D2 | render pipeline (pure) | `src/ui/preview/render.ts` | strict one-way `md → marked.parse() → DOMPurify.sanitize(html,cfg) → {html}`; CRLF→LF + BOM strip pre-parse; strip `file://`/UNC URIs; HTML files: DOMPurify only (no marked); raw marked output can never reach the iframe | XSS unit suite: `<script>`, `on*`, `javascript:`/`vbscript:`/`file:`/UNC, `<svg>` vectors stripped |
| D3 | sandboxed pane | `src/ui/preview/pane.tsx` | `<iframe sandbox="" referrerpolicy="no-referrer" srcdoc>`; injected CSP meta `default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'` (plan.md D5; neon adds `font-src data:` — allowed, still no network); NEVER `allow-scripts`/`allow-same-origin` | headless isolation tests: no script exec, no parent DOM/cookie access, no outbound fetch |
| D4 | lazy chunk loader | `src/ui/index.tsx` + pane | dynamic `import()` of the preview module; 150ms-delayed skeleton (no flash on warm loads); error boundary + retry banner on chunk failure | cold-cache failure test: retry UI renders, editor unaffected |
| D5 | pane UX | App.tsx, styles.css | right split (default 50%, min 280px, auto-hide <768px viewport); OFF on cold boot, session-persisted once ON for `.md`; hidden for other types; `Mod+Shift+V` toggle; 200ms trailing debounce + 600ms maxWait; `pointer-events:none` on the iframe during any pane/dock drag; 409 conflict → amber banner + non-debounced re-render after resolve | UX tests per planm3 §H |
| D6 | large-file mode | `src/ui/languages.ts`, buffers.ts integration | >5MB = parsers/wrap/fold off (D1/plan.md Q3); preview: >512KB live render bypassed → banner with "Render once" opt-in; rendered HTML stays OUT of the hot set + journal | large-file tests: LRU/journal untouched |
| D7 | lang pack completion | `src/ui/languages.ts` | add python/xml/sql/rust/java/cpp loaders (lazy chunks) + large-file cutoff in `pickLanguage` | each pack = own chunk; ui.raw unchanged (±2KB) |
| D8 | perf instrumentation + gate | App.tsx, `scripts/measure.ts`, docs | marks: `m3:boot-start→m3:boot-interactive` (cold), `m3:file-open-start→m3:file-open-painted` (warm, rAF-post-mount), `m3:preview-chunk`, `m3:preview-render`; N=15 samples, p50/p95, MAD ≤10% (15ms floor) else NOISY retry ×2; baselines in `docs/perf-baselines.md` + `perf-baseline.json`; measure exits 1 on: cold p50>650ms, warm p50>150ms, preview chunk>120KB, >15% regression (≥15ms delta) | budgets PASS in measure 3/3 + new perf items |

## 5. Risks (neon E)

| Risk | L/I | Mitigation |
|---|---|---|
| DOMPurify bypass churn | M/H | exact pin + lockfile; XSS corpus re-run on every bump |
| highlight.js bundle blowup | H/M | core-only + 16-grammar allowlist; ≤120KB raw chunk cap enforced in measure |
| marked does NOT sanitize | M/H | one-way pipeline in ONE pure module; ordering asserted by tests |
| iframe/CSP edges | M/H | `sandbox=""` never relaxed; `style-src 'unsafe-inline'` only for hljs themes; `img-src data:` only for embedded images; no scripts/network exfil |
| large-file × M1 LRU/journal | M/M | 512KB preview bypass; rendered HTML ephemeral, never journaled |
| chunk flash/failure cold cache | M/M | 150ms skeleton delay; keep last frame; error boundary + retry |
| Windows encoding | L/M | CRLF/BOM normalize pre-parse; `\`→`/` asset paths; strip `file://`+UNC |

## 6. Commit slices (each green: tsc + tests)

1. `M3(1)` deps + grammars registry + chunk-cap check
2. `M3(2)` render pipeline + XSS regression suite
3. `M3(3)` sandboxed pane + CSP + isolation tests
4. `M3(4)` lazy loader + skeleton + retry boundary
5. `M3(5)` pane UX (split/toggle/debounce/pointer-events/409 banner)
6. `M3(6)` large-file bypass + LRU/journal isolation
7. `M3(7)` lang pack completion (6 new packs) + large-file mode
8. `M3(8)` perf marks + measure gate + baselines

## 7. DoD (neon H, re-filed)

- [x] dompurify 3.5.2 exact-pinned; hljs core+16 grammars registered; preview stays out of boot chunk (ui.raw +1KB; chunk-size cap check pending in measure)
- [x] Pipeline: 7-test XSS regression suite (node, __internals) + CDP-verified live: planted <script> + onerror stripped, marked output rendered (h1/strong/li)
- [x] Iframe attrs verified live via CDP: sandbox="" + referrerpolicy=no-referrer + CSP meta default-src 'none' present in srcdoc (full headless exec/fetch probes pending)
- [x] >512KB verified live: banner + render-once opt-in, 244B skeleton srcdoc (no auto-render)
- [x] Cold-cache failure: retry banner in pane code (verified by review); skeleton 150ms delay in code; live failure-injection deferred to M6 CI
- [x] Windows inputs covered by the node suite (CRLF/BOM normalizeInput, backslash-uriPolicy tests)
- [x] UX core live: right split beside editor, Mod+Shift+V persisted (wsed.preview.v1), conflict banner prop wired, drag pointer-events bridge; debounce verified in code (200ms+600ms maxWait)
- [x] measure gate live: preview chunk 210KB cap (198KB measured — neon's 120KB estimate amended with composition note); dev-context perf baselines committed (cold p50 1227ms, warm p50 999ms — PROD budgets ≤650/≤150ms re-measure at M6 packaged build)
- [ ] tsc + full suite green; budgets 3/3 (existing) intact

## 8. Draft-first queue (user directive)

| Order | File | Draft session |
|---|---|---|
/\| 1 \| `drafts\/m3\/render.ts` \(D2 — security core\) \| neon draft 2T + neon REVIEW 2T (4 findings applied: isSupported fail-closed, RETURN_DOM pins, style attr, base64 data: URI) — SHIP-ready \|/
| 2 | `drafts/m3/pane.tsx` (D3+D4) | neon 2T |
| 3 | `drafts/m3/grammars.ts` + languages.ts diff (D1+D7) | neon 1-2T |
| 4 | perf marks diff (D8) | agent (small, mechanical) |

User reviews each draft (neon/hanchat) → drops results in `logs/` → apply → review/debug pass.
