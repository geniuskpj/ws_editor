/** Entry point (plan.md §9.1/§10.1): config -> app -> @hono/node-server,
 *  /api/ws/fs-events upgrade handling, graceful shutdown. */
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { loadConfig } from "./config";
import { createApp } from "./server";
import { initLog, log } from "./shared/log";
import { buildAllowlist } from "./middleware/requestGate";
import { isLoopbackHost, originAllowed, parseOrigin } from "./shared/net";
import { LOCAL_WID, type FsClientFrame, type FsServerFrame } from "./shared/protocol";

function main(): void {
  const cfg = loadConfig();
  initLog(process.env.WSEDIT_LOG_DIR, process.env.WSEDIT_DEBUG === "1" || cfg.dev);
  const { app, workspace } = createApp(cfg);

  const server = serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host }, (info: AddressInfo) => {
    const tokenNote = cfg.tokenGenerated ? cfg.token : "(from WSEDIT_TOKEN)";
    log.info(`http://${cfg.host}:${info.port}/  workspace=${cfg.workspaceRoot}`);
    log.info(`token=${tokenNote}${cfg.tokenGenerated ? "  (generated, loopback-only)" : ""}`);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 + 4096 });

  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/ws/fs-events") {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (!originPermittedWs(origin)) {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get("token");
    if (token === null || token !== cfg.token) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client: WebSocket) => {
      let unsubscribe: (() => void) | null = null;
      client.on("message", (data: unknown) => {
        let frame: FsClientFrame;
        try {
          frame = JSON.parse(String(data)) as FsClientFrame;
        } catch {
          return;
        }
        if (frame.t !== "subscribe" || frame.wid !== LOCAL_WID) return;
        if (unsubscribe !== null) return; // one subscription per socket (M0)
        void workspace
          .watch(".", (e) => {
            const out: FsServerFrame = {
              t: "change",
              wid: LOCAL_WID,
              path: e.filename ?? "",
              kind: e.kind,
            };
            if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(out));
          })
          .then((unsub) => {
            unsubscribe = unsub;
          })
          .catch(() => {
            client.close();
          });
      });
      client.on("close", () => {
        unsubscribe?.();
        unsubscribe = null;
      });
    });
  });

  function originPermittedWs(origin: string | undefined): boolean {
    if (origin === undefined) return true;
    const parsed = parseOrigin(origin);
    if (parsed !== null && isLoopbackHost(parsed.host)) return true;
    if (parsed === null) return false;
    // Host header is NOT trusted (DNS-rebinding self-allowlist, neon G1-1)
    return originAllowed(buildAllowlist(cfg.originExtra), origin);
  }

  const shutdown = (): void => {
    log.info("shutting down");
    workspace.dispose();
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
