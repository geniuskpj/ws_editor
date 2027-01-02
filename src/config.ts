/** Runtime configuration (env-driven; plan.md — M0 scaffold). */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AppError } from "./shared/errors";
import { isLoopbackHost } from "./shared/net";

export interface EditorConfig {
  port: number;
  host: string;
  token: string;
  tokenGenerated: boolean;
  /** true when the token was restored from data/token (stable across restarts) */
  tokenPersisted?: boolean;
  workspaceRoot: string;
  /** (M6) per-user data dir - token/journal/known-hosts live here (the desktop
   *  shell sets WSEDIT_DATA_DIR to %LOCALAPPDATA%/ws_editor/data) */
  dataDir: string;
  packaged: boolean;
  dev: boolean;
  originExtra: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EditorConfig {
  // (ds A2 #6) strict parsing: Number("") === 0 silently maps an empty env to
  // port 0 — require a plain digit string and a real port range
  const portRaw = (env.WSEDIT_PORT ?? "8790").trim();
  if (!/^\d+$/.test(portRaw)) {
    throw new AppError(500, "config", `invalid WSEDIT_PORT "${portRaw}"`);
  }
  const port = Number(portRaw);
  // (neon-small) port 0 = ephemeral — legal, keep it (the OS assigns at bind)
  if (port < 0 || port > 65535) {
    throw new AppError(500, "config", `WSEDIT_PORT out of range: ${port}`);
  }
  const host = (env.WSEDIT_HOST ?? "127.0.0.1").trim() || "127.0.0.1"; // (neon-small) empty/whitespace must not break isLoopbackHost
  // (ds A2 #6) an empty workspace string must not silently fall back to cwd
  const wsRaw = (env.WSEDIT_WORKSPACE ?? "").trim();
  if (wsRaw === "" && env.WSEDIT_WORKSPACE !== undefined) {
    throw new AppError(500, "config", 'WSEDIT_WORKSPACE is empty — set a real path or unset it');
  }
  const workspaceRoot = path.resolve(wsRaw === "" ? process.cwd() : wsRaw);
  const packaged = env.WSEDIT_PACKAGED === "1";
  const dev = env.WSEDIT_DEV === "1";
  // (ds A2 #7) origin extras: parse as URLs, keep only valid origins, dedupe
  const seen = new Set<string>();
  const originExtra: string[] = [];
  for (const s of (env.WSEDIT_ORIGIN ?? "").split(",")) {
    const item = s.trim();
    if (item === "") continue;
    // (neon-small #4) bare `host:port` parses as scheme "localhost:" with
    // origin "null" — require an explicit scheme so the allowlist works
    if (!item.includes("://")) {
      throw new AppError(500, "config", `WSEDIT_ORIGIN entry "${item}" needs a scheme, e.g. https://${item}`);
    }
    let origin: string;
    try {
      origin = new URL(item).origin;
    } catch {
      throw new AppError(500, "config", `invalid WSEDIT_ORIGIN entry "${item}"`);
    }
    if (origin === "null") {
      throw new AppError(500, "config", `WSEDIT_ORIGIN entry "${item}" has an opaque origin — use scheme://host[:port]`);
    }
    if (!seen.has(origin)) {
      seen.add(origin);
      originExtra.push(origin);
    }
  }

  // (M6) WSEDIT_DATA_DIR (the desktop shell) | cwd/data (the normal server)
  const dataDir = path.resolve(env.WSEDIT_DATA_DIR ?? path.join(process.cwd(), "data"));
  let token = (env.WSEDIT_TOKEN ?? "").trim(); // (ds A2 #7) trim: " " must not pass
  let tokenGenerated = false;
  if (token !== "" && token.length < 16) {
    throw new AppError(500, "config", "WSEDIT_TOKEN too short (min 16 chars)");
  }
  if (token === "") {
    // (user review E7 follow-up) a REGENERATED token every restart invalidates
    // the browser's saved token — persist the generated one to data/token and
    // reuse it across restarts
    // (M6) WSEDIT_DATA_DIR (the desktop shell) | cwd/data (the normal server)
    const tokenFile = path.join(dataDir, "token");
    try {
      const saved = readFileSync(tokenFile, "utf8").trim();
      if (saved.length >= 16) {
        return { port, host, token: saved, tokenGenerated: false, tokenPersisted: true, workspaceRoot, dataDir, packaged, dev, originExtra };
      }
    } catch {
      /* no persisted token yet — generate one below */
    }
    if (!isLoopbackHost(host)) {
      throw new AppError(500, "config", "WSEDIT_TOKEN is required when WSEDIT_HOST is not loopback");
    }
    // (user review E7) a base64url blob is hostile to retype — a word-based
    // (m1-merge-gate restore, astra 2027-01-02) the m1 branch generated the
    // token with randomBytes(24) but the m1->main squash carried the OLD M0
    // word-list generator (20^4 x 100 = ~16.8M combos, Math.random is not
    // CSPRNG) — restore the 192-bit token. base64url: URL/param-safe for the
    // ?token= handoff.
    token = randomBytes(24).toString("base64url");
    try {
      mkdirSync(path.dirname(tokenFile), { recursive: true });
      writeFileSync(tokenFile, token, "utf8"); // stable across restarts
    } catch {
      /* persistence is best-effort */
    }
    tokenGenerated = true;
  }
  return { port, host, token, tokenGenerated, tokenPersisted: false, workspaceRoot, dataDir, packaged, dev, originExtra };
}
