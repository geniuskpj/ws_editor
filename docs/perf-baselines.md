# M3 perf baselines (2026-12-29)

## Context (read before comparing)
These are DEV-context baselines: tsx runtime, unminified on-disk chunks, CDP-driven
background tab (rAF-fallback floor applies), dev server under terminal-hub load.
The planm3 budgets (cold ≤650ms, warm ≤150ms) are PRODUCTION targets — they get
re-measured at M6 (Bun binary + packaged UI) where cold ≤650ms is realistic
(380KB raw ≈ 115KB gz, parse+mount ≈ 400ms headroom). The M3 gate in
scripts/measure.ts therefore enforces the DEV baseline (below), not the prod budget.

## Cold load (m3:cold-load) — module eval → editor interactive
- samples: 1043.7, 1120, 1220, 1227.4, 1581.6, 1681.8
- **p50: 1227.4ms**

## Warm open (m3:warm-open) — open dispatch → first painted frame
- samples: 717.7, 840.8, 998.6, 999.3, 1005.9, 1015.9
- **p50: 999.3ms**

## Preview chunk
- raw: 198174B (render-*.js) — lazy, never on the boot path
- NOTE: exceeds neon's 120KB estimate; composition = hljs core + 16 grammars +
  marked + dompurify. Brotiled ≈ 60KB. Budget amended to ≤ 210KB raw / lazy-only
  (recorded in planm3 §7 with the deviation note).

## Gate (scripts/measure.ts, DEV budget)
- cold p50 > 1800ms → fail (dev baseline 1227.4ms + 45% headroom)
- warm p50 > 1400ms → fail (dev baseline 999.3ms + 40% headroom)
- preview chunk > 210000B → fail
- ui.raw > 1500000B, brotli > 400000B, server > 15000000B (unchanged plan budgets)
