# ws_editor

Light/fast local + remote (SSH/SFTP) text editor with an integrated terminal.
Plan of record: [plan.md](plan.md) — decisions D1–D8, milestones M0–M7.

## Quickstart (Windows dev box)

```bash
npm install
npm run dev          # UI build + server on http://127.0.0.1:8790 (token printed)
npm test             # scaffold/spike/size/containment suites
npm run typecheck
npm run build        # ui -> assets manifest -> server bundle
npm run measure      # size budgets -> dist/reports/sizes.json
npm run bun          # + bun build --compile  (needs Bun 1.4.x; CI pins 1.4.4)
```

Open the printed URL; paste the token into the path bar's localStorage prompt
(the UI asks on first request).

## Env

| Var | Default | Meaning |
|---|---|---|
| `WSEDIT_PORT` | `8790` | HTTP port (0 = random) |
| `WSEDIT_HOST` | `127.0.0.1` | Bind host; non-loopback requires `WSEDIT_TOKEN` |
| `WSEDIT_TOKEN` | generated (loopback) | Bearer token for `/api/*` and WS |
| `WSEDIT_WORKSPACE` | cwd | Workspace root (contained; symlinks cannot escape) |
| `WSEDIT_ORIGIN` | — | Extra allowed origins (comma-separated host or host:port) |
| `WSEDIT_PACKAGED` | — | `1` = serve UI from the embedded manifest only |
| `WSEDIT_DEV` | — | `1` = dev mode marker |

## Spike (ssh2 × Bun, M0 gate for M4)

```bash
npm i -D ssh2
npm run spike -- --host 127.0.0.1 --user <you> --password <pw>   # or --key <path>
```

Windows OpenSSH optional feature is the reference server. Reports:
`dist/reports/compatibility-<runtime>[-compiled].json`. Rules and escalation
paths: docs/compatibility.md.

## Layout

server `src/` (Hono + ws) · UI `src/ui/` (Preact + CodeMirror 6, lazy language
packs) · build `build/` · scripts `scripts/` · spike `spike/` · tests `test/` ·
docs `docs/`. Milestones: M0 scaffold → M1 tree+edit → M2 terminal → M3
previews → M4 SSH/SFTP → M4b agent transport → M5 remote terminal → M6
packaging/CI → M7 polish.
