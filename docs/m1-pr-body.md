# M1: buffer journal + sessions/tabs (single EditorView) + file tree + multiplexed fs-events

## Goal
One PR turning the M0 scaffold into a usable editor: open/edit/save with conflict handling,
a tmux-style session shell (1 real session, N-ready), per-session file tabs driven by ONE
EditorView, a lazy file tree refreshed by multiplexed fs-events, and the disk-backed buffer
journal for crash recovery — local-fs only. (planm1.md §1)

## Highlights
- **Buffer journal (plan §9)**: disk-backed under data/journal/, atomic writes (tmp wx +
  fsync + rename + dir fsync), server-monotonic rev, DELETE tombstones, size-scaled debounce
  (1s/2s/5s/10s, 15s ceiling), 256KB replay ring on the client, crash recovery panel
  (Restore/Discard, drift detection via /api/ws/stat). Survives hard server kills (smoke-tested).
- **ONE EditorView** (plan §9 Q3): hot set with a byte-budget LRU (effectiveBytes = raw×8),
  dirty buffers journaled before eviction, active pinned; tab switch via state.replace-style
  updates preserving cursor/scroll/history.
- **Conflict UX**: 409 → Reload / Overwrite / Cancel; Overwrite re-stats the disk mtime and
  sends it as base (review-hardened: never clobbers unseen edits).
- **File tree**: lazy per-dir loading, stale-response seq guards, error surfacing, right-click
  context menu (Open/Rename/Delete), drag-resizable + collapsible pane.
- **Multiplexed /api/ws/events**: per-wid monotonic seq, resync watermark, dead-peer
  heartbeat (30s ping/pong), backpressure with byte-accurate overlap trim.
- **Security hardening** (4 model review rounds): origin allowlist sans Host (DNS-rebinding),
  timing-safe sha256 token compare, path containment + realpath symlinks, no absolute-path
  leaks in errors, fs errno → status mapping, static-serving symlink containment, meta bounds,
  null-frame crash guards, pending-socket caps, ack clamping.

## Review program
51/51 tests green; budgets PASS (ui.raw 380KB/1.5MB, brotli 109KB/400KB, server 1.39MB/15MB).
Review rounds: journal.ts ×4 (deepseek/glm/neon/astra — 26 findings), ds on 6 files (34),
App.tsx (ds P1 + helium P2 — 14), helium verify (6), neon sessions (journalClient 5,
server 7, events+routes 6, small-files 10, App 15) — all applied. Transcripts in
ws/hanchat_ui_test/logs/.

## DoD
See planm1.md §7 — 12/13 checked; kill-recovery smoke PASS (b7ef4dd: unsaved journal edit
survives a hard server kill + restart, exact text + rev recovered).

## Measurements
- Warm open: editor-host → CM6 ready < 16ms target (perf marks wired, debug mode)
- ui.raw 380KB (budget 1.5MB) · brotli 109KB (400KB) · server.js 1.39MB (15MB)
- Journal debounce: 1s ≤256KB → 10s ≥5MB, 15s ceiling — never 30MB/1–2s POSTs

## Commits
M1(1)-(24) on m1-journal-sessions — see git log; per-commit green (tsc + tests).
