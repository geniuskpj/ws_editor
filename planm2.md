# M2 plan — terminal dock (local PTY, Windows-first)

**Branch:** `m2-terminal-dock` (stacked on `m1-journal-sessions` until M1 merges) · **Status:** drafts complete + neon-revised (M2(5)-(7b)), 51/51 tests green, budgets PASS · 2026-12-28
**Source:** astra plan (session_astra-m2-01, instruction 19) + local probe results. Upstream: plan.md §10.3/§12 (terminal M2), D8 boundary (remote = M5).

---

## Goal

Add a Windows-first terminal dock with a real PTY, reconnectable sessions, and no native builds. Keep `src/terminal/types.ts` unchanged; no new server runtime deps beyond the xterm.js frontend; UI raw budget ≤1.5 MB holds.

## Local reality (probe results on the dev box — DIVERGENCE from the astra plan)

- Git for Windows at `C:\Git` ships `bash.exe`, `stty.exe`, `cygpath.exe` — **but NOT `script.exe`**.
- Therefore the tier order is (pi-web-ui prior art `pickBridge` — proven, never assumed):
  1. **script.exe** — used only when present + probe-verified (msys2 installs that have it; optional provisioned path later)
  2. **conhost.exe --headless (ConPTY)** — ships with Windows 10+, no download, real console for the child, unaffected by msys pty-creation failures (user report 2026-10-25 in prior art: "nano is not working" on script.exe)
- If both fail → terminal capability = unavailable, surfaced in the dock (never a silent pipe fallback).

## Decisions D1–D5

### D1 — PTY strategy: proven bridge tiers (script.exe → conhost --headless)
Spawn bash through the chosen bridge from the workspace root, `shell: false`, `windowsHide: true`, piped stdio. Env: `TERM=xterm-256color`, `MSYSTEM=MSYS`, `SHELL=/usr/bin/bash`, msys `usr/bin` prepended to PATH, everything else allowlist-built (no server secrets). On close: `taskkill.exe /PID <pid> /T /F` (absolute System32 path) with a 5s bounded wait; report unconfirmed cleanup. Resize: initial `stty cols/rows` via the bridge command line; live resize = `stty` re-apply (ConPTY tier: pass through the conhost resize mechanism per prior art). Never send resize as terminal input.

### D2 — Transport: dedicated `/api/ws/terminal` per session
Own backpressure/replay per session; cannot queue ahead of editor fs-events. Session id in the authenticated **attach frame** (first frame within 3s), not the URL. Verify the existing upgrade path (index.ts + ws) handles a second upgrade route before implementing.

### D3 — Lifecycle: 4 live sessions, one writer each
WS drop → detach, keep session + ring replay for a 2-minute reconnect window; second live attachment rejected. Idle close after 30 min without accepted input (output/heartbeats don't extend). Exit status + final replay kept as ≤4 tombstones (60s, oldest evicted). Shutdown: reject new opens, dispose in parallel, close sockets before exit.

### D4 — Frontend: collapsible bottom drawer in `main-col`
Pointer+keyboard resize handle; default 30%, clamp 120px–70%; height remembered locally. xterm.js + FitAddon lazy-loaded; fit on reveal/fonts; scrollback 5000; bracketed paste preserved; multiline paste confirm; editor shortcuts stay out of the focused terminal.

### D5 — Security: loopback + same-origin + bearer
The terminal runs with the server's OS privileges — document: not a sandbox. Terminal routes disabled on non-loopback binds. Upgrade requires allowed Host + loopback/allowlisted Origin + token in the first frame within 3s; ≤8 pending unauthenticated sockets. No tokens in URLs or logs; no client-supplied executable/env/cwd.

## Wire/frame spec

JSON text frames; `cols` 2–500, `rows` 1–200, data ≤16 KiB/frame, WS message ≤24 KiB.

| Dir | Frame | Meaning |
|---|---|---|
| C→S | `{t:"attach",token,id,after}` | first frame only; `after` = exclusive replay cursor or null |
| S→C | `{t:"ready",from,next,truncated}` | replay window; gap notice if truncated |
| S→C | `{t:"data",at,b64}` | output bytes at cursor |
| C→S | `{t:"ack",next}` | exclusive rendered cursor (after xterm write callback) |
| C→S | `{t:"data",b64}` / `{t:"resize",cols,rows}` | input / latest dims |
| S→C | `{t:"exit",code,reason}` | final status |

Ring: **256 KiB/session**, whole-chunk eviction; flush 30ms/16KiB; replay+live subscribe share one ordered cursor; ≤64 KiB unacked output and 64 KiB stdin queue; detach on 10s ACK stall, ring overrun, or input overflow. Never auto-resend typed input.

## File plan

| File | Action | Contents |
|---|---|---|
| `src/terminal/probe.ts` | ✅ add (neon-drafted) | bridge discovery + proof (script.exe candidates, conhost path, pickBridge) |
| `src/terminal/local.ts` | ✅ replace stub | hub lifecycle, spawn via bridge, resize, byte ring, 30ms coalesce, idempotent close/dispose |
| `src/terminal/routes.ts` | ✅ add (neon-reviewed, 10 findings applied) | REST sessions + `/api/ws/terminal` upgrade/attach (guarded) |
| `src/index.ts` | ✅ wire | hub instance, guarded routes, shutdown disposal |
| `ui/terminal/term.tsx` + `dock.tsx` | add | lazy xterm lifecycle, drawer, session tabs, states |
| build + docs | update | package bootstrap if script tier used; budget incl. lazy assets; MSYS2/shell-trust doc |

## Test plan

| Layer | Coverage |
|---|---|
| unit (node:test) | ring wrap/truncation, replay ordering, UTF-8 chunk boundaries, backpressure, frame validation, session limits, idempotent dispose (fake processes/clocks) |
| Windows integration | bridge probe, echo round-trip, resize, kill tree (script tier: stty size; conhost tier: ConPTY resize), reattach replay |
| transport | origin/host/token rejection, duplicate attach, oversize frames, disconnect+replay, slow consumer isolation |
| frontend | cursor/reconnect + resize dedupe units; drawer keyboard smoke; TUI smoke on Windows |

## Commit strategy (green per commit)

1. Probes + WS second-upgrade verification (this commit)
2. Hub + bridge spawn + resize + replay + kill, with tests
3. Guarded routes/transport + transport tests
4. Lazy dock + reconnect UX + docs + budget check

## DoD

- [x] Interfaces unchanged; no native builds; no new server runtime deps (xterm.js frontend only)
- [x] Proven bridge (script.exe verified util-linux 2.40.2 + conhost fallback) with echo round-trip tested on Windows (P-01..03, T-01..08); reattach/resize via W-05 + unit tests; tree cleanup via taskkill /T
- [x] Origin/auth/limits/shutdown covered (W-01..03/06, null-frame guard, pending cap, ack clamp); non-loopback disables terminal (index.ts)
- [x] Dock keyboard-resizable (ArrowUp/Down on handle), replay gaps ([replay gap — truncated]) and exits ([process exited]) visible
- [x] tsc + tests green per commit (51/51); UI raw 380KB ≤1.5MB (measure PASS)
