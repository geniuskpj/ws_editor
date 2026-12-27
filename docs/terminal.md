# Terminal (M2) — setup, trust model, limitations

## What it is
A dock pane running a real bash through a PROVEN PTY bridge on the local machine.
Sessions live in the server process; the browser attaches over a dedicated
WebSocket (`/api/ws/terminal`) with a token-in-first-frame handshake.

## Bridge tiers (probe.ts — proven, never assumed)
1. **script.exe** (msys2 util-linux) — a real msys pty. Candidates, in order:
   `WSEDIT_SCRIPT_EXE` env override → the bash install's own `usr/bin` →
   `C:\msys64` / `C:\msys32` / `C:\Git` → the pi-web-ui provisioned bridge
   (`ws\pi-web-ui\data\bin\script\script.exe`, util-linux 2.40.2 — verified).
2. **conhost.exe --headless** (Windows ConPTY) — ships with Windows 10+; the
   tier that works when script.exe is absent. The doubled `--headless` flag is
   intentional prior art.
3. Neither proves out → the dock shows "terminal unavailable" with the probe
   notes. There is NO silent pipe fallback (pipes break every TUI app).

## Trust model (planm2 D5 — read before deploying)
- The terminal runs bash with the **server's OS privileges**. It is NOT a
  sandbox. Anyone with the bearer token has a local shell.
- Terminal routes exist **only on loopback binds** (`WSEDIT_HOST` non-loopback
  disables the terminal entirely, logged at startup).
- WS handshake: loopback/allowlisted Origin + the bearer token in the FIRST
  frame within 3s; ≤8 unauthenticated sockets; frames ≤24KiB.
- No tokens in URLs, no frame logging, no client-supplied executable/env/cwd.

## Known limitations
- **Resize** re-applies `stty cols/rows` through the shell input line (script
  and ConPTY tiers expose no window-size handle to the server). It is visible
  in the shell; TUI apps pick it up on their next redraw.
- Ring replay caps at 256 KiB/session; a cursor behind eviction shows a
  "[replay gap — truncated]" notice — redraw or restart the TUI.
- Detached child processes (daemons started inside the shell) survive
  `taskkill /T` — tree cleanup is best-effort, not containment.
- Multibyte characters split across output chunk boundaries may render as a
  replacement char in replay (byte-cursor slicing); live output is unaffected.
