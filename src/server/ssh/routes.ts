/** M4(6) SSH connection routes: connect (host-key verify + auth), state, close.
 *  All under /api/ssh/* (requestGate-protected). Credentials stay memory-only
 *  (ConnectionManager) — the routes never log them. */
import { AppError } from "../../shared/errors";
import { log } from "../../shared/log";
import { ConnectionManager, ConnectError } from "./manager";
import { SftpWorkspaceAdapter } from "./adapter";
import type { WorkspaceRouter } from "./workspaceRouter";
import type { KnownHosts, HostKeyChangedError } from "./knownHosts";

export interface SshRoutesDeps {
  manager: ConnectionManager;
  knownHosts: KnownHosts;
  /** (M4(7)) successful connects register their wid→adapter mapping here */
  workspaceRouter: WorkspaceRouter;
}

const CONNECT_TIMEOUT_LABEL = "connection failed (timeout/unreachable/auth)";

/** (astra wiring#3) per-wid connection generations - an adapter whose
 *  generation was replaced refuses to serve (no silent channel reuse) */
const generationRegistry = new Map<string, symbol>();

export function attachSshRoutes(
  app: { get: (p: string, h: unknown) => void; post: (p: string, h: unknown) => void; delete: (p: string, h: unknown) => void },
  deps: SshRoutesDeps,
): void {
  const { manager, knownHosts, workspaceRouter } = deps;
  // (merge-gate F4) per-app-instance generations — a module-global map leaked
  // across app instances and was never cleared on shutdown
  const generationRegistry = new Map<string, symbol>();

  app.post("/api/ssh/connect", async (c: { req: { json: () => Promise<unknown> }; json: (v: unknown, status?: number) => Response }) => {
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as {
      wid?: unknown; host?: unknown; port?: unknown; user?: unknown;
      auth?: { kind?: unknown; password?: unknown; keyPath?: unknown; passphrase?: unknown };
      approveFingerprint?: unknown; alg?: unknown;
    };
    const wid = typeof body.wid === "string" && body.wid !== "" ? body.wid : null;
    const host = typeof body.host === "string" && body.host !== "" ? body.host : null;
    const user = typeof body.user === "string" && body.user !== "" ? body.user : null;
    const port = typeof body.port === "number" && Number.isInteger(body.port) ? body.port : 22;
    if (!wid || !host || !user) throw AppError.badRequest("wid, host, user are required");

    // (M4(3)) the two-step host-key flow: the client may pass the fingerprint it
    // approves (from the first-use/changed dialog) — pinned BEFORE connect
    if (typeof body.approveFingerprint === "string" && typeof body.alg === "string") {
      const existing = await knownHosts.get(host, port);
      const landed = await knownHosts.approve(host, port, body.approveFingerprint, body.alg, existing);
      if (!landed) throw AppError.conflict("host key changed while approving — reload and review again");
      log.info(`[ssh] host key pinned: ${host}:${port}`);
    }

    // auth validation (never logged)
    const a = body.auth ?? {};
    // discriminated per-branch construction (EOPT-safe)
    const auth =
      a.kind === "password" && typeof a.password === "string" && a.password !== ""
        ? { kind: "password" as const, password: a.password }
        : a.kind === "key" && typeof a.keyPath === "string" && a.keyPath !== ""
          ? {
              kind: "key" as const,
              keyPath: a.keyPath,
              ...(typeof a.passphrase === "string" ? { passphrase: a.passphrase } : {}),
            }
          : a.kind === "agent"
            ? { kind: "agent" as const }
            : null;
    if (auth === null) throw AppError.badRequest("auth must be {kind: password|key|agent, ...}");

    try {
      // (astra wiring#1) a LIVE wid is refused (409) - close it first via
      // DELETE; silent overwrite let a second connect hijack the routing
      if (manager.info(wid) !== null && manager.info(wid)?.state === "ready") {
        throw new ConnectError("limit", "wid already connected - close it first");
      }
      await manager.connect(wid, { host, port, user, auth });
      // (M4(7)) wid-adapter registration - the fs routes route through it
      if (manager.sftp(wid) === null) {
        // (astra wiring#6) the connection is useless without sftp - clean up
        await manager.close(wid);
        throw new ConnectError("unreachable", "sftp channel unavailable after connect");
      }
      // (astra wiring#3) the adapter captures THIS registration's generation:
      // after unregister/close, its getSftp throws instead of silently using
      // a reconnect's channel
      const generation = Symbol("ssh-conn");
      generationRegistry.set(wid, generation);
      workspaceRouter.register(wid, {
        hostId: `${user}@${host}:${port}`,
        adapter: new SftpWorkspaceAdapter({
          getSftp: async () => {
            if (generationRegistry.get(wid) !== generation) {
              throw new ConnectError("closed", "connection replaced or closed");
            }
            const s = manager.sftp(wid);
            if (s === null) throw new ConnectError("closed", "connection lost");
            return s;
          },
          hostId: `${user}@${host}:${port}`,
        }),
      });
      return c.json({ connected: true, wid });
    } catch (err) {
      if (err instanceof ConnectError) {
        // (M4(6)) ConnectError carries code only — the HTTP mapping lives here
        const httpMap: Record<string, number> = {
          timeout: 504,
          auth: 401,
          "hostkey-changed": 409,
          "hostkey-first-use": 409,
          unreachable: 502,
          limit: 429,
          closed: 409,
        };
        const status = httpMap[err.code] ?? 502;
        const message = err.code === "unreachable" ? CONNECT_TIMEOUT_LABEL : err.message;
        return c.json({ error: err.code, message }, status);
      }
      throw err;
    }
  });

  app.get("/api/ssh/sessions", (c: { json: (v: unknown) => Response }) => {
    return c.json({ sessions: manager.list() });
  });

  app.delete("/api/ssh/sessions/:wid", async (c: { req: { param: (k: string) => string }; json: (v: unknown) => Response }) => {
    const wid = c.req.param("wid");
    await manager.close(wid);
    workspaceRouter.unregister(wid);
    return c.json({ closed: true, wid });
  });
}
