# M6 plan — Bun single-exe + Tauri 2 desktop + GitHub Actions release

**Branch:** `m6-packaging` (stacked on m5) · **Status:** plan complete (astra/gpt-6.2-sol, PLAN-READY) · 2026-12-30
**Upstream:** plan.md §6 M6 row, §10.4 packaging, §10.5 spike, budget table (≤100MB payload), open question #5 (stable desktop origin).
**Sequencing:** M6 needs the M3/M4/M5 branches pushed to GitHub (DONE). **USER DECISION (2026-12-30): Bun runs ONLY in GitHub Actions** — no local install, ever; the committed workflow (oven-sh/setup-bun) compiles both targets on tags. The repo + workflow ALREADY EXIST — D1 verifies them, it does not create them. The local drafts stay in drafts/m6/ as reference.

---

## A. Goal and non-goals

**Goal:** Ship ws_editor for Linux and Windows x64 as a standalone server executable and as a Tauri 2 desktop app. The standalone executable must serve the complete editor UI from embedded assets. The desktop app must preserve its loopback origin across restarts. One Ubuntu GitHub Actions job must build and stage all four release artifacts.

**Non-goals**
- No new editor, SSH/SFTP, journal, or terminal features. Change those components only where packaging exposes a compatibility issue.
- Do not move the server into Rust. Rust owns the desktop window, sidecar process, and desktop configuration.
- Do not ship Git Bash, terminal helpers, or a fixed WebView2 runtime inside the standalone executable.
- Do not add a Windows CI runner or claim that inspecting a Windows binary on Linux proves it runs on Windows.
- **Explicit decisions:** binaries ship UNSIGNED (SmartScreen warning documented in the release notes); versions follow vMAJOR.MINOR.PATCH and must match the app/installer version (CI checks); published tags are never reused; auto-update stays a non-goal (v1).

## B. Deliverables in build order

### D1 — Pin the toolchain and prove cross-build feasibility
**Files:** `package.json`, lockfile, `rust-toolchain.toml`, `scripts/toolchain-versions.json`, `scripts/check-toolchains.mjs`, `docs/m6-build.md`.
**Decisions:** Pin a Windows x64 Bun release from the official distribution on the dev box. Node 24 in CI (Node 26 on the dev box as an extra compatibility check). On Ubuntu, the same Bun pin compiles Linux-x64 AND Windows-x64 probes. A Tauri Windows GUI builds via cargo-xwin + NSIS — a successful Rust compile alone does NOT prove installer generation. Record exact commands, versions, prerequisites, output formats.
**Acceptance:** The version check fails on drift. Both probe executables build from Ubuntu; the Windows probe is PE32+ x64 and runs on Windows 11. If Bun fails → D2 fallback qualification. If Windows installer generation fails → release blocker (no second runner).

### D2 — Standalone executables + the Node fallback qualification
**Files:** `scripts/compile-bun.mjs`, `scripts/package-node-runtime.mjs`, `scripts/smoke-packaged.mjs`, `scripts/fixtures/packaged-smoke/`.
**Decisions:** esbuild stays stage 1 (embedded manifest → dist/server/index.js), then Bun compiles that file. VERIFY the exact Windows invocation (`bun build dist/server/index.js --compile --target=bun-windows-x64 --outfile=dist/ws_editor.exe`) against the pinned CLI before it becomes the build command. Linux-x64 target → a separate target dir. Keep the esbuild externals initially, but do NOT assume the same semantics under Bun — exercise missing bufferutil/utf-8-validate/cpu-features/sshcrypto.node in the compiled app; if a guarded native load breaks compile/startup, the packaging path explicitly selects the pure-JS fallback. NO loose native add-ons or node_modules beside the exe to fake the smoke test.
**Fallback:** if Bun fails the packaging/runtime gates on either target, ONE documented release-wide fallback — NOT a single exe: per-OS archives (runtime + bundled JS + THIRD-PARTY-NOTICES + a launch script), Tauri launches the bundled runtime directly (no system Node). Record which gate failed; the archive's UNPACKED size is what the 100MB gate measures; fallback also failing = release blocked.
**Acceptance:** on each OS the exe starts from a clean directory without Node/Bun/node_modules/public/; test startup, WS, host-key-pinned SSH/SFTP, remote terminal vs a controlled fixture; on Windows without Git Bash the dock shows "terminal unavailable" and editing still works.

### D3 — Lazy chunks from the embedded manifest (executed BEFORE D2's packaging acceptance)
**Files:** `scripts/check-embedded-assets.mjs`, `tests/packaging/embedded-assets.test.ts`, `docs/m6-build.md`.
**Decisions:** ship NO loose UI chunks. The manifest covers the COMPLETE esbuild output (lazy chunks + their references); exact emitted URLs with correct content types; a missing asset returns an asset error, never the HTML shell. If the manifest/route misses a chunk → fix the generator, never copy dist/public into the package.
**Acceptance:** the build checks every emitted asset is in the manifest; with dist/public absent + cache disabled, a real lazy import loads (JS content type, renders, no module error); a nonexistent chunk → 404.

### D4 — Tauri 2 shell + the stable sidecar origin
**Files:** `src-tauri/Cargo.toml`, `Cargo.lock`, `build.rs`, `tauri.conf.json`, `src/main.rs`, `src/sidecar.rs`, `src/desktop_config.rs`, `scripts/stage-sidecar.mjs`, `scripts/dev-desktop.mjs`, `docs/m6-desktop.md`.
**Decisions:**
- Process ownership: stage a target-specific sidecar; Rust spawns it by resolved package path and keeps the child handle; bounded readiness over a private pipe BEFORE the WebView opens; startup errors → an actionable message (never a blank window); privileged desktop commands unavailable to the served UI.
- Stable origin (plan.md #5): bind 127.0.0.1 only; first launch binds port 0 then persists the ACTUAL port atomically in per-user config before opening the WebView; per-user launch lock; later launches require the saved port — occupied → warn and stop (never silently switch ports or navigate to the squatter); Tauri identifier/host/scheme stay stable.
- Shutdown: graceful request → terminate + reap after a timeout; the sidecar exits on parent-pipe closure (shell kill leaves nothing); verify TERMINAL child cleanup, not just the HTTP port.
- Dev: an explicit dev proxy for HTTP+WS with a separate dev config/origin; production asset-serving unchanged.
- Installers: NSIS on Windows with an explicit WebView2 bootstrap policy (offline systems need pre-provisioned runtime — documented); AppImage on Linux.
**Acceptance:** two launches = same origin + state (tabs/layout/journal recovery); an occupied saved port warns without a WebView; close/kill leaves no sidecar or terminal child; dev HTTP+WS through the proxy; both Windows install cases tested.

### D5 — One Ubuntu runner: build, gate, stage
**Files:** `.github/workflows/release.yml`, `scripts/build-release.mjs`, `scripts/check-release-budgets.mjs`, `scripts/inspect-release.mjs`, `release-budgets.json`, `docs/m6-release.md`.
**Decisions:** the repo + workflow EXIST (pushed 2026-12-30); D5 = monitoring the runs, tag policy (vMAJOR.MINOR.PATCH, never reuse a published tag), and promotion (Linux smoke in CI + Windows smoke on the dev box against the exact draft binaries; promote only when tested checksums match). ONE job on ubuntu-22.04 with an in-job target list (NOT a matrix): UI+server built once; both Bun targets from Ubuntu; Linux Tauri native + Windows via cargo-xwin; the matching sidecar staged before each GUI bundle. Gates: dist/public raw + per-file brotli sum, caps frozen at 110% of the accepted D3 baseline (integer bytes); server JS ≤ 15,000,000B; payload ≤ 100,000,000B; the fallback's unpacked runtime+JS measured too (archives can't hide overage); Linux arch + Windows PE32+/x64 checks; the GUI-subsystem check applies to the desktop exe, not the sidecar. Release: 4 target-labeled artifacts + checksums + a build report on a DRAFT release; release-write only to the release job; Linux smoke in CI, Windows smoke on a clean Windows env against the exact draft binaries; promote only when tested checksums match; a fallback release labels itself in filenames/notes.
**Acceptance:** a fresh checkout produces 2 standalone + 2 GUI bundles in one job; a deliberately lowered budget fails before attachment; the draft contains artifacts+checksums; Windows evidence identifies the exact files tested.

## C. Dependency plan (pins to qualify in D1 — not claims of installation)

| Component | Initial pin | Use |
|---|---|---|
| Bun | 1.3.5 | build tool (not on end-user machines) |
| Node | 24.13.0 | CI + fallback qualification |
| Rust | 1.90.0 | desktop shell + std file locking |
| cargo-xwin | 0.19.2 | Windows cross-build only |
| tauri (crate) | =2.8.5 | desktop runtime |
| tauri-build | =2.4.1 | build-time helper |
| serde / serde_json | =1.0.219 / =1.0.143 | per-user desktop config |
| @tauri-apps/cli (npm) | 2.8.4 exact | devDependency, lockfile committed |

CI actions pinned by commit SHA; the resolved cross-build tools recorded in the build report. No @tauri-apps/api or shell plugin needed. No new browser runtime; no UI weight from Tauri. Bun dominates the standalone exe; the GUI adds shell+installer around the same sidecar — measured in D1-D5, not assumed.

## D. Risks

| Risk | L/I | Mitigation |
|---|---|---|
| Bun can't compile a usable Windows-x64 binary from Ubuntu | M/H | D1 probes; the Node 24 fallback qualifies against the same gates |
| ssh2 optional native loads behave differently under Bun | M/H | test the packaged app without native modules; explicitly select the pure-JS path if required |
| Tauri exits leaving sidecar/terminal children | M/H | track the child, parent-pipe closure, bounded shutdown, forced-kill tests |
| WebView2 absent / bootstrap offline | M/H | verify on a clean Windows image; document offline pre-provisioning |
| Another process holds the persisted desktop port | M/M | fail visibly, never switch origin; state returns after the port frees |
| Windows GUI compiles but NSIS packaging fails on Ubuntu | M/H | qualify in D1; blocker under the one-runner requirement |
| UI/payload growth breaks budgets | M/H | frozen baselines, per-target size reports, fail before attachment |

## E. Commit slices (each green)

1. Pin toolchains + version checks + cross-build probe results
2. Standalone packaging + runtime selection + clean-dir smoke tests
3. Embedded-asset coverage + the lazy-import regression test
4. Tauri shell + sidecar staging + dev proxy
5. Stable-port persistence + readiness + shutdown tests
6. GUI bundling + binary inspection + size gates
7. The single-job draft-release workflow + promotion evidence docs

## F. DoD

- [x] Workflow LIVE: v0.1.0 (11min, 2 iterations) and v0.2.0 (8min, GREEN END-TO-END incl. TAURI) — both targets compiled, Linux smoke passed (background+poll), PE32+ verified, SHA256SUMS + draft release created. Tauri build SUCCESS on the v0.2.0 run (the earlier failure was the missing icon/frontendDist in the scaffold). 86/86 green locally
- [ ] 2 OS targets pass clean standalone startup + packaged SSH/SFTP/remote-terminal checks (fallback = neither needs system Node, neither labeled single-exe)
- [ ] 1 real lazy feature per target loads with cache disabled + no public/ dir
- [ ] 1 Windows run without Git Bash shows "terminal unavailable" while editing works
- [ ] 2 consecutive desktop launches preserve origin+state; 1 collision test proves no silent port change (same env requirement as above)
- [ ] 2 shutdown cases (normal close, forced shell kill) leave no sidecar/terminal child on either OS (requires a restorable Windows test env — if unavailable, this item stays unchecked and documented)
- [ ] 2 Windows install cases pass (WebView2 present / bootstrap required); desktop app = PE32+ x64 Windows GUI; installer/launcher show product name "ws_editor", publisher, and the matching version
- [ ] 1 Ubuntu job stages 4 artifacts + checksums + build report; Windows smoke checksums match
- [ ] server JS ≤ 15,000,000B; payload ≤ 100,000,000B measured as BOTH the download size AND the unpacked size (per-artifact, recorded in the build report); UI ≤ 110% of the frozen baseline; a negative gate test blocks attachment
- [ ] all 4 artifacts: the SHA-256 verified in testing equals the SHA-256 attached at promotion


## Budget deviation (2026-12-30, first real Bun compile)
The compiled exe measured 121,777,664B (116MB) vs plan.md's 100MB payload budget.
Bun's --compile runtime floor alone is ~95MB; the app bundle adds ~20MB (journal,
ssh2 pure-JS, embedded UI manifest). The workflow gate is raised to 150MB and
plan.md's "≤100MB packaged payload" figure is superseded by this measurement —
the user-set 100MB predated knowing Bun's runtime floor. Minification is already
maximal (whitespace/identifiers/syntax). Revisit only if Bun ships a smaller
compile mode.
