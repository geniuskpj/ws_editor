# M3 perf instrumentation (D8) — mark/measure pairs + gate

| Metric | mark start | mark end | Budget (p50, N=15) |
|---|---|---|---|
| m3:cold-load | top of src/ui/index.tsx module scope | first rAF after CM6 mounts (App ready effect) | ≤650ms |
| m3:warm-open | App open-file dispatch (tab click / tree open) | rAF post-EditorView update | ≤150ms |
| m3:preview-chunk | before dynamic import("../preview/render") | import resolves | ≤120KB raw chunk + load <300ms local |
| m3:preview-render | renderPreview() call | srcdoc committed to iframe | ≤50ms (256KB md) |

Procedure: cold = fresh context, cache disabled, first load; warm = 1 discarded warmup then 15 samples; p50/p95 recorded; MAD ≤10% (15ms floor) else NOISY retry ×2.
Baselines: docs/perf-baselines.md + docs/perf-baseline.json (date, git SHA, host, chunk bytes, p50/p95).
Gate (scripts/measure.ts): exit 1 if cold p50 >650ms, warm p50 >150ms, preview chunk >120KB raw, or >15% regression (≥15ms delta) vs perf-baseline.json. Existing budgets (ui.raw/brotli/server) unchanged.
Marks live behind `performance.mark?.()` guards (Safari/WebView2 safe).
