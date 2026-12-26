/** Host/Origin helpers shared by config and the request gate.
 *  M0-simple policy (plan.md §3): missing Origin is allowed (curl/tests); a
 *  present Origin must match the allowlist by host, or host:port when the
 *  entry carries an explicit port. Loopback origins are always trusted. */

export function normalizeHost(host: string): string {
  return host.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host);
  return h === "localhost" || h === "::1" || h.startsWith("127.");
}

/** "https://edit.example:8443/x" -> { host: "edit.example", port: 8443 } (null on garbage). */
export function parseOrigin(origin: string): { host: string; port: number } | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = normalizeHost(u.hostname);
    if (host === "") return null;
    const explicit = u.port === "" ? null : Number(u.port);
    if (explicit !== null && !Number.isInteger(explicit)) return null;
    const port = explicit ?? (u.protocol === "https:" ? 443 : 80);
    return { host, port };
  } catch {
    return null;
  }
}

function entryMatches(entry: string, o: { host: string; port: number }): boolean {
  const e = entry.trim();
  if (e === "") return false;
  const m = /^(.+):(\d+)$/.exec(e);
  if (m !== null) {
    const host = normalizeHost(m[1] ?? "");
    return host !== "" && host === o.host && Number(m[2]) === o.port;
  }
  return normalizeHost(e) === o.host;
}

/** True when `origin` matches the allowlist. Entries are host or host:port strings. */
export function originAllowed(allowlist: readonly string[], origin: string): boolean {
  const parsed = parseOrigin(origin);
  if (parsed === null) return false;
  return allowlist.some((entry) => entryMatches(entry, parsed));
}
