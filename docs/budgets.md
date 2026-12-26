# Size & performance budgets (CI-gated at M6; measured locally from M0)

| Budget | Cap | Measured by |
|---|---|---|
| UI initial load (raw) | 1,500,000 B | `npm run measure` (static import graph + top-level CSS + index.html) |
| UI initial load (Brotli q11) | 400,000 B | `npm run measure` |
| Server bundle (uncompressed, incl. embedded-asset expansion) | 15,000,000 B | `npm run measure` |
| Packaged payload (bundled node_modules incl. exe) | 100,000,000 B | `npm run measure` after `npm run bun` |
| Interactive (editor) | ≤150 ms **warm** | M3 perf pass |

Conventions: decimal bytes (10^6 = MB); Brotli quality 11; lazy CodeMirror
language chunks are excluded from the initial-load budget but reported under
`lazyExcluded`; missing artifacts count as measurement failures; `npm run
measure` exits nonzero on any breach.
