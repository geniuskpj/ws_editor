/** Entry point (plan.md §10.1): config -> app -> @hono/node-server,
 *  multiplexed /api/ws/events hub, terminal hub (M2), graceful shutdown. */
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { loadConfig } from "./config";
import { createApp } from "./server";
import { attachEventsHub } from "./hub/events";
import { attachTerminalRoutes } from "./terminal/routes";
import { LocalTerminal } from "./terminal/local";
import { bashCandidates, pickBridge } from "./terminal/probe";
import { isLoopbackHost } from "./shared/net";
import { initLog, log } from "./shared/log";

async function main(): Promise<void> {
  const cfg = loadConfig();
  initLog(process.env.WSEDIT_LOG_DIR, process.env.WSEDIT_DEBUG === "1" || cfg.dev);
  const { app, workspace } = createApp(cfg);

  // (neon-index #3) probe + hub + signal handlers BEFORE serve() — the old
  // order listened first, so early terminal clients/signals hit a half-wired
  // server
  let terminalHub: LocalTerminal | null = null;
  if (isLoopbackHost(cfg.host)) {
    const bash = bashCandidates()[0] ?? null;
    const probe = await pickBridge(bash);
    if (probe.bridge !== null && bash !== null) {
      terminalHub = new LocalTerminal({ bridge: probe.bridge, bashPath: bash, workspaceRoot: cfg.workspaceRoot });
      log.info(`[terminal] ready: ${probe.bridge.label}`);
    } else {
      log.info(`[terminal] unavailable: ${probe.notes.join(" | ") || "no bridge proven"}`);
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
  }

  // (neon-index #2) idempotent shutdown: session trees KILLED before exit,
  // hub/workspace torn down, server closed last — repeated signals are no-ops
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down");
    void (async () => {
      await terminalHub?.dispose(); // kill session trees FIRST
      workspace.dispose();
      hub.close();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    })();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// (neon-index #1) an unhandled main rejection left a half-wired server running
void main().catch((err: unknown) => {
  log.error(`startup failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
