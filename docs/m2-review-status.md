# M2 review status (2026-12-28, branch m2-terminal-dock)

Review tooling: neon standard-format sessions (hanchat-neon-history-harness, 2-4 turns,
MEMORY-OK verified each session) + astra plan + helium diagnostics. Transcripts in
`ws/hanchat_ui_test/logs/`. Findings triaged: ✅ applied · ⏸ deferred (documented) · 🔁 needs a second pass.

## Per-file review status

| File | Lines | Drafted by | Reviewed by | Findings | Applied | Second pass needed |
|---|---|---|---|---|---|---|
| `src/terminal/probe.ts` | 144 | **neon** (2T spec draft, `neon-probe-draft.md`) | neon draft + 4 self-findings triaged (2 applied, 1 prior-art, 1 pre-handled) | 4 | ✅ M2(1) | no |
| `src/terminal/local.ts` | 351 | agent | **neon** (`neon-loc-std2.md`, 2T) — verdict FIX-THEN-SHIP | 8 High/Med | ✅ M2(5): taskkillImpl fallback bug, stdin EPIPE, exit→close drain, close-promise race, taskkillTree error guard, ring clamp | partial — UTF-8 split caveat + #lastOpts pruning ⏸ |
| `src/terminal/routes.ts` | 285 | agent | **neon ×2** (`neon-rt-debug.md` debug session + `neon-loc/term` cross-checks) — verdict FIX-THEN-SHIP | 10 (5/part) | ✅ M2(3)+(6): null-frame crash guard [CRITICAL], pending counter rework, byte-accurate overlap trim, ack clamp, originExtra on WS, fail() terminate fallback, dbg removal | no |
| `src/terminal/types.ts` | 42→56 | M0 contract | **self-review pass (user challenge 12-28)** — caught real drift | 3 | ✅ contract fix: `replay(): string` was STALE — routes.ts:206 depends on `replayFrom(after)` (byte cursors); interface now declares the real surface + M5 ext note on SessionOptions | no — re-verify at M5 when ssh extends options |
| `src/index.ts` (M2 wiring) | 75 | agent | **neon** (`neon-index-std2.md`, 2T) — verdict FIX-THEN-SHIP | 3 High | ✅ M2(6): main rejection handler, shutdown ordering (dispose before exit), idempotent signals, probe-before-listen race | no |
| `src/ui/terminal/term.tsx` | 291 | **neon** (draft `neon-dock-draft.md` T1) + hand-fixes | **neon** (`neon-term-std2.md`, 2T) — verdict FIX-THEN-SHIP | 5 | ✅ M2(6): cursor synced to server cursor, ack in write callback, backoff reset on ready, atob guard, token via ref | ⏸ deferred: ack-after-write-callback edge on dispose (Low) |
| `src/ui/terminal/dock.tsx` | 422 | **neon** (draft T2) + hand-fixes | **neon** (`neon-dock-std2.md`, 2T) — verdict FIX-THEN-SHIP | 10 | ✅ M2(6): wss protocol, side-effects out of updaters, pointer guards, viewport re-clamp, ARIA tab fix, 401/404 distinction ⏸ partially | ⏸ deferred: parseSessionList empty-id, seqByDir growth (Low) |
| `src/ui/App.tsx` (dock wiring) | — | agent | covered by dock/term sessions + user smoke | — | ✅ | no |
| `build/ui.mjs` (styles+xterm.css copy) | — | agent (user smoke fix) | verified via CDP (served bytes) | — | ✅ | no |
| `docs/terminal.md` | 37 | agent | docs only | — | ✅ | no |

## Draft sessions (neon, standard format)

| Session | Transcript | Turns | Output |
|---|---|---|---|
| probe.ts draft | `neon-probe-draft.md` | 2 | complete module + 4 spec findings (2 applied) |
| dock UI draft | `neon-dock-draft.md` | 2 | term.tsx + dock.tsx + styles (MEMORY-OK) |
| UI polish draft | `neon-ui-draft.md` | 2 | tree render + settings dialog + css (MEMORY-OK) |

## Debug session (neon)

| Session | Transcript | Result |
|---|---|---|
| routes transport debug | `neon-rt-debug.md` | root-cause list for the node:test symptom (null-frame crash was the killer — fixed) |

## Test coverage

| Suite | Tests | Status |
|---|---|---|
| `test/terminal-probe.test.ts` (P-01..03) | 3 | ✅ pass — real bridge proven on this machine |
| `test/terminal-hub.test.ts` (T-01..08) | 8 | ✅ pass — fake-process lifecycle |
| `test/terminal-transport.test.ts` (W-01..06) | 6 | ✅ pass — real HTTP+WS transport |
| full suite | 51 | ✅ 51/51, exit 0 |

## Budgets (with xterm)

ui.raw 380KB / 1.5MB ✅ · ui.brotli 109KB / 400KB ✅ · server.js 1.39MB / 15MB ✅

## Remaining (deferred, prioritized)

1. local.ts: UTF-8 split caveat on ring eviction (replacement chars at chunk boundaries — terminal-tolerated) + `#lastOpts` prune on dispose
2. dock.tsx: `parseSessionList` empty-id guard + seqByDir growth prune (Low)
3. term.tsx: ack-after-write-callback on dispose edge (Low)
4. Frontend TUI smoke (nano through the dock) — user pass
5. Windows-CI: the probe/echo/resize suite as a release gate
