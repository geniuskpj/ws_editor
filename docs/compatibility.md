# Runtime compatibility — ssh2 × Bun (M0 spike)

Status: **NOT RUN** — run after `npm i -D ssh2` with a reachable sshd
(Windows OpenSSH optional feature is the reference target).

| Capability | Node ref | Bun runtime | Compiled Bun |
|---|---|---|---|
| handshake | NOT RUN | NOT RUN | NOT RUN |
| auth-password | NOT RUN | NOT RUN | NOT RUN |
| auth-key | NOT RUN | NOT RUN | NOT RUN |
| auth-agent | NOT RUN | NOT RUN | NOT RUN |
| sftp-readdir/read/write/stat | NOT RUN | NOT RUN | NOT RUN |
| pty-shell / pty-resize | NOT RUN | NOT RUN | NOT RUN |
| reconnect / cleanup | NOT RUN | NOT RUN | NOT RUN |

Run: `npm run spike -- --host 127.0.0.1 --user <you> --password <pw>` (or `--key`).
Reports land in `dist/reports/compatibility-<runtime>[-compiled].json`.
Rules: bundling success ≠ compatibility; runtime success ≠ compiled success
(plan.md §10.5). Escalation: compiled-only failures → packaging architecture;
required-capability failures → runtime decision BEFORE M4 (Node-runtime server
variant, which pi-web-ui also ships).
