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

  const server = serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host }, (info: AddressInfo) => {
    const tokenNote = cfg.tokenGenerated ? cfg.token : "(from WSEDIT_TOKEN)";
    log.info(`http://${cfg.host}:${info.port}/  workspace=${cfg.workspaceRoot}`);
    log.info(`token=${tokenNote}${cfg.tokenGenerated ? "  (generated, loopback-only)" : ""}`);
  });

  const hub = attachEventsHub(server, workspace, { token: cfg.token, originExtra: cfg.originExtra });

  // (planm2 D5) terminal: loopback binds only; probe the bridge, mount routes
  let terminalHub: LocalTerminal | null = null;
  if (isLoopbackHost(cfg.host)) {
    const bash = bashCandidates()[0] ?? null;
    const probe = await pickBridge(bash);
    if (probe.bridge !== null && bash !== null) {
      terminalHub = new LocalTerminal({ bridge: probe.bridge, bashPath: bash, workspaceRoot: cfg.workspaceRoot });
      attachTerminalRoutes(server, app, terminalHub, {
        token: cfg.token,
        originExtra: cfg.originExtra,
        host: cfg.host,
      });
      log.info(`[terminal] ready: ${probe.bridge.label}`);
    } else {
      log.info(`[terminal] unavailable: ${probe.notes.join(" | ") || "no bridge proven"}`);
    }
  } else {
    log.info("[terminal] disabled (non-loopback bind)");
  }

  const shutdown = (): void => {
    log.info("shutting down");
    workspace.dispose();
    hub.close();
    void terminalHub?.dispose(); // kill session trees before exit
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
