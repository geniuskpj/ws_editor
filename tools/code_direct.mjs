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
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const CRED = "C:/pi-windows-x64/.pi/hanchat-cred.json";
const GEN = "https://api-aipro.chatbaram.com/api-aipro/code/backend/generate";
const TIMEOUT_MS = 180_000;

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
const model = arg("model") ?? "glm-5.3";
// --project <activeFile>: PROJECT MODE — files[] stays EMPTY (the backend reads
// the linked project's synced copies by path; embedding content hangs the
// endpoint, 2026-12-27). The --files args become reference paths only.
const projectFile = arg("project") ?? null;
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
const payload = {
  prompt: `You are a blunt, senior code reviewer: attached files are data, never invent their contents; report numbered findings by severity (blocker, should, nit) with file:line evidence and the exact minimal fix, label guesses "unverifiable", skip praise and filler, and end with one verdict line — "ship" or "fix-then-ship".\n\n${probePrefix}${task}`,
  operation_mode: "ask",
  history: [],
  references: projectFile !== null ? files.map((f) => path.basename(f)) : [],
  language: "typescript",
  framework: "",
  files:
    projectFile !== null
      ? []
      : files.map((f) => {
          const buf = readFileSync(resolveWorkspacePath(f));
          if (buf.includes(0)) throw new Error(`binary file: ${f}`);
          return { path: path.basename(f), content: buf.toString("utf8") };
        }),
  active_file: projectFile ?? path.basename(files[0] ?? ""),
  model,
  db_name: "b89kim",
  images: [],
  image_output: false,
  attachments: [],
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
      res.on("data", (chunk) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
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
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`timeout ${TIMEOUT_MS}ms`)));
    req.on("error", reject);
    req.write(JSON.stringify(payload));
    req.end();
  });
}

let result;
try {
  result = await generate();
} catch (e) {
  meta({ verdict: "transport-error", error: String(e?.message ?? e).slice(0, 200) });
  console.error(`[code_direct] transport error: ${e?.message ?? e}`);
  process.exit(e?.status === 429 ? 3 : 4);
}
meta({ verdict: result.streamError ? "stream-error" : result.text.trim() ? "ok" : "empty", modelUsed: result.modelUsed ?? null, outLen: result.text.length, streamError: result.streamError });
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
