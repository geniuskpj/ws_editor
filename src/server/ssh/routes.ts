/** M4(6) SSH connection routes: connect (host-key verify + auth), state, close.
 *  All under /api/ssh/* (requestGate-protected). Credentials stay memory-only
 *  (ConnectionManager) — the routes never log them. */
import { AppError } from "../../shared/errors";
import { log } from "../../shared/log";
import { ConnectionManager, ConnectError } from "./manager";
import type { KnownHosts, HostKeyChangedError } from "./knownHosts";

export interface SshRoutesDeps {
  manager: ConnectionManager;
  knownHosts: KnownHosts;
}

const CONNECT_TIMEOUT_LABEL = "connection failed (timeout/unreachable/auth)";

export function attachSshRoutes(
  app: { get: (p: string, h: unknown) => void; post: (p: string, h: unknown) => void; delete: (p: string, h: unknown) => void },
  deps: SshRoutesDeps,
): void {
  const { manager, knownHosts } = deps;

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
      await manager.connect(wid, { host, port, user, auth });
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
    return c.json({ closed: true, wid });
  });
}
