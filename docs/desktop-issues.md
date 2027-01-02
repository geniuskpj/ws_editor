# Desktop build — open issues (2027-01-02, v0.10.0)

## User-verified symptoms (v0.10.0 desktop archive)

### 1. Terminal unresponsive, then "disconnected" — no error shown
Log: the server starts, the pipes-tier session is requested... then the
terminal disconnects with no error in the dock or the shell log.

**Analysis (from the log + the pipes-tier design):** the pipes tier spawns
`bash -i` with PIPED stdio (no pty). Bash without a tty runs but readline
misbehaves; more critically the session may be rejected by the WS attach
(auth/token flow) or the pipes-tier bash dies silently on Windows when its
stdin is a pipe and it detects non-interactive mode. The dock's error
surfacing for a FAILED session open is not wired (open errors land in the
console, not the dock UI).

**Next fix:** surface session-open failures in the dock (the WebSocket
onclose/onerror must set the dock's status line), and add `--noprofile
--norc --noediting` + `PS1` to the pipes-tier bash so it stays alive and
prints a prompt without a tty. If the pipes tier remains unusable on
Windows, the ConPTY tier (real pty via conhost --headless) is the fallback.

### 2. Empty PowerShell + Bun CLI windows open alongside the GUI
The watchdog spawns `powershell -NoProfile -Command ...` WITHOUT
`windowsHide: true`/`CREATE_NO_WINDOW` — a visible PowerShell window opens.
The SERVER exe (a Bun console app) also opens a visible console window when
spawned without `CREATE_NO_WINDOW`.

**Next fix:** both spawns need `windowsHide: true` (Rust Command) /
`creation_flags(CREATE_NO_WINDOW = 0x08000000)` on Windows.

### 3. When the GUI closes, the server CLI window remains (shows nothing)
The watchdog kills the server ~2s after the shell dies, but the server's
CONSOLE WINDOW (opened by the console subsystem exe) may linger or the
kill lands after the user notices. With CREATE_NO_WINDOW the console never
appears at all.

### 4. Preview button still renders long
The `▣` character renders wide in the WebView2 default font (Segoe UI Emoji
fallback). Fix: explicit `font-family: monospace` + `font-size` + fixed
`width` on the button, or replace the emoji with a plain ASCII glyph (`◫`
U+25AB has narrow metrics, or the text `▣` with `letter-spacing: 0`).

### 5. Release archives still mix contents (user: "binary files all together")
The v0.10.0 desktop tar.gz contains the gui + server + env + docs — correct
per-OS contents — but the USER sees "all together": the RELEASE page also
attaches the loose per-file assets (2 bun exes + env + docs + checksums)
NEXT TO the desktop archives, which reads as "everything mixed". Fix: attach
ONLY the per-OS desktop archives + the docs/checksums, not the loose exes.

## Pending jobs (ordered)

| # | Job | Status |
|---|---|---|
| 1 | Terminal: fix the pipes-tier bash flags (noprofile/norc/noediting + PS1) + surface session-open errors in the dock | **DONE 2027-01-02** — pipes now spawns `bash --noprofile --rcfile <rc> -i`; the rc gained a colored PS1 (real ESC bytes + readline `\[ \]` markers), tty-guarded `HISTFILE` (pty keeps history), `HISTCONTROL`; onclose surfaces the server's 1008 close reason (control-char-stripped). astra round-4 (plan) + deepseek r1 (diff) reviews applied |
| 2 | Terminal: if pipes remains unusable, wire the ConPTY tier for the desktop (real pty, no probe) | pending (only if the user still sees a broken terminal) |
| 3 | GUI: `windowsHide`/`CREATE_NO_WINDOW` on the server + watchdog spawns (no visible CLI/PS windows) | **DONE 2027-01-02** — `creation_flags(0x0800_0000)` on both spawns, `#[cfg(windows)]` guarded |
| 4 | GUI: investigate the webview blank/failed load after the label fix (the token bootstrap + the live URL should render the editor) | pending |
| 5 | Release: attach only the desktop archives + docs + checksums (drop the loose per-file exes from the release page) | pending |
| 6 | Preview button: compact sizing (fixed width + font-family) | pending |
| 7 | LICENSE: the user confirms MIT (the file exists — verify the release ships it) | done |
| 8 | M7: search, settings, CI perf budgets | not started |

## Verified working in v0.10.0
- The server starts, serves the editor, generates/persists the token
- The shell log captures everything (spawn, readiness, server stderr)
- The pipeline: build, test, Bun compile x2, Tauri build x2, PE64 validation,
  per-OS desktop archives, checksums, draft release
- MIT LICENSE, THIRD-PARTY-NOTICES, .env.example (as env.example) in the release
