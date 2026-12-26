// tools/neon_review.mjs — custom neon review runner (ask.php route).
//
// Why this exists (2026-12-27): hanchat_code (coding backend) TIMES OUT on
// larger payloads, and neon 503s frequently under high demand. This script
// asks neon on ask.php with the review payload INLINE in the body (files
// ≤9.5k chars total per call — split bigger sets into multiple calls), and
// RETRIES with a 10s delay on 503/500/timeout/empty/fallback replies.
//
// Usage:
//   node tools/neon_review.mjs --files src/a.ts,src/b.ts --label core-review [--task tasks.txt]
// Output:
//   tools/logs/<label>-<ts>.md        final review text
//   tools/logs/<label>-<ts>.jsonl     per-attempt meta (status, bytes, duration, verdict)
// Exit codes: 0 ok · 2 config/payload error · 3 quota (429, do not retry) · 4 all attempts failed
import https from "node:https";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const CRED_PATH = "C:/pi-windows-x64/.pi/hanchat-cred.json";
const SITE = "https://b89kim.han.kr";
const ASK = `${SITE}/ai/proxy/ask.php`;
const MODEL = "gemini-4-neon";
const MAX_QUERY_CHARS = 9_500; // server cap 10000 — headroom for framing
const RETRYABLE = new Set([500, 502, 503, 504]);
const RETRY_DELAY_MS = 10_000; // user rule: 10s delay on neon 503s
const MAX_ATTEMPTS = 5;
const ATTEMPT_TIMEOUT_MS = 240_000;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const filesArg = arg("files") ?? "";
const label = arg("label") ?? "review";
const taskFile = arg("task");
const files = filesArg.split(",").map((s) => s.trim()).filter((s) => s !== "");
if (files.length === 0) {
  console.error("[neon_review] --files required (comma-separated)");
  process.exit(2);
}

const cred = JSON.parse(readFileSync(CRED_PATH, "utf8"));
if (!cred.chatToken || !cred.cookieHeader) {
  console.error("[neon_review] cred cache missing chatToken/cookieHeader — open/log in the b89kim chat tab");
  process.exit(2);
}
const expSec = typeof cred.chatExp === "number" ? cred.chatExp : 0;
if (expSec > 0 && Date.now() / 1000 >= expSec - 300) {
  console.error("[neon_review] chat token expired/expiring — refresh the chat tab login first");
  process.exit(2);
}

const task = taskFile !== undefined ? readFileSync(taskFile, "utf8") : DEFAULT_TASK();
const parts = [`# background summary`, task, `# Files under review (verbatim, quoted)`, `# response format`];
// build query: task + files; probe first
let query =
  `VISIBILITY PROBE FIRST: quote the first line of each file below. If any is not visible say FILE MISSING and stop.\n\n` +
  `${task.trim()}\n`;
for (const f of files) {
  const content = readFileSync(path.resolve(f), "utf8");
  const block = `\n===== FILE: ${path.basename(f)} =====\n${content}\n===== END OF FILE =====\n`;
  if (Buffer.byteLength(query + block, "utf8") > MAX_QUERY_CHARS) {
    console.error(`[neon_review] payload exceeds ${MAX_QUERY_CHARS} chars with "${f}" — split the file set into smaller groups`);
    process.exit(2);
  }
  query += block;
}
query += `\n# response format\n- Numbered findings, severity-tagged [BLOCKER]/[RISK]/[NIT], file:line evidence + minimal fix.\n- Clean areas: one line "OK: <area>". Dense, no prose, no praise. Final line exactly: END OF CORE REVIEW\n`;

mkdirSync("tools/logs", { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outFile = `tools/logs/${label}-${stamp}.md`;
const logFile = `tools/logs/${label}-${stamp}.jsonl`;
const meta = (obj) => {
  appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), label, model: MODEL, ...obj }) + "\n");
};
console.log(`[neon_review] files=${files.length} queryBytes=${Buffer.byteLength(query)} out=${outFile} log=${logFile}`);

function askOnce(sessionId) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      contact_ip: "",
      device: "p",
      query,
      user_inst: "19", // 답변지침 19 (Coding Agent EN) — refusal recipe, always set
      model_name: MODEL,
      timestamp: Date.now(),
      session_id: sessionId,
    });
    const req = https.request(
      {
        hostname: "b89kim.han.kr",
        path: "/ai/proxy/ask.php",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Cookie: cred.cookieHeader,
          "X-Chat-Context": cred.chatToken,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => reject(Object.assign(new Error(`HTTP ${res.statusCode}: ${b.slice(0, 160)}`), { status: res.statusCode })));
          return;
        }
        let buf = "";
        let text = "";
        res.on("data", (chunk) => {
          buf += chunk.toString();
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            let f;
            try {
              f = JSON.parse(line.slice(6));
            } catch {
              continue;
            }
            if (typeof f.content === "string" && f.description !== "doc_source") text += f.content;
            if (f.type === "cited_answer" && typeof f.cited_content === "string") text = f.cited_content;
          }
        });
        res.on("end", () => resolve(text));
      },
    );
    req.setTimeout(ATTEMPT_TIMEOUT_MS, () => req.destroy(new Error(`timeout ${ATTEMPT_TIMEOUT_MS}ms`)));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

const isFallback = (t) => /public.service|civil affairs|outside (this )?service|scope of this|요청 시간이 초과/i.test(t);

let ok = null;
for (let attempt = 1; attempt <= MAX_ATTEMPTS && ok === null; attempt++) {
  const t0 = Date.now();
  const sessionId = "session_" + crypto.randomUUID();
  try {
    const text = await askOnce(sessionId);
    const dur = Date.now() - t0;
    const trimmed = text.trim();
    if (trimmed === "") {
      meta({ attempt, status: "empty-200", ms: dur, verdict: "retry" });
      console.error(`[neon_review] attempt ${attempt}: empty reply (${dur}ms) — retry in ${RETRY_DELAY_MS / 1000}s`);
    } else if (isFallback(trimmed)) {
      meta({ attempt, status: "fallback", ms: dur, len: trimmed.length, verdict: "retry" });
      console.error(`[neon_review] attempt ${attempt}: fallback/scope text (${dur}ms) — retry in ${RETRY_DELAY_MS / 1000}s`);
    } else if (!/END OF CORE REVIEW\s*$/.test(trimmed)) {
      // clipped but real content — keep it, flag it, stop retrying (content is usable)
      meta({ attempt, status: "clipped", ms: dur, len: trimmed.length, verdict: "kept" });
      console.error(`[neon_review] attempt ${attempt}: CLIPPED (no sentinel) — keeping partial answer`);
      ok = { text: trimmed, clipped: true };
      break;
    } else {
      meta({ attempt, status: "ok", ms: dur, len: trimmed.length, verdict: "done" });
      console.error(`[neon_review] attempt ${attempt}: OK ${trimmed.length}B in ${Math.round(dur / 1000)}s`);
      ok = { text: trimmed, clipped: false };
      break;
    }
  } catch (e) {
    const status = e?.status;
    const dur = Date.now() - t0;
    if (status === 429) {
      meta({ attempt, status: 429, ms: dur, verdict: "quota-abort" });
      console.error("[neon_review] HTTP 429 — neon daily quota exhausted. NOT retrying.");
      process.exit(3);
    }
    const retryable = status === undefined || RETRYABLE.has(status);
    meta({ attempt, status: status ?? "network/timeout", ms: dur, error: String(e?.message ?? e).slice(0, 200), verdict: retryable ? "retry" : "abort" });
    console.error(`[neon_review] attempt ${attempt}: ${status ?? "network"} ${String(e?.message ?? e).slice(0, 120)} (${dur}ms)`);
    if (!retryable) process.exit(4);
  }
  if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
}

if (ok === null) {
  console.error("[neon_review] all attempts failed — see meta log");
  process.exit(4);
}
const banner = ok.clipped ? "> NOTE: reply was CLIPPED (no sentinel) — partial review, re-ask the tail if needed.\n\n" : "";
writeFileSync(outFile, banner + ok.text + "\n");
console.log(`[neon_review] saved ${outFile} (${ok.text.length}B, clipped=${ok.clipped})`);
process.exit(0);

function DEFAULT_TASK() {
  return [
    "Review ONLY the core logic in the attached files for real defects, each tagged [BLOCKER] / [RISK] / [NIT] with file:line evidence and the exact minimal fix.",
    "Context: workspace paths are workspace-RELATIVE and must never escape the workspace root (symlinks included); all /api/* routes (except /api/health) pass through requestGate; file writes are whole-file temp+rename in the SAME directory with an mtime conflict check (409 on drift); measure code walks esbuild metafiles for the initial-load JS set (dynamic-import chunks are lazy and must be excluded). Node 24 / TS strict.",
    "Focus: logic bugs, security bypasses (origin allowlist, containment/symlink/TOCTOU), race conditions in write paths, metafile-walk correctness. No style nits.",
  ].join("\n");
}
