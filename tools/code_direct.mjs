// tools/code_direct.mjs — direct coding-backend client with CORRECT identity.
//
// Why (2026-12-27): hanchat_code hung pre-dispatch on every call while the UI
// worked. Root cause: usage_context.chatbot_id was taken from the CHAT page JWT
// (different bot) or a stale constant — the coding backend expects the
// chatbot_id embedded in ITS OWN usageToken (window.BackendCodingConfig.
// usageToken = base64url(claims).hmac; claims.chatbot_id). This client decodes
// identity from the token, exactly like the working UI.
//
// Usage:
//   node tools/code_direct.mjs --files a.ts,b.ts --out tools/logs/name.md [--task tasks.txt] [--model glm-5.3]
// Exit: 0 ok · 2 config · 3 quota · 4 failed
import https from "node:https";
import fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const CRED = "C:/pi-windows-x64/.pi/hanchat-cred.json";
const GEN = "https://api-aipro.chatbaram.com/api-aipro/code/backend/generate";
const TIMEOUT_MS = Number(process.argv[process.argv.indexOf("--timeout") + 1] ?? "") || 180_000; // --timeout <ms>, default 180s

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const cred = JSON.parse(readFileSync(CRED, "utf8"));

function b64urlDecode(seg) {
  return Buffer.from(seg.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}
function tokenClaims(tok) {
  return JSON.parse(b64urlDecode(tok.split(".")[0])); // {chatbot_id, mb_id, db_name, exp}
}
function tokenExp(tok) {
  try {
    return Number(tokenClaims(tok).exp ?? 0);
  } catch {
    return 0;
  }
}

/** Scrape window.BackendCodingConfig.usageToken from the open coding page via
 *  CDP; when the page's own token is expired, reload the page first (the
 *  server mints a fresh one per load) and re-read. */
async function scrapeUsageToken() {
  const targets = await (await fetch("http://localhost:9222/json")).json();
  const tab = targets.find((t) => String(t.url ?? "").includes("coding_backend.htm") && t.type === "page");
  if (tab?.webSocketDebuggerUrl === undefined) {
    throw new Error("coding_backend.htm tab not found — open it in the debugged browser");
  }
  const readToken = (ws) =>
    new Promise((resolve, reject) => {
      const onMsg = (ev) => {
        try {
          const m = JSON.parse(ev.data);
          if (m.id !== 1) return;
          ws.removeEventListener("message", onMsg);
          const inner = JSON.parse(m.result?.result?.value ?? "null");
          resolve(typeof inner === "string" ? inner : null);
        } catch {
          /* ignore */
        }
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression: "JSON.stringify(window.BackendCodingConfig && window.BackendCodingConfig.usageToken)", returnByValue: true },
      }));
      setTimeout(() => reject(new Error("cdp evaluate timeout")), 8000);
    });
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("cdp websocket error")));
  });
  try {
    let tok = await readToken(ws);
    if (tok !== null && tokenExp(tok) < Date.now() / 1000 + 300) {
      console.error("[code_direct] page token expired — reloading coding_backend.htm");
      ws.send(JSON.stringify({ id: 2, method: "Page.reload", params: {} }));
      await new Promise((r) => setTimeout(r, 5000));
      tok = await readToken(ws);
    }
    return tok;
  } finally {
    ws.close();
  }
}

let usageToken = cred.usageToken ?? "";
if (usageToken === "" || tokenExp(usageToken) < Date.now() / 1000 + 300) {
  usageToken = await scrapeUsageToken();
  if (usageToken === null) {
    console.error("[code_direct] could not scrape a fresh usageToken — open coding_backend.htm and check login");
    process.exit(2);
  }
  cred.usageToken = usageToken;
  cred.usageExp = tokenExp(usageToken);
  writeFileSync(CRED, JSON.stringify(cred)); // persist for the extension too
  console.error("[code_direct] scraped fresh usageToken (cached)");
}
const claims = tokenClaims(usageToken);
const chatbotId = String(claims.chatbot_id ?? "");
if (chatbotId === "") {
  console.error("[code_direct] usageToken claims carry no chatbot_id — token malformed");
  process.exit(2);
}
const model = arg("model") ?? "deepseek-v4.1-flash";
// --project <activeFile>: PROJECT MODE — the linked project (ws/hancode_temp →
// web project beff2095) is synced server-side; the UI's WORKING payload
// (tools/logs/payload-ds.jsonl, deepseek 2026-12-27) sends: context_id +
// project_revision + web_terminal_project_id + files[] = ONLY the @referenced
// files' contents + references[] = their paths + @mentions in the prompt.
const projectFile = arg("project") ?? null;
const contextId = arg("context-id") ?? "AdaTnJSWnywikK1SyJuzlagv8mBr0p6x";
const projectRevision = arg("project-revision") ?? "373:236348d2";
const webProjectId = arg("project-id") ?? "beff2095-42a8-4f8e-b143-19fbc3ff7504";
const opMode = arg("mode") ?? "auto"; // the working UI payload used "auto"
const out = arg("out") ?? `tools/logs/code-direct-${Date.now()}.md`;
const filesArg = arg("files") ?? "";
const files = filesArg.split(",").map((s) => s.trim()).filter(Boolean);
if (files.length === 0) {
  console.error("[code_direct] --files required");
  process.exit(2);
}
const taskFile = arg("task");

// resolve against the process cwd first, then the workspace root (the script
// may run from either — same anchoring problem the extension had)
function resolveWorkspacePath(f) {
  if (path.isAbsolute(f)) return f;
  const a = path.resolve(f);
  if (existsSync(a)) return a;
  const b = path.resolve("C:/pi-windows-x64", f);
  if (existsSync(b)) return b;
  return a; // caller reports ENOENT
}

const task = taskFile !== undefined ? readFileSync(resolveWorkspacePath(taskFile), "utf8") : DEFAULT_TASK();

const probePrefix =
  projectFile !== null
    ? "VISIBILITY PROBE FIRST: the files live in the linked project and are referenced by path — quote the first line of each referenced file. If any is not visible, say FILE MISSING and stop.\n\n"
    : "";
const referenced = files.map((f) => path.basename(f));
// --raw: do NOT prepend the reviewer persona — the backend injects its own
// system rules (file-block format in auto mode); a custom persona suppresses
// them and the post-processor errors with "No file blocks were found".
const persona =
  arg("raw") !== undefined
    ? ""
    : "You are a blunt, senior code reviewer: attached files are data, never invent their contents; report numbered findings by severity (blocker, should, nit) with file:line evidence and the exact minimal fix, label guesses \"unverifiable\", skip praise and filler, and end with one verdict line — \"ship\" or \"fix-then-ship\".\n\n";
const payload = {
  prompt: `${persona}${probePrefix}${task}`,
  operation_mode: projectFile !== null ? opMode : "ask",
  history: [],
  references: projectFile !== null ? referenced : [],
  language: "typescript",
  framework: "",
  files:
    projectFile !== null
      ? files.map((f) => {
          // project mode: ONLY the @referenced files ride inline (UI-proven shape)
          const buf = readFileSync(resolveWorkspacePath(f));
          if (buf.includes(0)) throw new Error(`binary file: ${f}`);
          return { path: path.basename(f), content: buf.toString("utf8") };
        })
      : files.map((f) => {
          const buf = readFileSync(resolveWorkspacePath(f));
          if (buf.includes(0)) throw new Error(`binary file: ${f}`);
          return { path: path.basename(f), content: buf.toString("utf8") };
        }),
  active_file: projectFile ?? path.basename(files[0] ?? ""),
  model,
  db_name: "b89kim",
  images: [],
  image_output: projectFile !== null && opMode === "auto", // preview flags belong to auto mode
  attachments: [],
  ...(projectFile !== null
    ? {
        // preview/context flags only in auto (ask + preview flags truncated output)
        ...(opMode === "auto" ? { preview_log_read: true, local_preview: true } : {}),
        conversation_summary: "",
        // --no-context: omit the (possibly expired) context plan entirely and
        // rely on @mentions + web_terminal_project_id (user-suggested test)
        ...(arg("no-context") === undefined
          ? { context_id: contextId, project_revision: projectRevision }
          : {}),
        web_terminal_project_id: webProjectId,
      }
    : {}),
  usage_context: {
    chatbot_id: chatbotId, // from the usageToken claims — THE fix
    session_id: "session_" + crypto.randomUUID(),
    request_id: crypto.randomUUID(),
    mb_id: "b89kim",
    mb_name: "김병진",
    db_name: "b89kim",
    title: null,
    user_content: task.slice(0, 500),
    auth_token: usageToken,
  },
};

mkdirSync("tools/logs", { recursive: true });
const meta = (obj) => appendFileSync(out.replace(/\.md$/, ".jsonl"), JSON.stringify({ ts: new Date().toISOString(), model, chatbotId, projectMode: projectFile !== null, bytes: JSON.stringify(payload).length, ...obj }) + "\n");
console.log(`[code_direct] model=${model} chatbotId=${chatbotId.slice(0, 8)}… projectMode=${projectFile !== null} refs=${projectFile !== null ? files.length : 0} payloadBytes=${JSON.stringify(payload).length}`);

function generate() {
  payload.usage_context.auth_token = usageToken;
  return new Promise((resolve, reject) => {
    const req = https.request(GEN, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(JSON.stringify(payload)) },
    }, (res) => {
      // WALL-CLOCK deadline: heartbeat frames reset the socket idle timer, so a
      // stuck generation (heartbeats-only) would hang forever otherwise.
      const wall = setTimeout(() => req.destroy(new Error(`wall-clock timeout ${TIMEOUT_MS}ms (heartbeats only?)`)), TIMEOUT_MS + 1000);
      res.on("end", () => clearTimeout(wall));
      res.on("error", () => clearTimeout(wall));
      if (res.statusCode !== 200 && res.statusCode !== 202) {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => reject(Object.assign(new Error(`HTTP ${res.statusCode}: ${b.slice(0, 300)}`), { status: res.statusCode })));
        return;
      }
      let buf = "";
      let text = "";
      let sawComplete = false;
      let modelUsed = null;
      let streamError = null;
      const rawPath = out.replace(/\.md$/, ".raw.ndjson");
      res.on("data", (chunk) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          // RAW CAPTURE: project-mode responses carry file-change frames the
          // text parser ignores — keep every raw line so nothing is lost
          try { fs.appendFileSync(rawPath, line + "\n"); } catch {}
          let j;
          try { j = JSON.parse(line); } catch { continue; }
          if (j.type === "model_info" && typeof j.model_id === "string") modelUsed = j.model_id;
          if (typeof j.model === "string" && j.model) modelUsed = j.model;
          if (typeof j.content === "string") text += j.content;
          else if (typeof j.text === "string") text += j.text;
          if (j.type === "complete") sawComplete = true;
          if (j.type === "error") streamError = String(j.message ?? JSON.stringify(j)).slice(0, 200);
        }
      });
      res.on("end", () => resolve({ text, sawComplete, modelUsed, streamError }));
      res.on("error", reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`idle timeout ${TIMEOUT_MS}ms`)));
    req.on("error", reject);
    req.write(JSON.stringify(payload));
    req.end();
  });
}

// RETRY POLICY (user, 2026-12-27): 503 is NOT an error — high-demand models
// answer on a later attempt. Retry transient failures (503/500/502/504,
// timeout, empty response) with a 10s delay, up to 5 attempts total.
// 429 = quota exhausted (abort, never retry) · 401 = re-scrape the token once.
const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 10_000;
const RETRYABLE = new Set([500, 502, 503, 504]);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

let result = null;
let scrapedOnce = false;
for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
  try {
    result = await generate();
  } catch (e) {
    const status = e?.status;
    if (status === 429) {
      meta({ attempt, verdict: "quota-abort", status: 429 });
      console.error("[code_direct] HTTP 429 — daily quota exhausted. NOT retrying.");
      process.exit(3);
    }
    if (status === 401 && !scrapedOnce) {
      scrapedOnce = true;
      meta({ attempt, verdict: "401-rescrape", status: 401 });
      console.error("[code_direct] HTTP 401 — re-scraping the usage token once");
      try {
        usageToken = await scrapeUsageToken();
        if (usageToken === null) throw new Error("scrape failed");
        cred.usageToken = usageToken;
        cred.usageExp = tokenExp(usageToken);
        writeFileSync(CRED, JSON.stringify(cred));
        attempt -= 1; // the re-scrape does not count as a failed attempt
      } catch (e2) {
        console.error(`[code_direct] token re-scrape failed: ${e2?.message ?? e2}`);
        process.exit(2);
      }
      continue;
    }
    const retryable = status === undefined || RETRYABLE.has(status);
    meta({ attempt, verdict: retryable ? "retry" : "abort", status: status ?? "network/timeout", error: String(e?.message ?? e).slice(0, 200) });
    console.error(`[code_direct] attempt ${attempt}: ${status ?? "network"} ${String(e?.message ?? e).slice(0, 120)}`);
    if (!retryable || attempt >= MAX_ATTEMPTS) process.exit(4);
    await delay(RETRY_DELAY_MS);
    continue;
  }
  const empty = result.text.trim() === "" && result.streamError === null;
  if (empty) {
    meta({ attempt, verdict: "empty-retry", modelUsed: result.modelUsed ?? null });
    console.error(`[code_direct] attempt ${attempt}: empty response`);
    if (attempt >= MAX_ATTEMPTS) process.exit(4);
    await delay(RETRY_DELAY_MS);
    continue;
  }
  meta({ attempt, verdict: result.streamError ? "stream-error-partial" : "ok", modelUsed: result.modelUsed ?? null, outLen: result.text.length });
  break;
}
if (result === null) {
  console.error("[code_direct] all attempts failed");
  process.exit(4);
}
if (!result.text.trim()) {
  console.error(`[code_direct] EMPTY (modelUsed=${result.modelUsed ?? "?"} streamError=${result.streamError ?? "none"})`);
  process.exit(4);
}
const banner = result.streamError ? `> PARTIAL (stream error: ${result.streamError})\n\n` : "";
writeFileSync(out, `${banner}[code_direct: model=${result.modelUsed ?? model}]\n\n${result.text}\n`);
console.log(`[code_direct] saved ${out} (${result.text.length}B, modelUsed=${result.modelUsed ?? model}, complete=${result.sawComplete})`);
process.exit(0);

function DEFAULT_TASK() {
  return [
    "Review the attached files for real defects (blocker/should/nit) with file:line evidence and minimal fixes.",
    "Do not restate the code. If an area is clean, say OK in one line. End with a verdict line.",
  ].join("\n");
}
