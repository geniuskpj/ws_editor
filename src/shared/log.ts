/** Structured-ish logging (plan.md §10.1): console + daily file
 *  data/logs/server-YYYYMMDD.log. WSEDIT_DEBUG=1 enables DEBUG lines.
 *  Best-effort: log failures never crash the server. */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

let logDir: string | null = null;
let debugOn = false;

export function initLog(dir?: string, debug = false): void {
  debugOn = debug;
  const target = dir ?? path.resolve(process.cwd(), "data", "logs");
  try {
    mkdirSync(target, { recursive: true });
    logDir = target;
  } catch {
    logDir = null; // console-only
  }
}

function dateStamp(): string {
  return new Date().toISOString().slice(0, 10).replace(/-/g, "");
}

function write(level: "INFO" | "WARN" | "ERROR" | "DEBUG", msg: string): void {
  if (level === "DEBUG" && !debugOn) return;
  const line = `${new Date().toISOString()} ${level} ${msg}`;
  if (level === "ERROR") console.error(line);
  else if (level === "DEBUG") console.log(line);
  else console.log(line);
  if (logDir === null) return;
  try {
    appendFileSync(path.join(logDir, `server-${dateStamp()}.log`), line + "\n");
  } catch {
    /* best-effort */
  }
}

export const log = {
  info: (msg: string): void => write("INFO", msg),
  warn: (msg: string): void => write("WARN", msg),
  error: (msg: string): void => write("ERROR", msg),
  debug: (msg: string): void => write("DEBUG", msg),
};
