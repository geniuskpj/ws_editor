// tools/replay_generate.mjs — replay a captured UI generate payload with a new
// prompt: fresh context_id/project_revision from the UI capture (window.__cap),
// current file contents from disk, new session/request ids.
// Usage: node tools/replay_generate.mjs --task tools/commit34-task.txt --model deepseek-v4.1-flash
import https from "node:https";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const CRED = "C:/pi-windows-x64/.pi/hanchat-cred.json";
const GEN = "https://api-aipro.chatbaram.com/api-aipro/code/backend/generate";
const TEMPLATE = "tools/logs/payload-ds.jsonl";
const TIMEOUT_MS = 240_000;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function has(name) {
  return process.argv.includes(`--${name}`);
}
function resolveWorkspacePath(f) {
  if (path.isAbsolute(f)) return f;
  const a = path.resolve(f);
  if (existsSync(a)) return a;
  const b = path.resolve("C:/pi-windows-x64", f);
  if (existsSync(b)) return b;
  return a;
}

const cred = JSON.parse(readFileSync(CRED, "utf8"));
const b64urlDecode = (seg) => Buffer.from(seg.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
const tokenExp = (tok) => { try { return Number(JSON.parse(b64urlDecode(tok.split(".")[0])).exp ?? 0); } catch { return 0; } };

let usageToken = cred.usageToken ?? "";
if (usageToken === "" || tokenExp(usageToken) < Date.now() / 1000 + 300) {
  console.error("[replay] usageToken stale — run tools/code_direct.mjs once (it scrapes + caches), then retry");
  process.exit(2);
}
const chatbotId = String(JSON.parse(b64urlDecode(usageToken.split(".")[0])).chatbot_id ?? "");
if (chatbotId === "") { console.error("[replay] no chatbot_id in token"); process.exit(2); }

const templateLine = readFileSync(resolveWorkspacePath(TEMPLATE), "utf8").split("\n").find((l) => l.trim());
const template = JSON.parse(templateLine ?? "{}");
const taskFile = arg("task");
const task = readFileSync(resolveWorkspacePath(taskFile ?? ""), "utf8");
const model = arg("model") ?? template.model ?? "deepseek-v4.1-flash";
const refPaths = (template.references ?? []).map((p) => String(p));

const payload = {
  ...template,
  // fresh values from the CDP capture (window.__cap, UI generate 2026-12-27)
  context_id: arg("context-id") ?? template.context_id,
  project_revision: arg("project-revision") ?? template.project_revision,
  prompt: task,
  operation_mode: "ask", // no file-block post-processing; answer in chat
  history: [],
  references: refPaths,
  files: refPaths.map((p) => {
    const buf = readFileSync(resolveWorkspacePath(`ws/hancode_temp/temp-b587e52b-785/${p}`));
    return { path: p, content: buf.toString("utf8") };
  }),
  active_file: arg("project") ?? refPaths[0] ?? "",
  model,
  images: [],
  image_output: false,
  attachments: [],
  usage_context: {
    ...template.usage_context,
    chatbot_id: chatbotId,
    session_id: "session_" + crypto.randomUUID(),
    request_id: crypto.randomUUID(),
    auth_token: usageToken,
  },
};
if (has("no-history")) payload.history = [];

const out = arg("out") ?? `tools/logs/replay-${Date.now()}.md`;
mkdirSync("tools/logs", { recursive: true });
const meta = (obj) => appendFileSync(out.replace(/\.md$/, ".jsonl"), JSON.stringify({ ts: new Date().toISOString(), model, context_id: payload.context_id, project_revision: payload.project_revision, bytes: JSON.stringify(payload).length, ...obj }) + "\n");
console.log(`[replay] model=${model} context=${String(payload.context_id).slice(0, 10)}… rev=${payload.project_revision} files=${refPaths.join(",")} payloadBytes=${JSON.stringify(payload).length}`);

function generate() {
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
      let streamError = null;
      let modelUsed = null;
      res.on("data", (chunk) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let j;
          try { j = JSON.parse(line); } catch { continue; }
          if (typeof j.content === "string") text += j.content;
          else if (typeof j.text === "string") text += j.text;
          if (typeof j.model === "string" && j.model) modelUsed = j.model;
          if (j.type === "model_info" && typeof j.model_id === "string") modelUsed = j.model_id;
          if (j.type === "error") streamError = String(j.message ?? JSON.stringify(j)).slice(0, 200);
        }
      });
      res.on("end", () => resolve({ text, streamError, modelUsed }));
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
  meta({ verdict: "transport-error", status: e?.status ?? null, error: String(e?.message ?? e).slice(0, 250) });
  console.error(`[replay] transport error: ${e?.message ?? e}`);
  process.exit(e?.status === 429 ? 3 : 4);
}
meta({ verdict: result.streamError ? "stream-error" : result.text.trim() ? "ok" : "empty", modelUsed: result.modelUsed ?? null, outLen: result.text.length, streamError: result.streamError });
if (!result.text.trim()) {
  console.error(`[replay] EMPTY (modelUsed=${result.modelUsed ?? "?"} streamError=${result.streamError ?? "none"})`);
  process.exit(4);
}
const banner = result.streamError ? `> PARTIAL (stream error: ${result.streamError})\n\n` : "";
writeFileSync(out, `${banner}[replay: model=${result.modelUsed ?? model}]\n\n${result.text}\n`);
console.log(`[replay] saved ${out} (${result.text.length}B, modelUsed=${result.modelUsed ?? model})`);
process.exit(0);
