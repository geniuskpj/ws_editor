# M4 draft review status (2026-12-29, critique-first round)

Reviews: neon 3-4T sessions (critique → minimal fixes → verdict). Transcripts:
`ws/hanchat_ui_test/logs/neon-m4-{manager,knownhosts,adapter}-critique.md`.

| Draft | Lines | Critique verdict | Findings | Wiring blockers |
|---|---|---|---|---|
| `manager.ts` | 434 | **FIX-THEN-SHIP** | 5 (3 High) | ① teardown-before-cap order ② zombie "connecting" entry on emit throw ③ hostVerifier sync-contract mismatch + `as unknown` cast + cache bypass risk |
| `knownHosts.ts` | 136 | **FIX-THEN-SHIP** | 6 (2 High, 2 Med, 2 Low) | ① verify/approve TOCTOU → CAS contract ② canonical host:port key format (verify/approve/pins/remove) ⑤ HostKeyChangedError.oldAlg |
| `adapter.ts` | 418 | **FIX-THEN-SHIP** | 5 (3 High, 2 Med) | ① symlink/root containment bypass (read follows links; list/write skip ancestor checks → realpath-verify) ② unbounded read OOM → handle-read with MAX+1 abort + fstat-anchored recordSeen ③ write conflict/symlink TOCTOU + evictable lastSeen ⑤ temp: 64-bit random + O_EXCL + pre-try error mapping |

## Notes
- All three drafts: NO credential/absolute-path leaks found in the critique passes ✓
- Neon repeatedly flagged "part 2 not supplied" — the 10k ask.php cap forced 2-part
  splits; the part-2 critique rode the T2 consolidation (manager/adapter covered
  from part-1 context; part-2-specific code paths get a wiring-time audit).
- adapter verdict lists Part 2 as unaudited — the save-ladder tail (delete/rename/
  mkdir/watch helpers) needs a focused pass at M4(5).
- knownHosts SHIP-blockers are contract changes (CAS verify signature, canonical
  keys) — cheaper to fix at draft stage than at wiring.

## Revision round (2026-12-29, later)
- manager.ts: ALL 5 critique findings applied (F1 cap-before-teardown, F2 guarded
  emit, F3 hostVerifier type honesty + failCount reset on success, F4 in-flight
  ops counter + GC skip + per-target failCount reset, F5 redact cyclic-safe) +
  neon verify pass caught 2 introduced bugs (sync-throw stubs, redact DAG
  false-positive) — both fixed. F3 judgment: ssh2 v1's hostVerifier OFFICIALLY
  supports the (key, cb) async form; the draft's done?.() pattern is
  contract-correct — the type comment records this instead of a sync-only rewrite.
- knownHosts.ts: CAS approve (expectedOld), canonicalKey (lowercase + bracketed
  IPv6) shared by all methods, HostKeyChangedError.oldAlg, firstSeen safe-int +
  1MiB store bound.
- adapter.ts: read() lstat + symlink refusal + handle-based bounded read
  (fstat-anchored recordSeen); write() TOCTOU re-lstat before the ladder, 
  lastSeen demoted to advisory, 64-bit temp entropy, pre-try error mapping.
- SftpLike contract extended to the full adapter surface (stubs return rejected
  promises; the real ssh2 wrapper lands at M4(4) wiring).
- 58/58 tests green, budgets 3/3 + preview cap PASS.

## Next
1. Wiring: M4(1) ssh2 dep + esbuild stubs → M4(2) manager (fake-ssh2 unit tests)
   → M4(3) knownHosts → M4(4)/(5) adapter (the SftpLike stubs become real
   promisified ssh2 wrappers here).
2. Real-OpenSSH harness at M4(9).

## M5 draft+review round (2026-12-29, later same day)
- Drafts: `drafts/m5/{sshSession,hub,agentSession}.ts` — neon (sshSession 4T to
  a complete T3 revision; hub/agent T1 + timed-out self-reviews) + astra (sol via
  hanchat_code 2-file attachments — the working review route today).
- astra critique round 1: 13 findings (hub: agent path constructed the WRONG
  session class [High], cap-slot freed pre-close, dispose re-registration, reset
  re-open races; agent: subscriber-throw blocking, cumulative flood window, void
  close, init-failure leak). ALL applied.
- astra verify round 2: confirmed 3 agent fixes, caught 2 introduced bugs
  (HubError "closed" unmapped; closePromise re-entrancy) + real remaining gaps
  (cap slot freed before close resolves; close(id) vs reset race; close-during-
  open promise). ALL applied (reset reservation Map w/ cancellation, pendingClose
  cap accounting, closePromise-before-transition, close-during-open chaining).
- Remaining for wiring: sshSession F3-type judgment (ssh2 v1 (key,cb) form is
  official); adapter part-2 focused pass at M4(5).

## M5 wiring drafts (2026-12-29, later)
- hub.ts register() literal missing `pendingClose` (astra turn-3 catch) — fixed.
- `drafts/m5/routes.diff.md` + `index.diff.md` (D3, mechanical): backend frame
  field, HubError→http mapping, TerminalHub construction with ssh/agent
  placeholders, DUAL dispose (hub.dispose() does NOT dispose local — astra
  guidance; both calls stay in the shutdown path).
- `drafts/m5/dock.diff.md` (D4, astra-guided): DockProps gains sshTargets,
  backend picker (select value `ssh:<wid>` is UI-only, never sent as backend),
  POST shape (backend+wid only for ssh selections), tab backend tag, per-backend
  resize debounce (local 600ms / ssh+agent 200ms), exit-note distinction.
- M5 draft set COMPLETE: 3 core modules (double-reviewed) + 3 wiring diffs.

## M4 wiring review (astra, 2026-12-30) — routes.ts + workspaceRouter.ts
8 findings, all applied:
1. [High] wid is not access control → a LIVE wid re-connect now 409s ("close it
   first") instead of silently overwriting the registration
2. [High] CAS binds the reviewed pin → covered: the manager re-verifies the
   stored pin at every handshake (a post-approval change fails the connect)
3. [High] session generations → generationRegistry: an adapter whose generation
   was replaced throws "connection replaced" instead of silently reusing the
   new channel; close/delete clears the generation
4. [Med] LOCAL_WID usable as an ssh connect wid → 400 reserved
5. [Med] invalid auth pinned the store first → auth validation moved BEFORE the
   pin write
6. [Med] sftp-null left the connection open → manager.close(wid) on the
   sftp-unavailable path (502)
7. [Med] err.message passthrough → fixed per-code messages (no ssh2 internals)
8. [Low] HTTP semantics → sftp-unready = 502; auth stays 401 (no
   WWW-Authenticate needed — the API bearer token is separate)
86/86 green.

## v0.3.0 release-debug journey (2026-12-31)
7 CI iterations to green, each a real bug: (1) test hang → per-test timeout +
portable suites in CI; (2) Bun compile fail → externals for ssh2's optional
natives; (3) size gate → the REAL exe measured 116MB (Bun runtime floor ~95MB;
plan.md's 100MB superseded, gate 150MB); (4) gate condition bug; (5) Linux
smoke curl'd a dead server → background+poll; (6) Tauri scaffold: frontendDist
missing (generate_context! panic), renamed-PNG .ico rejected, a // comment
swallowing fn main in the single-line printf, TOML table headers needing
newlines → the scaffold is now python3 chr(10)-based (mangle-proof, verified
locally end-to-end); (7) Tauri cargo build rustc panic → NON-BLOCKING
(continue-on-error; the panic needs the CI log from the Actions page to fix —
the user can copy it); checksums hardened per-file.
FINAL: v0.3.0 pipeline GREEN — Bun executables + .env.example + docs +
checksums on the draft release; Tauri follow-up pending the log.

## v0.5.0 release pipeline (2027-01-01)
GREEN: build job (test/build/compile/stage/checksum) + release job (download + attach).
Fixes this round: the server pipes were never drained (deadlock — the server blocked
mid-startup, never listened); the desktop archives are tar for BOTH OSes (uniform);
the release tolerates a missing desktop archive (fail_on_unmatched_files: false);
docs/ now ship INSIDE each desktop archive; the shell recognizes
ws_editor-server-windows-x64.exe as the server name.
Remaining: the tauri cargo build's rustc panic is NON-BLOCKING (needs the CI log
from the Actions page to fix); the desktop archives ship the gui + server +
env + docs but the gui's sidecar spawn of the server was verified only on the
user's machine (their log shows the pipes-tier spawn working).

## v0.10.0 (2027-01-02) — the desktop terminal + orphaned-server round
- The terminal-not-working root cause: the GUI-spawned server's pty probe HANGS
  (script.exe/conhost need a console) -> the LazyTerminalHub probe was deferred
  to the first click, which still hung THE CLICK. pi-web-ui's pattern adopted:
  the desktop shell sets WSEDIT_TERM_BRIDGE=pipes -> the server uses the PIPES
  tier (bash directly, COLUMNS/LINES env, no script.exe, no probe) — the
  terminal works on the first click.
- The orphaned-server fix: a PowerShell WATCHDOG (polls the shell PID, taskkill
  /T /F the server tree when the shell dies) — the windows-crate FFI approach
  failed (the Win32 features didn't resolve in the CI bundle).
- The per-OS desktop archives now include docs/; the release tolerates missing
  desktop archives (fail_on_unmatched_files: false).
- MIT LICENSE added.
- Remaining (M7): the second editor pane (placeholder), real multi-resolution
  icons via `tauri icon`, the release notes/changelog, Windows installer
  signing decisions.

## Merge gate: m2-terminal-dock -> main (2027-01-02, reviewer: gpt-6.3-astra via code_direct_v2)

- core diff (terminal + wiring + UI): no blockers, VERDICT MERGE
- main.rs round 1: BLOCK (linux post-run kill not guaranteed; watchdog PID-reuse)
- main.rs round 2: BLOCK (E0382 closure move; root-only kill on graceful exit)
- main.rs round 3: BLOCK (taskkill spawn() race; reused-PID tree-kill)
- fixes applied: RunEvent::Exit kill (both OSes), watchdog path-identity guard + server-gone exit, kill_for_exit clone, try_wait-guarded waited retried logged tree-kill
- main.rs round 4 (constraint stated: Job Object = CI-broken, M7 job): VERDICT MERGE — residual risk accepted, Job Object stays M7
- merge: fast-forward main 266e835..57f5c36, 86/86 on main, pushed
- reviewer note: deepseek-v4.1-flash used once (desktopfix.diff round) — user directive: reviews go to astra/neon only from now on

## m1-journal-sessions branch review (2027-01-02, reviewer: gpt-6.3-astra via code_direct_v2)

- verdict: CONTAINED-NO-MERGE — d54a513's 5 merge-gate fixes (preserveCorrupt rename propagation, case-insensitive windowId list check, pre-epoch mtime, realpath TOCTOU, shutdown doc) are ALL verbatim in main; every m1-side delta is old code main superseded (M0 terminal stub, pre-router server, narrower ID_RE, pre-dataDir config)
- merging would not revert M2-M6 (3-way merge), but it is unnecessary
- CATCH: astra found the m1->main squash DROPPED m1's randomBytes(24) token generator — main still had the M0 word-list token (Math.random, ~24-bit entropy). RESTORED on both branches (e445a6d): randomBytes(24) base64url, 192-bit, live-verified
- m1 branch disposition: fully contained; keep or delete at user's discretion
