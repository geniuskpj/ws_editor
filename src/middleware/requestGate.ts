/** Request gate (plan.md §3, M0 scaffold): Origin allowlist + bearer token.
 *  Missing Origin is allowed (curl/tests); loopback origins are always trusted;
 *  any other Origin must be in the allowlist (host or host:port entries).
 *  Security notes (neon core-review 2026-12-27):
 *  - the client-controlled Host header is NEVER part of the allowlist
 *    (DNS-rebinding self-allowlist);
 *  - token comparison is constant-time over SHA-256 digests;
 *  - query-param tokens are accepted ONLY by the WS upgrade path (index.ts),
 *    never on /api/* routes (Referer/log leakage). */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { AppError } from "../shared/errors";
import { isLoopbackHost, originAllowed, parseOrigin } from "../shared/net";

/** Bearer header only by default; `allowQuery` opts into ?token= (WS). */
export function resolveToken(c: Context, allowQuery = false): string | null {
  const auth = c.req.header("authorization");
  if (typeof auth === "string") {
    const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    return m?.[1] ?? null;
  }
  if (!allowQuery) return null;
  const q = c.req.query("token");
  return q === undefined || q === "" ? null : q;
}

export function buildAllowlist(originExtra: readonly string[]): string[] {
  return ["localhost", "127.0.0.1", "[::1]", "::1", ...originExtra];
}

export function originPermitted(
  origin: string | undefined,
  originExtra: readonly string[],
): boolean {
  if (origin === undefined) return true; // non-browser client (M0-simple, documented)
  const parsed = parseOrigin(origin);
  if (parsed !== null && isLoopbackHost(parsed.host)) return true;
  if (parsed === null) return false;
  return originAllowed(buildAllowlist(originExtra), origin);
}

function digestOf(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export function requestGate(opts: {
  token: string;
  originExtra: readonly string[];
}): MiddlewareHandler {
  if (opts.token === "") throw new Error("requestGate requires a non-empty token");
  const expected = digestOf(opts.token);
  return async (c, next) => {
    if (!originPermitted(c.req.header("origin"), opts.originExtra)) {
      throw AppError.forbidden("origin not allowed");
    }
    const tok = resolveToken(c, false);
    const got = tok === null ? Buffer.alloc(expected.length) : digestOf(tok);
    if (tok === null || got.length !== expected.length || !timingSafeEqual(got, expected)) {
      throw AppError.unauthorized();
    }
    await next();
  };
}
