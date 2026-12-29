# M5 plan — remote terminal: ssh PTY + agent PTY in the same dock

**Branch:** `m5-remote-terminal` (stacked on m4) · **Status:** plan complete (agent, grounded in plan.md D2/§10.3/M5 row + M0 spike results + M2 architecture) · 2026-12-29
**Upstream:** plan.md §6 M5 row, D2 (one Client shared by SFTP + PTY), §10.3 TerminalHub contract, §10.5 terminal matrix, M0 spike (`pty-shell` PASS, `pty-resize` PASS), M2 terminal architecture (probe/local/routes/dock), M4 assets (ConnectionManager + host-key pins), M4b (agent transport).
**Sequencing:** ssh PTY needs M4's ConnectionManager (verified clients). Agent PTY needs M4b's agent
channel — its slice is scheduled LAST and skips cleanly if M4b shifts. Workflow: neon DRAFTS first
(`drafts/m5/`), neon critique, revisions, then wiring.

---

## 1. Goal

The M2 terminal dock gains remote backends: an ssh PTY (`conn.shell()`) riding the M4-verified
connection, and an agent PTY (`script -qfc` on the agent host) over the M4b channel — both exposing the
same TerminalSession contract, the same frames protocol, the same ring replay, in the same dock.

## 2. Non-goals

Terminal multiplexers (tmux/zellij are the user's persistence tool — ssh drops end the shell,
documented) · remote port forwarding · xterm.js protocol extensions beyond M2 · agent daemon
implementation (M4b delivers the channel; M5 only consumes it) · server-side clean-file cache is a
STRETCH slice (Q3 "considered M5" — last, droppable) · local terminal changes (M2 is frozen; only the
backend dispatch is touched).

## 3. Resolved upstream decisions (carried)

- **D2**: ONE `ssh2.Client` per connection — SFTP (M4) and PTY `shell()` (M5) channels share the
  ConnectionManager entry. Terminal open does NOT re-auth: it reuses the host-key-verified client.
- **M0 spike proof**: `conn.shell({term:"xterm-256color", cols, rows})` + `stream.setWindow(rows, cols)`
  → `pty-shell` PASS, `pty-resize` PASS. **ssh terminals get REAL window-size resize** — no stty
  input-line hack (the M2 local limitation does not apply to ssh/agent backends).
- **§10.3 TerminalHub contract**: `open(wid,{cols,rows}) / input / resize / attach / close / reset` +
  ring replay + `TerminalState` (opening/ready/closed/failed) + `backend: "local"|"ssh"|"agent"`.
- **M2 frame protocol** unchanged: `{t:"attach",token,id,after}` → `{t:"ready",from,next,truncated}` →
  `data/ack/resize/exit`; token in first frame ≤3s; loopback-only; ≤8 pending sockets; frames ≤24KiB.
- **M2 trust model** (docs/terminal.md) extends verbatim: remote terminals are arbitrary REMOTE code
  execution behind the same token — same warning tier, same loopback gate, same no-logging rules.
  Credentials never touch the terminal path (the ConnectionManager holds them; frames carry bytes only).

## 4. Deliverables (build order; each slice green: tsc + tests)

| # | Deliverable | Files | Key decisions | Acceptance |
|---|---|---|---|---|
| D1 | Backend dispatch contract | `src/terminal/types.ts`, `src/terminal/hub.ts` (new) | `TerminalHub.open(wid, {cols, rows, backend: "local"|"ssh"|"agent"})`; hub = thin dispatcher over backend factories (LocalTerminal stays M2-frozen); TerminalInfo gains backend; per-backend session caps (local 4, ssh 4, agent 4 — global 8) | unit: dispatch to the right factory; cap enforcement |
| D2 | ★ SshTerminalSession | `drafts/m5/sshSession.ts` → `src/terminal/ssh.ts` | wraps a `conn.shell()` stream as TerminalSession: `write` → stream.write, `onData` → stream data events, `resize` → `stream.setWindow(rows, cols, 0, 0)` (REAL resize), ByteRing 256KiB replay shared with M2, `close` → stream.close() (SIGHUP semantics documented — the remote shell dies with the channel), "reset" = fresh shell channel on the same client; connection drop → state "failed" (note "connection lost") — no auto-reconnect (tmux documented for persistence) | unit vs fake-ssh2 shell stream; ring replay byte-accurate |
| D3 | Hub routing + routes | `src/terminal/routes.ts`, `src/index.ts` | open frame gains `backend` (default "local"); ssh open gated on the ConnectionManager entry being ready (else typed error "no-connection"); agent open gated on M4b channel; per-backend caps enforced; the existing WS attach/ack/resize/exit flow unchanged | unit + wire test: local+ssh sessions coexist in one dock |
| D4 | Dock backend UX | `src/ui/terminal/dock.tsx`, `term.tsx` | new-session control gains a backend picker (local / ssh:<wid> — ssh only when that connection is ready); session tabs show the backend tag; resize debounce stays 600ms for local, drops to 200ms for ssh/agent (real resize — no stty garbage, snappier); exit note distinguishes "connection lost" from "process exited" | CDP: create an ssh session tab; resize without stty lines |
| D5 | Reconnect + replay semantics | ssh.ts, dock | reattach within the M2 2-min window replays the ring (server-side session persists while the CLIENT reconnects); connection-level drop ends the ssh session (documented); after a ConnectionManager reconnect the user opens a NEW ssh terminal (fresh shell) — the dock surfaces this state clearly | unit: reattach replay; connection-drop path |
| D6 | Agent PTY (transport B) | `drafts/m5/agentSession.ts` → `src/terminal/agent.ts` | agent channel (M4b) exposes `pty.open({cols,rows})` → `script -qfc <shell>` on the agent host; frames mirror ssh: data/resize (agent-side setWindow via stty on the agent host — the agent handles it; the editor sends the same resize frame); same ring/reattach contract | unit vs fake agent channel; gated on M4b |
| D7 | Real-OpenSSH terminal harness | `test/ssh-harness.mjs` (M4 D10 extension) | terminal matrix cases: shell open, data round-trip (echo), resize (setWindow observed by `stty size` in the shell), close kills the remote shell, connection-drop → failed, replay after reattach; statuses PASS/FAIL/SKIP/NOT_RUN per §10.5 | matrix report committed; CI-safe skip |
| D8 | (stretch) Server-side clean-file cache | `src/server/workspace/cache.ts` | LRU (~16 entries, 8MB) of clean remote texts keyed (hostId, path, mtimeMs) — tab switches skip the SFTP re-read; invalidated by remote stat on every activation (1s-mtime caveat: sha256 verify on hit); DROPS cleanly if it delays M5 | remote warm-open p50 improves measurably or it ships disabled |
| D9 | Docs + trust model | `docs/terminal.md` | backend table (local/ssh/agent), the REAL-resize note (ssh/agent have no stty garbage), remote-execution warning tier, tmux-for-persistence note | docs reviewed |

## 5. Risks

| Risk | L/I | Mitigation |
|---|---|---|
| ssh2 shell stream backpressure (fast output floods) | M/H | M2's 4MB buffered-output kill + 64KB input cap port to the ssh session; ring drops whole oldest chunks (M2 semantics) |
| Channel leak on abrupt drop (no close event) | M/M | ConnectionManager "close"/"end" handlers tear down ALL sessions bound to that client; idle GC sweep double-checks live streams |
| setWindow vs terminal app state (vi/nano mid-resize) | L/M | resize is best-effort remote (same as local stty); apps redraw via SIGWINCH — standard ssh behavior |
| Agent PTY protocol mismatch with M4b frames | M/M | D6 consumes a narrow `pty.open/data/resize/close` channel contract defined HERE and handed to M4b — single source in shared/protocol.ts |
| Two docks fight over the same ssh connection (SFTP + PTY) | L/M | ssh2 Client multiplexes channels natively; per-client channel cap 4 (M4) + terminal cap 4 — tested |
| Backend dispatch regression breaks M2 local terminals | M/H | LocalTerminal stays frozen behind the same interface; M2's 51-test suite runs untouched; dispatch unit tests cover routing |
| Replay byte-split at chunk boundary (M2 caveat) | L/L | M2 ring semantics unchanged; the caveat stays documented |

## 6. Commit slices (draft-first: ★ files get neon 2-4T drafts + critique before wiring)

1. `M5(1)` D1 backend dispatch contract + hub factory (LocalTerminal untouched behind it)
2. `M5(2)` ★ SshTerminalSession (fake-ssh2 unit tests)
3. `M5(3)` D3 hub routing + routes gating (backend frame field)
4. `M5(4)` D4 dock backend picker + per-backend resize debounce
5. `M5(5)` D5 reconnect/replay semantics verified (reattach tests)
6. `M5(6)` ★ D6 Agent PTY session (gated on M4b; fake-channel tests)
7. `M5(7)` D7 real-OpenSSH terminal matrix (harness extension)
8. `M5(8)` (stretch) D8 clean-file cache — or dropped with a note
9. `M5(9)` D9 docs/terminal.md backend table + trust model extension

## 7. DoD

- [ ] ssh PTY in the same dock as local: open, type, resize (setWindow — no stty lines), exit — against loopback OpenSSH
- [ ] ONE ssh2.Client carries SFTP + PTY channels simultaneously (no re-auth on terminal open)
- [ ] Ring replay byte-accurate on reattach within the 2-min window (ssh + agent)
- [ ] Connection drop → session "failed" with a clear note; no auto-reconnect loops; new shell via reconnect + open
- [ ] Agent PTY rides the M4b channel with the same frames/replay (or the slice is skipped with a dated note if M4b shifts)
- [ ] Per-backend caps enforced (4/4/4, global 8); M2 local suite untouched (51+ tests still green)
- [ ] Terminal matrix report committed (shell/data/resize/close/drop/replay — PASS or documented SKIP)
- [ ] docs/terminal.md: backend table, real-resize note, remote-execution warning, tmux note
- [ ] tsc + full suite green; budgets 3/3 (ui unchanged — backend dispatch is server-side)

## 8. Draft-first queue (user directive)

| Order | File | Draft session |
|---|---|---|
| 1 | `drafts/m5/sshSession.ts` (D2 — the core session) | neon 4T (draft → security review → edges → verdict) |
| 2 | `drafts/m5/hub.ts` (D1+D3 — dispatch + gating) | neon 2-4T |
| 3 | `drafts/m5/agentSession.ts` (D6 — gated on M4b) | neon 2-4T (may defer to M4b landing) |
| 4 | routes/dock diffs (D3+D4) + harness cases (D7) | agent (mechanical) |
