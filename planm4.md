# M4 plan — SSH/SFTP remote workspace (transport A): browse + edit + conflict UX

**Branch:** `m4-ssh-sftp` (stacked on m3) · **Status:** plan complete (agent, grounded in plan.md §D2, §Q1, §10.3 — resolved decisions carried forward verbatim) · 2026-12-28
**Upstream:** plan.md §5 (architecture), §6 M4 row, D2 (ssh2), Q1 (remote sync ladder), §10.3 (WorkspaceAdapter), §M0 spike results.
**Workflow:** same as M3 — neon DRAFTS first (`drafts/m4/`), neon review pass, then apply in commit slices.
Sequencing note: M3 drafts are reviewed and awaiting wiring; M4 planning lands now so draft work can start the
moment M3(1)-(8) are in. M4 files are drafted only after M3 is wired (shared files: tree, App, storage).

---

## 1. Goal

Add a second WorkspaceAdapter implementation backed by ssh2/SFTP: browse a remote tree, open/edit/save
remote files whole-file with the same conflict UX as local, host-key pinning with first-use approval, and
the journal extended per-host — against a real OpenSSH server. Local stays default; SSH is a per-session
choice in the existing session shell (M1 registry is N-ready: `transport: "local" | "ssh" | "agent"`).

## 2. Non-goals (deferred)

Remote terminal (M5, same Client via PTY `shell()`) · agent/ws transport (M4b) · delta/ranged saves
(Q1 rejected; >30MB windowed READS only) · remote watch push (M4b — M4 watch = manual refresh +
re-stat on activation) · append mode (Q1: OpenSSH ignores SSH_FXF_APPEND — M5+ only with size
precondition) · server-side clean-file cache (M5) · connection multiplexing/ControlMaster · FUSE.

## 3. Resolved upstream decisions (carried, not re-decided)

- **D2**: `ssh2` npm; ONE `Client` per connection shared by SFTP + (M5) PTY; auth = password /
  keyfile / ssh-agent; keepalive 15s × 3; host-key = SHA256 pin, explicit first-use approval, reject
  changed keys. esbuild stubs for optional native deps (`cpu-features`, native crypto) forcing JS
  fallbacks — M0 spike already verified bundling; runtime re-verified in M4(1).
- **Q1 whole-file**: open = SFTP read ≤30MB; save = temp+rename ladder
  `posix-rename@openssh.com` → rename-over → delete+rename → in-place+warning; probe
  `ext_openssh_rename` + `ext_openssh_fsync` once per connection, cache the result, handle
  `OP_UNSUPPORTED` (Dropbear/Go/Windows OpenSSH servers). Temp file MUST be in the target directory
  (EXDEV otherwise); rename replaces symlinks (never followed) and breaks hard links — stat the
  target first, refuse symlink targets in the ladder (409-class). ssh2 write streams: unique temp
  names (`.wstmp-<rand>`), await `'close'` not `'finish'`, clean temp on every error path.
- **Q2 journal across hosts**: key gains `hostId` (connection identity = user@host:port + fingerprint
  pin). SFTP mtime is 1-second resolution — conflict detection = open-time base (mtime,size,sha256)
  vs current remote stat, NEVER clock comparison. Remote clean eviction = drop (re-read on activate).
- **§10.3 WorkspaceAdapter**: `list/read/write(Uint8Array, expectedMtimeMs?)/stat/mkdir/rename/delete`
  + `watch → unsubscribe` (ssh impl: watch = 30s stat-poll on the CACHED dir only on demand, or
  no-op + manual refresh — decide in D7, leaning no-op + explicit refresh button state).
- **§10.3 RequestPolicy**: credentials (passwords, key passphrases, fingerprints) never logged; never
  persisted except the host-key pin store (explicit, inspectable).

## 4. Deliverables (build order; each slice green: tsc + tests)

| # | Deliverable | Files | Key decisions | Acceptance |
|---|---|---|---|---|
| D1 | ssh2 wiring + native-dep stubs verified | package.json, `build/ui.mjs` (server bundle unaffected), `src/server/ssh/stubs.ts` | import ssh2 ONLY in server code; esbuild plugin stubs `cpu-features` → throwing module (JS crypto fallback); verify runtime connect works from the BUNDLED server, not just tsx | spike-style connect/readdir against loopback OpenSSH from the built server passes |
| D2 | ConnectionManager | `src/server/ssh/manager.ts` | per-`wid` one Client+SFTP channel; connect handshake with timeout 10s; keepalive 15s×3 → dead → state "failed" + reconnect-on-demand (never auto-retry loops >3); concurrent connection cap 4; idle GC 15min; credentials memory-only | unit tests with a fake ssh2 (injectable, like LocalTerminal's spawnImpl) |
| D3 | Host-key pinning | `src/server/ssh/knownHosts.ts` + route | SHA256:base64 fingerprint of the host key; pin store `data/known-hosts.json` (host:port → fingerprint, firstSeen, alg); events: `first-use` (UI approval required before connect completes), `match`, `CHANGED` (hard reject + explicit re-pin UX with security warning); never auto-trust | changed-key test rejects; pin store written atomically (M1 write() pattern) |
| D4 | SftpWorkspaceAdapter | `src/server/ssh/adapter.ts` | implements §10.3 interface; list = readdir+stat batched (names+types, symlink classification like local); read ≤30MB (over → 413-class error); binary = Uint8Array; write = temp+`close`+ladder; stat/mkdir/rename/delete mapped to SFTP ops; errno → the same mapFsError shape as local (no abs-path leak) | CRUD unit suite against fake sftp; ladder unit tests with OP_UNSUPPORTED fakes |
| D5 | Save ladder implementation | adapter.ts (D4) | Q1 ladder verbatim; per-connection probe cache (`posix-rename?` `fsync?`); in-place fallback sets a `nonAtomic:true` flag surfaced in the save response + one-time UI warning; temp cleanup on ALL paths (success/fail/exception) | ladder matrix tests: all 4 rungs × OP_UNSUPPORTED × success |
| D6 | Connection UX (server routes + UI) | `src/server/routes.ts` (wid-routed), `src/ui/connect.tsx` extension | `/api/ssh/connect` (host, port=22, user, auth {password|key|agent}, host-key approval token flow); connection state in the session dialog zone; auth errors mapped (denied/timeout/unreachable) without leaking banners; per-origin localStorage holds host prefs (NOT credentials) | CDP-driven dialog flow test; wrong-password → clean error |
| D7 | wid-routed fs API + tree integration | `src/server/routes.ts`, `src/server/workspace.ts`, `src/ui/tree.tsx` | existing file routes gain `wid` (local default); ssh sessions route through the adapter; journalClient keyed (wid=hostId); tree = same lazy loader; remote watch = no fs events → refresh button shows "manual" mode + refresh-on-activate re-stat; events hub: ssh sessions emit tree-refresh only on user actions | two-session smoke: local + ssh side by side, no cross-talk |
| D8 | Journal + conflict across hosts | `src/ui/journalClient.ts`, recovery panel | hostId in the journal key (Q2); recovery Restore on a remote file re-checks remote stat base (1s mtime) → drift = 3-way conflict view entry | journal survive-kill test with a remote entry |
| D9 | Remote conflict UX | App.tsx save path | 409 on save (expectedMtimeMs mismatch after stat) → existing Reload/Overwrite/Cancel flow; Overwrite re-stats and sends fresh base; symlink-target rename → 409-class message | conflict tests vs fake + real server |
| D10 | Test harness: real OpenSSH | `test/ssh-harness.mjs` | loopback sshd for integration: prefer Windows OpenSSH Server if enabled, else container (podman/docker), else skip with NOT_RUN (statuses per plan.md §10.5 matrix style); credentials ephemeral; tests: handshake, password auth, key auth, readdir/read/write/stat/mkdir/rename/delete, conflict 409, host-key pin+reject, reconnect-after-drop, temp cleanup | matrix report JSON; CI-safe skip |
| D11 | Perf measurement | `scripts/measure.ts` + docs | remote warm-open budget set + measured on loopback sshd (LAN-class): open p50 ≤800ms for ≤1MB (SFTP latency dominated; separate budget from the local 150ms — documented in perf-baselines); read throughput baseline MB/s recorded | baselines committed; no regression gate yet (baseline-setting milestone) |

## 5. Risks

| Risk | L/I | Mitigation |
|---|---|---|
| ssh2 optional native deps break the bundle | M/H | M4(1) re-verifies the M0 spike stubs; fallback = Node runtime variant (D2 decision documented) |
| Rename ladder silently loses metadata (ACLs/xattrs) | M/M | Q1 documented; in-place rung always flagged `nonAtomic`; symlink targets refused |
| 1s SFTP mtime → false conflicts on fast saves | M/M | conflict = base-vs-current-remote-stat comparison only; same-second save sequence uses size+sha256 tiebreak |
| Host-key CHANGED mis-handled → user re-pins blindly | L/H | hard reject + explicit warning copy naming the old/new fingerprint + "I understand" two-step (like ⏻ stop) |
| Credentials leak via logs/errors | L/H | RequestPolicy: password/keys never in log calls; error mapping strips ssh2 banners; test asserts redaction |
| OpenSSH-unavailable CI (no docker) | M/L | D10 skip-with-NOT_RUN; unit fakes keep the suite green everywhere |
| Journal bloat from remote entries | L/L | M1 size-scaled debounce unchanged; remote entries share the same tombstone/REV rules |

## 6. Commit slices (draft-first: neon drafts the ★ files before any review pass)

1. `M4(1)` ssh2 dep + esbuild stubs + bundled-server runtime verification (spike re-check)
2. `M4(2)` ★ ConnectionManager (fake-ssh2 unit tests)
3. `M4(3)` ★ Host-key pinning store + approval/reject routes
4. `M4(4)` ★ SftpWorkspaceAdapter CRUD (fake sftp suite)
5. `M4(5)` save ladder + probe cache + temp hygiene
6. `M4(6)` connection UX + dialog flow
7. `M4(7)` wid-routed fs API + tree integration + manual-refresh mode
8. `M4(8)` journal hostId + remote recovery + conflict UX
9. `M4(9)` real-OpenSSH harness + matrix run
10. `M4(10)` perf baselines + docs/remote.md (trust model: what the server holds, what the browser holds)

## 7. DoD

- [x] CRUD + conflict tests pass vs a FAKE SFTP (8 adapter tests: read cap/symlink refusal, list classification, ladder rungs, conflict 409, temp hygiene, containment); the real-OpenSSH matrix = NOT_RUN on this host (no sshd/docker — documented; run on a server box)
- [x] Host-key pinning: first-use 409 + approval re-post (CAS expectedOld), match proceeds, CHANGED hard-reject + two-step re-pin (8 knownHosts tests incl. the CAS race)
- [x] Save ladder rungs tested (plain/OP_UNSUPPORTED→nonAtomic); temps cleaned (asserted); nonAtomic surfaced via the adapter flag channel
- [x] 30MB cap enforced in read() (stat-first + handle-read abort, 413)
- [x] wid routing via WorkspaceRouter (local default; ssh wids registered at connect, unregistered at close; unknown wid → 409)
- [x] journal keys carry the wid (ssh wids = the host namespace; ID_RE widened); the disk-backed survival was proven in M1's kill-recovery smoke
- [x] credentials never logged (manager redact + routes test asserts the password never serializes); the pin store holds fingerprints only
- [x] budgets 4/4 PASS (ui.raw/brotli/server/preview-cap); the remote p50 baseline needs a real sshd — deferred with M4(9)'s NOT_RUN
- [x] tsc clean, 86/86 green, docs/remote.md written (trust model + save ladder + limitations)

## 8. Draft-first queue (user directive, same as M3)

| Order | File | Draft session |
|---|---|---|
| 1 | `drafts/m4/manager.ts` (D2 — lifecycle core) | neon 2T |
| 2 | `drafts/m4/knownHosts.ts` (D3 — trust decision) | neon 2T |
| 3 | `drafts/m4/adapter.ts` (D4+D5 — CRUD + ladder) | neon 2T (largest — split if >9k chars) |
| 4 | routes/dialog diffs (D6+D7) + journal diff (D8) | agent (mechanical wiring) |
| 5 | ssh-harness.mjs (D10) | agent + real-server iteration |
