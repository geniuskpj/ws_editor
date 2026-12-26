/** Entry point (plan.md §10.1): config -> app -> @hono/node-server,
 *  multiplexed /api/ws/events hub, graceful shutdown. */
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { loadConfig } from "./config";
import { createApp } from "./server";
import { attachEventsHub } from "./hub/events";
import { initLog, log } from "./shared/log";

function main(): void {
  const cfg = loadConfig();
  initLog(process.env.WSEDIT_LOG_DIR, process.env.WSEDIT_DEBUG === "1" || cfg.dev);
  const { app, workspace } = createApp(cfg);

  const server = serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host }, (info: AddressInfo) => {
    const tokenNote = cfg.tokenGenerated ? cfg.token : "(from WSEDIT_TOKEN)";
    log.info(`http://${cfg.host}:${info.port}/  workspace=${cfg.workspaceRoot}`);
    log.info(`token=${tokenNote}${cfg.tokenGenerated ? "  (generated, loopback-only)" : ""}`);
  });

  const hub = attachEventsHub(server, workspace, { token: cfg.token, originExtra: cfg.originExtra });

  const shutdown = (): void => {
    log.info("shutting down");
    workspace.dispose();
    hub.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
