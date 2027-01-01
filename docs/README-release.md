# ws_editor — release contents

## What ships
- `ws_editor-<os>` / `ws_editor-<os>.exe` — the self-contained server (UI embedded).
  Run it, open the printed URL (loopback), enter the printed token.
- `.env.example` — all server configuration variables with safe defaults.
- `docs/remote.md` — the SSH/SFTP trust model + save ladder + limitations.
- `docs/terminal.md` — the terminal trust model + tiers + known limitations.

## First run
1. Run the executable from any directory (the workspace defaults to the cwd).
2. It prints `http://127.0.0.1:<port>/` and `token=<word-token>`.
3. Open the URL in a browser, paste the token when asked.

## Terminal requirement (optional feature)
The local terminal needs Git Bash (bash.exe) on the host — without it the dock
shows "terminal unavailable" and the editor works normally. Windows: install
Git for Windows. The SSH workspace needs no local sshd (it connects OUT).

## Configuration
See `.env.example`. Non-loopback binds disable the terminal (trust model).

## Data written
- `data/token` — the persisted bearer token (delete to regenerate).
- `data/journal/` — buffer crash-recovery entries (safe to delete).
- `data/known-hosts.json` — SSH host-key pins (delete to forget hosts).
