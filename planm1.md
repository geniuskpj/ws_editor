# M1 plan — local workspace: buffer journal, sessions, tabs, tree

**Branch:** `m1-journal-sessions` (PR target: `main`) · **Status:** code-complete (12+ commits, 34/34 tests, budgets PASS) · 2026-12-27
**Review rounds applied:** ds → glm → neon → astra on journal.ts (26), ds on journalClient/tree/watch/config/server/events (34), ds P1 + helium P2 on App.tsx (14), helium verify (6), neon 3-turn session (5). Two intentional divergences from §7 below are annotated inline.
**Upstream:** plan.md §9 (journal/sync), §12 (UI shell), §6 (M1 row). This file is the PR-scoped
execution plan; plan.md stays the architecture record.

---

## 1. Goal

One PR that turns the M0 scaffold into a usable editor: open/edit/save with conflict handling,
a tmux-style session shell (1 real session, N-ready), per-session file tabs driven by ONE
EditorView, a lazy file tree refreshed by multiplexed fs-events, and the disk-backed buffer
journal for crash recovery — everything local-fs only.

**PR title:** `M1: buffer journal + sessions/tabs (single EditorView) + file tree + multiplexed fs-events`

## 2. Non-goals (deferred, from plan.md §12)

Split panes · previews (M3) · terminal (M2) · remote transports (M4/M4b) · search (M7) ·
multi-root local sessions (server has one `WSEDIT_WORKSPACE`; session registry is N-ready) ·
3-way merge view (M1 = reload/overwrite conflict UX) · worker pool (async streaming only) ·
embedded DB (plain files per §12).

## 3. Data model

```ts
// src/ui/sessions.ts — registry (localStorage "wsed.sessions.v1")
interface Session { wid: string; label: string; transport: "local" | "ssh" | "agent"; root: string; }
// M1: one local session { wid: "local", label: <workspace basename>, transport: "local", root: <server-reported> }

// src/ui/buffers.ts — buffer identity = (wid, normalizedPath); hot set = byte budget
interface BufferMeta {
  wid: string; path: string;
  mtimeBase: number | null;     // from last open/save (conflict base)
  sizeBase: number | null;
  dirty: boolean;
  rev: number;                  // increments on every local edit batch (stale-load guard)
  cursor?: number; scroll?: number; selection?: unknown;
}
// hot LRU: effectiveBytes = rawBytes * 8 (Lezer+history inflation, plan §9 Q3)
// budget: 64MiB effective (M1 default; localStorage override; 128MiB desktop target VERIFY)

// server journal entry — data/journal/<windowId>/<sha256(wid|"\u0000"|path)>.json
interface JournalEntry {
  key: { wid: string; windowId: string; path: string };
  path: string;
  base: { mtimeMs: number; size: number; sha256: string | null };
  text: string;
  cursor: number; scroll: number;
  rev: number;                  // server-assigned monotonic; late older-rev writes are ignored
  saved: false;
  updatedAt: string;
}
```

## 4. Server additions (this PR)

| Item | Detail |
|---|---|
| `src/journal/journal.ts` | store: `put(entry)` (temp "wx" + fsync best-effort + rename; rev monotonic per key, older-rev POST → no-op 200), `list(windowId)`, `remove(key, rev)`, `sweep()` (orphan `.tmp-*` cleanup at boot; LRU total cap 200MB → prune oldest `updatedAt`) |
| REST | `PUT /api/journal/entry` — **raw text body** + headers `x-wsed-key` (JSON), `x-wsed-rev` (no JSON parse of 30MB, plan §12 Q3); `GET /api/journal/entries?wid=&windowId=`; `DELETE /api/journal/entry?wid=&windowId=&path=&rev=` |
| streaming hash | base `sha256` computed via async stream (`crypto.createHash` on read stream) when (mtime,size) drifted from the entry base — async-native thread pool, no worker (plan §12 Q4) |
| WS rename | `/api/ws/fs-events` → **`/api/ws/events`**, multiplexed frames per §12: `{wid, type:"fs", seq, payload}`; server keeps per-wid seq counter; `subscribe`/`unsubscribe` per wid; seq gap on client → `{type:"resync", wid}` → client re-lists; queue bounded (drop oldest, never block) |
| routes | journal routes BEHIND requestGate like the rest; journal dir default `data/journal` (`WSEDIT_JOURNAL_DIR`) |

## 5. Client additions (this PR)

| Module | Responsibility |
|---|---|
| `src/ui/store.ts` | ~60-line observable store (no dep): `sessions`, `activeWid`, `tabs[]`, `activePath`, `journalState`; `subscribe(fn)` |
| `src/ui/buffers.ts` | ONE global `EditorView` (moves out of App.tsx); `open(wid,path)` / `close` / `activate` via `view.setState()`; hot-LRU eviction (clean → drop; dirty → `journal.put` ACK → drop; active buffer never evicted — warn/block, plan §9 Q2); stale-load guard `(wid,path,rev)` |
| `src/ui/journal.ts` | client journal API: debounced put **scaled by size** (1s ≤256KB → 2s ≤1MB → 5s ≤5MB → 10s else, idle-only), `flushOnUnload` (fetch keepalive ≤64KB, else skip), `remove` on save success, recovery list fetch |
| `src/ui/tabs.tsx` | tab strip: open/close/switch, dirty dot, middle-click close, virtualize >50 (render window) |
| `src/ui/tree.tsx` | lazy per-dir tree via `GET /api/ws/files`; refresh button; invalidated by ws events (coalesced, per-dir); click → `buffers.open`; context: rename (PATCH), delete (DELETE, empty-dir rule surfaced) |
| `src/ui/sessions.tsx` | left switcher: session list + active highlight; "add session" visible but disabled with tooltip (M4/M4b) — proves the N-session shape |
| `src/ui/App.tsx` | re-layout: sidebar (sessions+tree) / main (tabs + editor + status bar); conflict UX on 409: **Reload / Overwrite (drop base) / Cancel** in status bar; recovery panel on boot (Restore/Discard per entry; drift = journal base vs current stat (mtime,size,sha256) → "file changed on disk" badge) |
| `src/ui/recovery.tsx` | recovery list component (journal entries + drift badges) |

Perf marks (plan §12): `performance.mark/measure` around user-action → first usable frame
(open/switch/save); logged via `log.debug` + shown in status bar when `WSEDIT_DEBUG=1`.

## 6. Commit strategy (each commit green: tsc + tests)

1. `journal: server store + REST + streaming hash` (+ `test/journal.test.ts`: put/list/remove, rev monotonicity — late older-rev ignored, temp cleanup on failure, sweep)
2. `ws: multiplexed /api/ws/events with per-wid seq` (+ `test/events.test.ts`: subscribe → touch → framed change with seq; gap → resync; protocol.ts update)
3. `ui: store + sessions shell (1 session, N-ready)`
4. `ui: buffer manager — single EditorView, tabs, hot-LRU byte budget` (+ pure-logic unit tests: eviction choice, debounce scale, stale guard)
5. `ui: file tree + conflict/recovery UX wiring`
6. `m1 polish: perf marks, docs, DoD sweep`

PR description = §1 + DoD checklist below + before/after warm-open measurements.

## 7. Definition of Done (M1) — checked off 2026-12-27

- [x] Tree: lazy load, click-open; 403 containment surfaced as status (no stack leak) · [ ] **rename/delete UI actions MISSING** (server PATCH/DELETE routes exist; tree.tsx wires open/refresh only) — do before PR
- [x] Tabs: switch preserves cursor/scroll per buffer; dirty markers; close prompts on dirty
- [x] ONE EditorView total; no per-tab mounts; stale loads discarded (unit-tested)
- [x] Sessions: ≥1 session renders; add-session disabled (M4+); layout survives reload (localStorage v1 key)
- [x] Save: 200 → mtimeBase updated + journal entry removed; 409 → Reload/Overwrite/Cancel · **DIVERGED (better):** Overwrite re-stats the disk mtime and sends it as base (reviews: blind no-base overwrite could clobber newer edits) — plan line "Overwrite sends no base" superseded
- [x] Journal: crash-recovery panel on boot; Restore → dirty buffer; Discard → delete (401-aware); rev monotonicity + tombstone unit-tested
- [x] Debounce scaled by size (unit-tested decision fn); unload best-effort flush (keepalive ≤64KB + re-armed timers); no 30MB/1–2s POSTs
- [x] Hot-LRU: clean-drop / dirty-journal-then-drop / active-never-evicted (unit-tested)
- [x] fs-events: multiplexed per-wid seq; gap → resync → tree reload (unit-tested)
- [x] typecheck + `npm test` 34/34 (≥20 ✓) + `npm run measure` budgets PASS
- [ ] **Manual: kill browser mid-edit → restart → recovery restores text — NOT YET RUN** (dev-server smoke; do before PR)
- [ ] Squash-merge ready: PR body = goal + DoD + measurements

## 8. Tests plan

| File | Covers |
|---|---|
| `test/journal.test.ts` | store put/list/remove; rev monotonicity; older-rev no-op; atomic temp cleanup; sweep orphans; 200MB LRU prune (fake clock) |
| `test/events.test.ts` | WS subscribe → fs change frame (seq+1); second wid independent seq; unsubscribe stops frames; bounded queue drop |
| `test/buffer-logic.test.ts` | pure fns: `debounceFor(bytes)`, `evictCandidate(hotSet, budgetBytes, activeKey)`, `isStaleLoad(meta, wid, path, rev)` |
| `test/scaffold.test.ts` | extend: journal routes 401 without token; `PUT /api/journal/entry` raw-body round-trip |

## 9. Risks (M1-specific)

| Risk | Mitigation |
|---|---|
| Journal fsync on every debounce janks loop | fsync best-effort + size-scaled debounce; measure event-loop delay in perf marks |
| `setState()` flicker on tab switch | reuse state object; only reconfigure compartment for language; measure switch time (target <16ms warm) |
| localStorage quota (many tabs, many sessions) | store only ids/metadata; journal holds content; guard setItem try/catch (already) |
| WS reconnect storm on server restart | backoff + resync-on-gap (existing client retry pattern from pi-web-ui dock, ≤6 tries) |
| Eviction while typing | active buffer pinned; dirty evictions only after journal ACK (plan §9 Q2) |
| Two windows, same file | M1: per-window journal namespace + recovery lists per window; cross-window coordination = BroadcastChannel, deferred to M7 (documented) |

## 11. Neon plan-review outcomes (2026-12-27, applied to commit 1)

Neon reviewed the plan + produced the two core modules (session_c9c177a6, 4784 out tok, complete). Findings → dispositions:

| Finding | Disposition |
|---|---|
| [BLOCKER] rev ownership race (client-proposed rev + read-then-rename TOCTOU) | store-side per-key mutex (`withKeyLock`) + monotonic rev check inside the lock; route assigns `rev = peekRev(key)+1` and retries once on `accepted:false` |
| [BLOCKER] path traversal via client `windowId` | `sanitizeWindowId`: strict `^[a-zA-Z0-9_-]{1,128}$` else `w_<sha256[:32]>` (tested J-07) |
| [BLOCKER] raw-text PUT with metadata in headers violates Latin-1/16KB limits | route (commit 2) will carry metadata as ONE base64url-encoded JSON header `x-wsed-meta` ({path,mtimeMs,size,sha256,cursor,scroll}) + `wid/windowId/rev` as query params; body = raw UTF-8 text |
| [MISSED RISK] DELETE resets on-disk rev → stale in-flight PUT resurrects text | in-memory per-key tombstones (`tombstones` map) consulted by `put`/`peekRev`; process-local by design (in-flight PUTs die with the process) — tested J-03 |
| [RISK] rename EPERM/EBUSY (AV scanners) | bounded retry — TODO in route integration (commit 2), noted |
| [RISK] 200MB prune can delete an active window's journal | prune pass 1 skips entries touched <10min; pass 2 (still over cap) prunes regardless — tested J-06 |
| [RISK] idle-only debounce starves crash recovery while typing | `DEBOUNCE_MAX_WAIT_MS = 15s` ceiling — journal client computes `min(debounceFor(bytes), sinceFirstDirty)` |
| [RISK] dirty&&!journaled unevictable under backend outage → OOM | accepted for M1 (single user); backpressure = warn + block eviction, revisit M2 |
| [RISK] `list(windowId)` mixes wids | route (commit 2) filters `entry.key.wid === wid` after store.list |
| [RISK] WS resync needs a snapshot watermark | commit 2 will stamp `{type:"resync", wid, seq}` with the CURRENT seq; client drops buffered frames with seq < watermark |
| [NIT] `entry.path` duplicates `key.path` | put() derives path from key (no divergence) |
| [NIT] build order | honored: journal store first (this commit), REST+ws commit 2, UI commit 3-5 |

Backend note: the coding backend (hanchat_code route) is currently DOWN (haiku-4.5 default dead; see codinglog.htm) — this core code came via neon on ask.php instead.

### 11.1 Commit-2 review round (neon R1 routes / R2 events, 2026-12-27, all applied)

| Finding | Disposition |
|---|---|
| [BLOCKER] journal meta.path/DELETE path: no traversal/absolute/null-byte validation | `normalizeRel` extracted from containment (pure, shared) and applied in all three routes |
| [RISK] rev query `Number("")` → 0 and unsafe integers | strict `/^\d+$/` + `Number.isSafeInteger` |
| [RISK] unbounded body buffering before size check | `content-length` pre-check + post-read byte check (full streaming decode deferred, loopback M1) |
| [RISK] delayed stale PUT overwrites newer journal text | ACCEPTED as last-writer-wins FOR THE JOURNAL ONLY (recovery snapshot; the FILE save path has the real mtime conflict) — documented in routes.ts header |
| [RISK] wid/windowId unvalidated | strict `[A-Za-z0-9_-]{1,128}` (they feed only the key hash, hygiene anyway) |
| [BLOCKER] ensureWatch race: concurrent subscribes spawn duplicate watchers + leak unsubs | `watching` flag; releaseIfIdle also runs when the watch promise resolves after the last client left |
| [BLOCKER] `new URL(req.url)` throws on malformed URLs → process crash | try/catch + socket.destroy |
| [BLOCKER] `JSON.parse("null")` → `frame.t` TypeError → crash | parse into unknown + object guard |
| [RISK] unhandled client 'error' events crash the process | `client.on("error", () => client.terminate())` |
| [RISK] backpressure dropped resync/pong | only `fs` frames are droppable; resync/pong always send |
| [RISK] resync sent before watch resolves → gap mutations lost | accepted M1 limitation: clients re-list on resync + manual refresh; documented in events.ts header |
| [RISK] non-constant-time token compare | timingSafeEqual on raw byte buffers (events) |
| [NIT] unsubscribe allocates idle WidState | state created only on subscribe |

### 10.1 Coding-backend findings (2026-12-27, via CDP codinglog.htm + collected UI sources)

- `files[]` with content HANGS /backend/generate pre-dispatch (UI never sends it: project mode is `files: []` + `active_file` + path `references`). Verified by ws/hanchat_ui_test/code_direct.mjs (identity from usageToken claims = correct chatbot c83e93d2; fresh token scrape + page reload on expiry).
- Path references resolve only against files the UI itself synced — copied .ts files returned FILE MISSING (project "temp" was created as python before they existed).
- Frontier upstream keys broken server-side: Anthropic 401 `invalid x-api-key` relayed verbatim; gpt/gemini failing; **glm-5.3 + deepseek-v4.1-flash verified working** (codinglog #196/#199/#204). hanchat_code default/fallback chain update queued for next extension edit (backup rule: .pi/extensions/backup/).

## 10. Explicitly carried to later milestones

3-way merge view (M3+) · BroadcastChannel cross-window (M7) · rg search (M7) · terminal dock (M2,
next PR branch `m2-terminal-dock`) · previews (M3, branch `m3-previews`) · SSH/agent (M4/M4b).
