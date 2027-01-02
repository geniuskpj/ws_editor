/** Entry point (plan.md §10.1): config -> app -> @hono/node-server,
 *  multiplexed /api/ws/events hub, terminal hub (M2), graceful shutdown. */
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { loadConfig } from "./config";
import { createApp } from "./server";
import { attachEventsHub } from "./hub/events";
import { attachTerminalRoutes } from "./terminal/routes";
import { attachSshRoutes } from "./server/ssh/routes";
import { ConnectionManager } from "./server/ssh/manager";
import { KnownHosts } from "./server/ssh/knownHosts";
import path from "node:path";
import { LocalTerminal } from "./terminal/local";
import { bashCandidates, pickBridge } from "./terminal/probe";
import { isLoopbackHost } from "./shared/net";
import { initLog, log } from "./shared/log";

async function main(): Promise<void> {
  const cfg = loadConfig();
  initLog(process.env.WSEDIT_LOG_DIR, process.env.WSEDIT_DEBUG === "1" || cfg.dev);
  const { app, workspace, workspaceRouter } = createApp(cfg);
  // (merge-gate F1) main-scope handle — the shutdown path disposes SSH too
  const sshHolder: { manager: ConnectionManager | null } = { manager: null }; // (merge-gate F1) shutdown disposes it

  // (neon-index #3) probe + hub + signal handlers BEFORE serve() — the old
  // order listened first, so early terminal clients/signals hit a half-wired
  // server
  let terminalHub: LocalTerminal | null = null;
  if (isLoopbackHost(cfg.host)) {
    const bash = bashCandidates()[0] ?? null;
    // (pi-web-ui pattern) the GUI sets WSEDIT_TERM_BRIDGE=pipes: the pty probe
    // HANGS in the GUI-spawned context (no console for script.exe/conhost) -
    // the pipes tier needs no probe at all
    if (process.env.WSEDIT_TERM_BRIDGE === "pipes") {
      terminalHub = new LocalTerminal({
        bridge: { kind: "pipes", exe: bash ?? "bash", label: "pipes" },
        bashPath: bash ?? "bash",
        workspaceRoot: cfg.workspaceRoot,
      });
      log.info("[terminal] ready: pipes tier (GUI mode, no probe)");
    } else {
      log.info("[terminal] probing bridges (up to 8s per candidate)...");
      const probe = await pickBridge(bash);
      if (probe.bridge !== null && bash !== null) {
        terminalHub = new LocalTerminal({ bridge: probe.bridge, bashPath: bash, workspaceRoot: cfg.workspaceRoot });
        log.info(`[terminal] ready: ${probe.bridge.label}`);
      } else {
        log.info(`[terminal] unavailable: ${probe.notes.join(" | ") || "no bridge proven"}`);
      }
    }
  } else {
    log.info("[terminal] disabled (non-loopback bind)");
  }

  const server = serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host }, (info: AddressInfo) => {
    // (E7 follow-up) print the token unless the user set WSEDIT_TOKEN themselves
    const tokenNote = cfg.tokenGenerated || cfg.tokenPersisted ? cfg.token : "(from WSEDIT_TOKEN)";
    log.info(`http://${cfg.host}:${info.port}/  workspace=${cfg.workspaceRoot}`);
    log.info(`token=${tokenNote}${cfg.tokenGenerated ? "  (generated, stable across restarts)" : cfg.tokenPersisted ? "  (persisted, stable across restarts)" : ""}`);
  });

  const hub = attachEventsHub(server, workspace, { token: cfg.token, originExtra: cfg.originExtra });
  if (terminalHub !== null) {
    attachTerminalRoutes(server, app, terminalHub, {
      token: cfg.token,
      originExtra: cfg.originExtra,
      host: cfg.host,
    });
    // (M4(6)) SSH connection routes — same loopback gate as the terminal; the
    // knownHosts store lives beside the token in the server data dir
    const knownHosts = new KnownHosts(path.resolve(process.cwd(), "data", "known-hosts.json"));
    const sshManager = new ConnectionManager({ verifyHostKey: knownHosts });
    attachSshRoutes(app, { manager: sshManager, knownHosts, workspaceRouter });
    log.info("[ssh] connection routes ready");
    void knownHosts.load().catch((err: unknown) => {
      log.warn(`[ssh] known-hosts load failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // (neon-index #2) idempotent shutdown: session trees KILLED before exit,
  // hub/workspace torn down, server closed last — repeated signals are no-ops.
  // (user bug: node lingers in ps after Ctrl+C) the hard-exit watchdog is
  // scheduled BEFORE any await — the old code reached setTimeout only after
  // dispose() resolved, so a hung dispose meant NO exit was ever scheduled and
  // the listening server kept the event loop alive forever.
  let shuttingDown = false;
  const shutdown = (why: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`shutting down (${why})`);
    setTimeout(() => process.exit(0), 2500).unref(); // unconditional watchdog
    void (async () => {
      // (merge-gate F1) each step isolated - one failing dispose must not
      // skip the rest (ssh sessions outliving shutdown was the finding)
      const steps: Array<[string, () => Promise<void> | void]> = [
        ["terminal", () => terminalHub?.dispose()],
        ["ssh", () => { void sshHolder.manager?.dispose(); }],
        ["workspace", () => workspace.dispose()],
        ["events", () => hub.close()],
      ];
      for (const [name, fn] of steps) {
        try {
          await fn();
        } catch (err) {
          log.warn(`[shutdown] ${name} dispose failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      server.close(() => process.exit(0));
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // (user bug) msys/git-bash console close or window kill delivers NO signal
  // to this child — the wrapper dies, stdin's pipe breaks, and we used to
  // linger. Arm the stdin guard ONLY for a real interactive TTY: background
  // jobs (stdin=/dev/null) and detached starts (no stdin) hit instant EOF and
  // must NOT trigger a shutdown — verified false positive in smoke.
  if (process.stdin && process.stdin.isTTY) {
    const onStdinGone = (): void => shutdown("stdin-closed");
    process.stdin.once("end", onStdinGone);
    process.stdin.once("close", onStdinGone);
    process.stdin.resume(); // flow mode so 'end'/'close' can actually fire
  }
}

// (neon-index #1) an unhandled main rejection left a half-wired server running
void main().catch((err: unknown) => {
  log.error(`startup failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
