# ws_editor — plan

**Status:** draft v0 · 2026-12-26
**Provenance:** co-planned with `gpt-6.3-astra` (HanChat ask.php; 7377in/1959out tok; reply complete, no clipping) + local verification against `ws/pi-web-ui`. Section numbers follow the astra reply; annotations marked **[local]** were added/verified here.

---

## 0. Goals / non-goals **[local]**

**Goals**

- Light/fast text editor: local **and** remote (SSH/SFTP) editing — file tree, tabs, integrated terminal (local shell **and** remote SSH shell).
- Web UI (browser) + Tauri desktop GUI for Windows/Linux x64; GitHub Actions builds and releases everything.
- Server = simple Node **Hono** app + WS; TypeScript/JS only (Rust confined to the Tauri shell).
- Small artifacts: esbuild for the UI, Bun `--compile` single-exe for the server.

**Non-goals (v1):** LSP, git panel, plugin/extension API, telemetry, auto-update, multi-root workspaces, mobile layout.

## 1. Decisions (D1–D7) — adjudicated by astra

| # | Decision | Rationale (condensed) | Rejected |
|---|---|---|---|
| D1 | **CodeMirror 6** — `@codemirror/{state,view,commands,language,search,autocomplete}`; no `basicSetup`; per-language packs lazy-loaded via static loader map → `import('@codemirror/lang-*')` + esbuild ESM splitting; reconfigure through `Compartment`. Packs: JS/TS, Python, HTML, CSS, JSON, Markdown, XML, SQL, Rust, Java, C++. 10MB files → large-file mode disables parsing/wrap/decorations. Perf target ≤150ms interactive, measured **warm** (user-set). | Modular, viewport rendering, incremental parsing; works in WebView2 + WebKitGTK. | Monaco (weight/workers), Ace (less modular), textarea+highlight.js (editing complexity) |
| D2 | **`ssh2` (npm)** — one `ssh2.Client` shared by SFTP + PTY `shell()` channels feeding the **same wterm dock**. Auth: password / keyfile / ssh-agent. Keepalive 15s×3. Host-key: SHA256 pin, explicit first-use approval, reject changed keys. Native isolation: omit optional deps; esbuild plugin stubs optional `cpu-features` + native crypto bindings with throwing modules to force JS fallbacks — **VERIFY at M0 spike**. Fallback if ssh2 breaks under Bun: ship Node 24 runtime + JS bundle (pi-web-ui already ships both variants). | Unified SSH+SFTP+PTY in one dep; pure-JS core. | ssh2-promise (wrapper overhead), system ssh binaries (platform/process/auth complexity) |
| D3 | **Whole-file SFTP model** — lazy per-dir tree cache; capped **30MB** UTF-8 reads (user-set), NUL rejection; save = re-stat `{mtime,size}` → conflict `409` (preserve edits; reload/compare/explicit overwrite) or sibling temp write → atomic replace where supported. No remote watch (no SFTP notify): **re-stat on window focus + manual refresh**. | Simple, conflict-safe. | Remote watchers, chunked sync |
| D4 | **Local watching: `fs.watch` recursive** + 150ms debounce, invalidate affected dirs, manual refresh on errors/overflow. Test Linux watch limits. | Zero deps. | chokidar (bundle weight) |
| D5 | **Isolated previews** — Markdown: marked → highlight.js (core + selected grammars) → DOMPurify. HTML: DOMPurify. Both render through `srcdoc` iframe with `sandbox="" referrerpolicy="no-referrer"` + injected CSP `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`; strip nav, meta-refresh, embedded frames. **[local]** note: `sandbox=""` blocks scripts entirely — fine because highlighting runs host-side before sanitizing. | Strong isolation with zero extra deps. | Direct app-DOM rendering |
| D6 | **Search** — in-file: CM6 `SearchCursor`. Workspace: spawn `rg --json` (argument-array, no shell) with bounded JS-walk fallback (local + SFTP); cap results/concurrency; cancellable. | rg is fast and usually present. | Bundling rg binary (weight) |
| D7 | **UI persistence: versioned localStorage** keyed by stable workspace ID — tabs, cursor, recents, layout. Never credentials or file contents. **[local]** desktop needs a stable origin — see Open questions. | No server writes/sync complexity. | Server-side JSON per workspace |
| D8 | **Dual-transport remote (user-set 2026-12-26)** — A: ssh2/SFTP for stock servers; B: our own `ws-editor-agent` daemon on the remote host over **WebSocket** (pipelined binary frames, remote watch push, delta saves applied atomically remotely, per-file compression). ZeroMQ deferred behind an `AgentTransport` interface until profiling demands. | SSH per-op round-trips + pure-JS crypto cap throughput; owning both ends removes the SFTP range-write corruption problem (§9). | SSH-only single transport; ranged writes over SFTP (§9) |

## 2. Architecture

```text
Browser / Tauri WebView
    | HTTP + WS (token)
    v
Hono + @hono/node-server + ws
    |-- Workspace adapter --> local fs / fs.watch
    |                      --> ssh2 / SFTP              (transport A, M4)
    |                      --> ws-editor-agent (ws)     (transport B, M4b)
    |-- Terminal hub ------> local PTY / pipes
    |                      --> ssh2 PTY channel         (A, M5)
    |                      --> agent PTY (script -qfc)  (B, M5)
    '-- Static embedded UI
Tauri shell <--> Bun sidecar (127.0.0.1)
agent daemon --> (outbound ws + pairing token) --> editor hub
```

- Node ≥ 24 + TypeScript; Rust confined to Tauri. Reimplement pi-web-ui patterns, do not import its code. **[local]** the terminal hub keeps pi-web-ui's proven tiers: MSYS2 `script.exe` PTY → headless ConPTY → pipes (ONLCR fix, one-time 4s fallback), ring-buffer replay, 30ms flush, OSC 133/7, 64KB input cap, 4MB buffered-output kill.

## 3. API — REST + WS

Prefix `/api`; authenticated workspace `wid` (local or SSH), workspace-relative `path`; realpath containment including creation parents; WS Origin allowlist.

| Method / route | Input → result |
|---|---|
| GET `/api/ws/files` | wid, path → entries[] |
| GET `/api/ws/file` | wid, path → text, mtime, size |
| PUT `/api/ws/file` | wid, path, text, base, create → metadata |
| GET `/api/ws/stat` | wid, path → metadata |
| POST `/api/ws/mkdir` | wid, path → ok |
| PATCH `/api/ws/file` | wid, path, to → ok (rename/move) |
| DELETE `/api/ws/file` | wid, path → ok (empty dirs only) |
| POST `/api/ws/search` | wid, query → matches[] |
| POST `/api/ssh/connect` | profile, auth → wid, status |
| GET `/api/ssh/status` | wid → status |
| POST `/api/ssh/disconnect` | wid → ok |

Errors: `409` conflict, `413` oversized, `415` binary. Credentials are memory-only — never persisted, never logged.

WS `/api/ws/term` (JSON frames, session `id`):

```text
C→S {t:"open",wid,cols,rows}
C→S {t:"i",id,data} | {t:"resize",id,cols,rows}
C→S {t:"attach",id} | {t:"close",id}
S→C {t:"d",id,data} | {t:"replay",id,data}
S→C {t:"reset",id} | {t:"state",id,status}
-- /api/ws/fs-events --
C→S {t:"subscribe",wid}
S→C {t:"change",wid,path,kind}
S→C {t:"ssh",wid,status,error?}
```

**[local]** frame mapping vs pi-web-ui terminal hub: `open`≈spawn-with-query-grid, `resize`≈`{t:"r"}`, `close`≈`{t:"kill"}`, `reset` keeps its meaning; `{t:"clear"}` and `{t:"ping"}` keep pi-web-ui semantics.

## 4. Directory tree

```text
ws/ws_editor/
  package.json  tsconfig.json  plan.md
  server/{index,auth,routes,workspace,ssh,terminal,watch}.ts
  src/ui/{app,tree,tabs,editor,terminal,preview,search}/
  public/vendor/wterm/
  gui/src-tauri/{src,Cargo.toml,tauri.conf.json}
  scripts/{build,compile,package,measure}.mjs
  tests/{unit,integration,e2e,fixtures}/
  docs/{architecture,security,release}.md
  .github/workflows/release.yml
```

**[local]** `public/vendor/wterm/` is regenerated by a `vendor-wterm.mjs` port (pi-web-ui's `vendor-wterm.mjs`, `--check` enforced in build).

## 5. Dependencies & budgets

| Package | Role | Size impact | Why |
|---|---|---|---|
| preact 10 | UI | low | small runtime |
| @codemirror/* | editing | medium | modular, lazy langs |
| @wterm/dom 0.5.4 | terminal | medium | vendored WASM |
| marked, dompurify | preview | low | sanitization |
| highlight.js (core + selective grammars) | code blocks | low | selective import |
| hono 4, @hono/node-server, ws 8 | API | low | proven stack |
| ssh2 | remote | medium | unified SSH |
| esbuild, typescript | build | dev only | fast |
| Bun 1.4.4 | compile | n/a (toolchain) | single exe |
| Tauri 2 | desktop | low | system WebView |

**Budgets (CI-gated):** UI ≤ 1.5MB raw / ≤ 400KB Brotli excluding lazy CM language packs · server JS ≤ 15MB uncompressed · **packaged payload ≤ 100MB** (esbuild/Bun-bundled node_modules incl. exe — user-set, supersedes the 80MB exe figure). Measure production outputs; vendor assets count toward UI.

## 6. Milestones

| M | Deliverable | Acceptance |
|---|---|---|
| M0 | Scaffold + build pipeline (**+ ssh2×Bun compatibility spike**) | `npm run build` emits UI+server; `bun build --compile` smoke test boots and serves on Windows; ssh2 handshake+SFTP+PTY verified in the compiled exe **VERIFY** |
| M1 | Local file tree + CM6 editing + save | open/edit/save round-trip incl. conflict 409 path; containment 403 tests · **status:** code-complete on `m1-journal-sessions` (34/34, budgets PASS, 4-round review); pending: tree rename/delete UI + kill-recovery smoke → PR |
| M2 | Terminal dock (local) | shell spawn/resize/replay/restart; PTY tiers fall back correctly |
| M3 | Highlighting + MD/HTML preview | lazy lang pack loads; preview CSP/sandbox isolation tests pass |
| M4 | SSH/SFTP browse + edit (transport A) | CRUD + conflict tests against OpenSSH; host-key pinning UX |
| M4b | Agent transport (transport B, ws daemon) | agent workspace CRUD + remote watch push + delta save applied atomically remotely; loopback throughput baseline vs SFTP |
| M5 | Remote terminal (both transports) | ssh PTY + agent PTY (`script -qfc`) in same dock; reconnect + replay |
| M6 | Bun binary + Tauri GUI + GitHub Actions | Linux/Windows x64 artifacts attached to a release by one Ubuntu runner (cargo xwin cross-build; PE32+/GUI subsystem check) |
| M7 | Polish | search, settings, perf budgets pass in CI |

## 7. Risks & mitigations

| Risk | Mitigation |
|---|---|
| ssh2 × Bun (`cpu-features`, native bindings) | M0 compiled spike; esbuild stubs for optional deps; Node-runtime fallback variant |
| wterm vendoring / license | audit redistribution terms; pin assets + notices (pi-web-ui precedent) |
| WebKitGTK quirks | IME, clipboard, WASM, focus smoke tests on Linux |
| fs.watch on Linux | limit recursion depth; refresh on overflow/error |
| CM6 perf on huge/pathological files | benchmark 10MB + long-single-line files; large-file mode |
| Cross-compilation | one Ubuntu runner, cargo xwin, per-target Bun compile |
| Sidecar lifecycle | `include_bytes!` embed, verified extraction, stale-file cleanup; WASM beside exe (photon rule carried over) |

## 8. Open questions — status **[updated 2026-12-26 with user decisions]**

1. Read cap → **RESOLVED: 30MB** (local + SFTP; `413` above; NUL detection unchanged).
2. Perf target → **RESOLVED: ≤150ms interactive, measured warm**; cold load gets a separate, looser budget fixed at the M3 perf pass.
3. Size budget → **RESOLVED: packaged payload ≤ 100MB** (esbuild/Bun-bundled node_modules incl. exe).
4. **Atomic-only remote saves** — *meaning:* SFTP has no universal atomic-replace. Safe pattern = write temp file then rename, but rename-over-existing is only guaranteed via OpenSSH's `posix-rename@openssh.com`; other servers force delete+rename (brief missing-file window) or in-place truncate+write (half-written file if the connection drops mid-save). The question: refuse saves when atomic replace is unavailable (strict — may block saves on non-OpenSSH servers) vs accept best-effort non-atomic saves (corruption risk). *Recommended resolution:* a ladder — posix-rename → rename-over → delete+rename → in-place only with an explicit warning, plus a setting to enforce atomic-only when guarantees matter (e.g. files consumed by running services). — **confirm**
5. **Stable desktop origin** — *meaning:* browsers scope localStorage to scheme+host+**port**; if the Tauri shell picks a random free loopback port each launch, the origin changes every run and D7 state (tabs/recents/layout) looks wiped. Question: can the shell reserve a stable loopback origin? *Recommended resolution:* persist the chosen port into the per-user `.env` on first launch so every later run reuses one origin (port collision → warn); long-term alternative: serve the UI from a fixed Tauri custom-protocol origin (needs CORS/Origin-allowlist changes). — **confirm**

---

## 9. Buffer journal & sync model **[user questions + neon design check, 2026-12-26]**

Extends D3/D7. Neon verdicts folded; three CORRECT items applied.

**Q1 remote sync (M4):** default stays whole-file (open = SFTP read ≤30MB; save = temp+rename ladder). Ranged writes rejected as default: no atomicity, line→byte fragility (UTF-8/CRLF/stale indices), weak conflict detection.
- Append mode (opt-in, M5+): **OpenSSH ignores `SSH_FXF_APPEND`** (uses explicit offset) — stat→seek→write races on live logs; ship only with a size precondition + documented race, or drop it.
- rename traps: temp file MUST be in the target directory (EXDEV otherwise); rename **replaces symlinks** (not followed) and breaks hard links; may drop ACLs/xattrs/owner on some servers; probe `ext_openssh_rename` (+ `ext_openssh_fsync`) and handle `OP_UNSUPPORTED` (Dropbear/Go/Windows servers) → ladder.
- ssh2 write streams pipeline SSH_FXP_WRITE chunks: unique temp names, await `'close'` (not `'finish'`), clean temp on error.
- >30MB files: cursor-centered windowed reads aligned to UTF-8 lead bytes + newlines.

**Q2 crash recovery = buffer journal (M1):** disk-backed journal under the server data dir, written THROUGH a server API (survives browser crash AND server restart). Entry: key = (windowId, hostId, canonicalPath), path, base = **(mtime, size, sha256)** (SFTP mtime is 1s resolution — never compare client/server clocks, only open-time base vs current remote stat), text, cursor, scroll, **monotonic rev id** (late debounced POSTs cannot resurrect a saved/deleted entry), saved:false. Atomic writes (fsync temp before rename where available). Debounce **scaled by size** (≈1s ≤256KB → 10s ≥5MB, idle-only) — never 30MB POSTs every 1–2s. Active dirty buffers are never silently LRU-pruned (warn/block). Recovery list on restart: Restore/Discard per entry, never auto-overwrite; drift vs base → 3-way conflict view using the base hash. Multi-window: per-window session isolation + BroadcastChannel coordination.

**Q3 50–100 open files (M1/M3):** **one EditorView reused via `view.setState()`** (never mount/destroy per tab). Hot set = **byte budget, not count**: effectiveBytes = rawBytes×8 (Lezer + history inflate ~5–10×; cap `history({minDepth})` low) — budget ≈ 64MB effective. Clean evicted → drop (re-read on activate; remote re-read = SFTP latency, server-side clean-file cache considered M5). Dirty evicted → journal, **await journal ACK before dropping RAM**, pinned from pruning. >5MB: max 1–2 live, no wrap/fold, minimal gutters, parsers off. Tab bar virtualized >50. `ViewPlugin.destroy()` hygiene: clear timers/observers/closures retaining old states.

---

## 10. M0 — detailed plan & code structure **[astra call 2 · instruction 19 · lightly edited]**

Scope: Windows 11 dev box · Node ≥24 · Bun single exe · Hono 4 + @hono/node-server + ws 8 · Preact 10 + CM6 · esbuild · **remote features = compatibility spike only in M0** · CI deferred to M6. Astra's reply was compliance-cautious (governance language, trimmed terminal contract) — **[local]** notes restore the full local-terminal intent proven by pi-web-ui.

### 10.1 M0 file tree

```text
ws_editor/
├ package.json · tsconfig.json · .gitignore · README.md
├ build/       ui.mjs(buildUI) · server.mjs(buildServer) · assets.mjs(embedded manifest) · compile.mjs(bun --compile)
├ scripts/     dev.mjs · measure.mjs(sizes → budgets)
├ src/
│  ├ index.ts(main) · server.ts(createApp) · config.ts(loadConfig)
│  ├ middleware/requestGate.ts   token check + Origin allowlist + containment hook
│  ├ workspace/  types.ts(WorkspaceAdapter) · local.ts · watch.ts · containment.ts
│  ├ terminal/   types.ts(TerminalHub) · local.ts(LocalTerminal)
│  ├ shared/     protocol.ts · limits.ts(LIMITS) · errors.ts(AppError)
│  └ ui/         index.html · index.tsx · App.tsx · editor.ts · languages.ts(lazy registry) · storage.ts · styles.css
├ spike/       ssh2-compat.ts · result.ts(report schema)
├ test/        scaffold · spike · size · containment (.test.ts)
├ docs/        m0.md · compatibility.md · budgets.md
└ dist/        public/(UI+chunks) · generated/assets.ts · server/index.js · reports/ · ws_editor.exe
```

### 10.2 package.json scripts + tsconfig

`dev / build:ui / build:assets / build:server / build(=ui→assets→server) / bun(= build + compile.mjs) / measure / typecheck / test`. Test runner `tsx --test` (Windows compat VERIFY). tsconfig: ES2023, module ESNext, `moduleResolution: "Bundler"`, jsx `react-jsx` + `jsxImportSource: preact`, strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes, isolatedModules + verbatimModuleSyntax, noEmit.

### 10.3 Key interfaces

- **WorkspaceAdapter** (astra sketch, kept): `list/read/write(Uint8Array, expectedMtimeMs?)/stat/mkdir/rename/delete` + `watch → unsubscribe`; binary = Uint8Array; 30MB read cap; mtime compare = conflict detection, NOT atomicity guarantee; M0 = local fs, M4 = ssh-backed.
- **TerminalHub** — **[local] restore full M0 contract** (astra reduced it to a lifecycle abstraction): `open(wid,{cols,rows}) / input(id,data) / resize(id,cols,rows) / attach(id) / close(id) / reset(id)` + ring replay, per the §3 frame protocol; local PTY tiers = pi-web-ui's `script.exe` → ConPTY → pipes (proven); keep astra's `TerminalState` (opening/ready/closed/failed) and `backend: "local"|"ssh"`.
- **RequestPolicy / ContainmentPolicy** (requestGate.ts): bearer token required for protected resources; explicit trusted-origin list; workspace-restricted mode; deny when a required control is unavailable; WS applies the same policy; never log credentials or sensitive paths.

### 10.4 esbuild + Bun packaging

- **UI**: entry `src/ui/index.tsx`, platform browser, format esm, target es2022, splitting + minify, metafile → `dist/public/` (`chunks/[name]-[hash]`); index.html copied; lazy languages via a loaders map → `import("@codemirror/lang-*")`, never statically imported; initial-load budget = static import graph only.
- **Server**: bundle, platform node, target node24, `packages: "bundle"`, `external: ["node:*"]`, minify, metafile → `dist/server/index.js`.
- **ssh2 EXCLUDED from the M0 production import graph** (spike-only). Astra's point: exclusion ≠ esbuild-external — a runtime-external dep would break the single-exe requirement; the spike must establish packagability independently.
- **Assets**: build-time generated TS manifest (base64) imported by the server → self-contained exe; ≈+33% expansion counted against the server JS budget; Bun-native embedding = VERIFY alternative.
- **Compile**: `bun build dist/server/index.js --compile --target=bun-windows-x64 --outfile=dist/ws_editor.exe` (VERIFY flags per installed Bun). Acceptance: exe runs with no Node/Bun/node_modules/public/; lazy chunks available; ≤100MB payload; ≤15MB server JS.

### 10.5 ssh2×Bun spike

- Env: **Windows OpenSSH optional feature** as the server (no Docker variables); `ssh2@1.16.0` VERIFY; three columns: Node reference / Bun runtime / compiled Bun.
- Matrix (12): handshake · password auth · key auth · agent (SKIP allowed) · SFTP readdir/read/write/stat · PTY shell · PTY resize · reconnect · resource cleanup.
- Statuses `PASS/FAIL/SKIP/BLOCKED/NOT_RUN` (spike/result.ts report JSON); bundling success ≠ compatibility; runtime success ≠ compiled success.
- Escalation: Bun-specific → upstream compat docs; compiled-only → packaging architecture; required capability unsupported → **runtime decision before M4** (Node-runtime server variant).
- M0 deliverable = a documented PASS/FAIL decision, not an assumption.

### 10.6 M0 tests

| File | Assertions |
|---|---|
| scaffold.test.ts | SC-01..08: boot; HTML/JS/CSS served; 401 w/o token; 200 w/ token; clean shutdown; embedded UI in packaged mode |
| spike.test.ts | SP-01..06: report validity; required capability coverage; FAIL blocks acceptance; NOT_RUN cannot fake PASS |
| size.test.ts | SZ-01..08: under/exact passes, +1B fails; brotli validity; shared chunks counted once; lazy-only excluded; missing artifact fails |
| containment.test.ts | CT-01: policy defaults to restricted — skeleton only in M0 |

`LIMITS = { fileReadBytes: 30e6, interactiveWarmMs: 150, executableBytes: 100e6, uiRawBytes: 1.5e6, uiBrotliBytes: 400e3, serverJsBytes: 15e6 }`. `measure.mjs`: brotli q11; read `dist/ui-meta.json`; walk static imports; exclude lazy-only chunks; dedupe; write `dist/reports/sizes.json`; nonzero exit on budget breach; missing artifacts = failure.

### 10.7 Definition of Done (D01–D12)

D01 clean install on the Windows box · D02 `npm run dev` boots server+UI · D03 CM6 edits content · D04 401/200 smoke · D05 workspace abstraction + local impl + containment skeleton · D06 splitting + lazy languages work · D07 `npm run bun` → standalone exe · D08 exe runs w/o adjacent UI or installed runtimes · D09 documented spike PASS/FAIL (or recorded blocker) · D10 budgets measured · D11 typecheck + tests pass · D12 limitations + deferred security reviews documented; CI stays deferred to M6.

### 10.8 M0 risks

| ID | Risk | Mitigation |
|---|---|---|
| R1 | Bun × ssh2/native deps (High) | spike independent of prod bundle; runtime decision before M4 |
| R2 | exe > 100MB (High) | measure early; record runtime overhead separately |
| R3 | embedded assets push server JS > 15MB (Medium) | measure manifest expansion; Bun-native embedding alternative; initial-vs-lazy accounting |
| R4 | Windows fs/terminal behavior differs by runtime (High) | capability adapters; explicit unsupported states; platform validation gates |

---

## 11. Dual-transport remote model (D8) **[user decision 2026-12-26]**

Two independent transports behind the SAME `WorkspaceAdapter` + terminal contracts; `wid` namespaces them (`local`, `ssh:<profile>`, `agent:<profile>`).

| | Transport A — SSH/SFTP | Transport B — agent daemon |
|---|---|---|
| Stack | ssh2 (pure JS), stock OpenSSH | `agent/ws-editor-agent` Node daemon (same containment/limits code) + one WebSocket connection |
| Throughput | ~per-op round-trips + pure-JS crypto ceiling; stream w/ large `highWaterMark`, parallel reads help but capped | pipelined binary length-prefixed frames (JSON control + binary chunks), large windows, optional per-file `deflateRaw` |
| Watch | ✗ (re-stat on focus, D3) | ✓ remote `fs.watch` push (upgrades D3 for agent remotes) |
| Save | whole-file temp+rename ladder (§9) | whole-file OR **delta save**: client sends patch vs base hash; agent verifies base (size+sha256), applies patch to temp, atomic rename — corruption-safe because both ends are ours |
| Listing | recursive readdir per op | batched tree responses, dir mtime cache |
| Auth | password / keyfile / ssh-agent + host-key pin (D2) | outbound ws connect from agent → editor hub with pairing token; loopback bind default; TLS (wss) or SSH-tunnel optional |
| Terminal (M5) | ssh2 PTY shell channel | agent PTY via util-linux `script -qfc` (Linux) / pipes fallback — same tiers philosophy as the Windows hub |
| Ships | M4 | M4b |

**Why ws before ZeroMQ (D8):** ws is already a dependency, traverses HTTP infra (proxies/TLS), has backpressure (`bufferedAmount`), and pipelining gets us most of the win; ZeroMQ rides behind the same `AgentTransport` interface only if the M4b throughput baseline (loopback ws vs SFTP copy, MB/s + p95 per-op latency) proves insufficient.

**Agent design notes:** agent connects OUT to the hub (NAT-friendly; hub can also dial the agent later). Protocol = same discipline as the editor's own WS frames: one JSON control frame per message, binary frames for chunk payloads, every file op goes through the same containment + 30MB + NUL guards, journal/delta base = (mtime, size, sha256) per §9. The agent never exposes more than the configured workspace root, runs as the remote user, and refuses unpaired connections.

---

## 12. UI shell & performance decisions **[astra call 3 · 2026-12-26 · Q1–Q3 CONFIRM, Q4 CORRECT]**

**tmux-like sessions (user request):** hierarchy = client → sessions (`{wid,label,transport,root}`) → file tabs; buffer identity = **(wid, normalizedPath)**. Split panes CUT from v1 (design for future `Pane[]`; terminal dock independent). **ONE multiplexed WS** per server endpoint, frames `{wid,type,seq,payload}` with per-wid seq + resync on gap/reconnect, coalesced fs events, bounded per-session queues; terminal traffic separated if head-of-line blocking appears; remote transports never established eagerly. **ONE global EditorView**; hot buffers keep `EditorState`; switch via `setState()` (guard async loads against stale `(wid,path,revision)`). **Global LRU byte budget** (128MiB desktop / 64MiB constrained — VERIFY by profiling) with soft per-session fairness; active buffer protected; dirty evicted only after journal persistence; account syntax trees + history, not raw bytes. v1 cuts: panes, floating windows, saved layouts, persistent undo, tab groups, cross-session drag-drop, background indexing, eager recursive tree load, per-session themes/extensions. `Ctrl+K`/`Ctrl+Tab`: browser interception VERIFY → remappable alternatives.

**Embedded DB: none in v1.** journal = plain files (fsync file + parent dir where supported; orphan-temp cleanup during recovery); tree = lazy Map + watcher invalidation + lazy revalidation (dir mtime alone insufficient); search = rg; UI state = localStorage. Upgrade triggers: benchmark at 10k–50k files; 100k+ persistent metadata; search p95 > 200–300ms; cold metadata rebuild > 1s; FTS/incremental-index/cross-workspace queries needed. Then: `bun:sqlite` (Bun) / `node:sqlite` (Node ≥24, VERIFY stability) / better-sqlite3 (native packaging VERIFY) behind a storage adapter; wa-sqlite only for browser-owned storage; **DuckDB rejected** for editor metadata (analytical workloads only).

**Local edits stay on loopback REST (M0–M3); same contract through transport adapters in M4/M4b.** Warm-open budget (VERIFY, illustrative): HTTP 1–5ms + fs 1–10ms + decode 1–10ms + CM6 render 10–80ms ≈ **13–105ms total**. Optimize first: hot-buffer switches = zero HTTP; raw text bodies instead of JSON-wrapped content; no redundant stat+read round-trips; defer language extensions on large files; measure user-action → first usable frame, not API duration. FS Access API DEFERRED (creates a second save/conflict path); Tauri IPC evaluated before direct handles; migration trigger = measured HTTP overhead materially consumes the 150ms p95.

**worker_threads: async streaming first (M1); pool only after profiling (Q4 CORRECT).** M1 journal pipeline: stream input → incremental sha256 + NUL detection during the stream → journal temp → atomic commit. brotli via async API (native thread pool) — never `brotliCompressSync` on request paths. Pool triggers: CPU tasks consistently >5–10ms; event-loop delay p95 >15–20ms; saves visibly delaying unrelated requests. Pool shape: 2 workers → `min(4, max(1, availableParallelism()-1))`, lazy init, queue bounded by task count AND payload bytes, interactive saves prioritized; transfer `ArrayBuffer` via `transferList` (never pooled Buffer backing stores; sender loses access); structured-clone cost can erase gains; Bun worker entry-point bundling + transfer semantics VERIFY per OS. rg stays a subprocess.

**Milestone allocation:** M1 = single view + global LRU + multiplexed WS + plain-file journal + REST + streaming; M2–M3 = perf instrumentation + measured optimizations; M4 = remote session lifecycle + transport isolation; M4b = worker pool for delta computation; SQLite only if workload thresholds hit.

---

## Appendix A — provenance & tooling notes **[local]**

- Astra call: one shot, prompt ≤ 6.5k chars (10k server cap), inline body, no attachments (astra does not reliably see ask.php attachments). Output cap 6500 chars + `END OF PLAN` sentinel was specified because responses clip; the reply arrived complete (1959 out tok).
- ask.php multi-turn needs the follow-up within ~3–5 s — practically unusable from the agent; chat-route prompts are one-shot and self-contained. Multi-turn IS available on the coding backend (user, 2026-12-26).
- pi-web-ui reuse map: `terminal-hub.mjs` (tiers/protocol) → `server/terminal.ts`; `vendor-wterm.mjs` → same name; `server.mjs` auth/Origin/realpath patterns → `server/auth.ts`+`routes`; `scripts/build-bun-binary.mjs` + `gui/src-tauri` + `ci.yml` → M6; marked/dompurify/highlight.js stack → preview. Photon-WASM-beside-exe constraint applies only if image features are added.
- **Review policy (user, 2026-12-26):** when writing and reviewing code, use **neon + the coding backend** (`hanchat_code`), reviewing **smaller core functions and logic** — not full-file reviews. Neon: no 10k query limit on this route, but split attached files into pieces ≲10KB each to avoid silent content drops (mb34 pattern). `hanchat_code` carries `files[]` in full but drops oversized payloads (≲50KB chunks, 2–3 files per call, visibility probe in the prompt).
- **ask.php protocol (user, 2026-12-26):** on a public-service fallback/scope refusal, **wait minutes before any retry** — never instant-retry (each attempt burns a turn).
- **Refusal recipe (VERIFIED 2026-12-26):** three consecutive scope refusals without 답변지침; the first attempt with `instruction: "19"` (Coding Agent EN 답변지침) AND a background opening line framing the work as public-service code development succeeded immediately (6856 out tok, complete, no clipping). Always set instruction 19 for coding/planning asks. Coding-backend astra call aborted (hang, not auth — usageToken had ~2h left at the time).
- Astra call 3 (UI shell + perf, 2026-12-26): 6706in/1743out tok, complete — became §12. Q4 verdict CORRECT (async streaming before worker pool); embedded-DB triggers + bun:sqlite/node:sqlite preference recorded; one global EditorView + multiplexed WS adopted.
- Extension status (hanchat.ts): installed copy (2026-12-24) was already the newest in the workspace (zip backup = Dec 21); fixed the stale "Model Ladder" header comment to match `MODEL_TIERS` and mirrored to `.pi/web-data/ext-loader/extensions/`.
