/** Runtime configuration (env-driven; plan.md — M0 scaffold). */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { AppError } from "./shared/errors";
import { isLoopbackHost } from "./shared/net";

export interface EditorConfig {
  port: number;
  host: string;
  token: string;
  tokenGenerated: boolean;
  workspaceRoot: string;
  packaged: boolean;
  dev: boolean;
  originExtra: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EditorConfig {
  const portRaw = env.WSEDIT_PORT ?? "8790";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new AppError(500, "config", `invalid WSEDIT_PORT "${portRaw}"`);
  }
  const host = env.WSEDIT_HOST ?? "127.0.0.1";
  const workspaceRoot = path.resolve(env.WSEDIT_WORKSPACE ?? process.cwd());
  const packaged = env.WSEDIT_PACKAGED === "1";
  const dev = env.WSEDIT_DEV === "1";
  const originExtra = (env.WSEDIT_ORIGIN ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

  let token = env.WSEDIT_TOKEN ?? "";
  let tokenGenerated = false;
  if (token === "") {
    if (!isLoopbackHost(host)) {
      throw new AppError(500, "config", "WSEDIT_TOKEN is required when WSEDIT_HOST is not loopback");
    }
    token = randomBytes(24).toString("base64url");
    tokenGenerated = true;
  }
  return { port, host, token, tokenGenerated, workspaceRoot, packaged, dev, originExtra };
}
