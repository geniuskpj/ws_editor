/** Journal REST routes (planm1.md §4, §11). Metadata rides in ONE base64url
 *  JSON header (x-wsed-meta) to keep non-ASCII paths out of raw headers and
 *  stay under header-size limits (neon BLOCKER); the body is raw UTF-8 text.
 *  rev is SERVER-assigned: peekRev+1, one retry if a concurrent writer won. */
import type { Context, Hono } from "hono";
import { AppError } from "../shared/errors";
import { LIMITS } from "../shared/limits";
import { normalizeRel } from "../workspace/containment";
import type { JournalEntry, JournalStore } from "./journal";

/** wid/windowId feed only the key hash (no fs path use), but keep them tight
 *  anyway (neon R1-5). */
// (M4(8)) colons allowed — ssh wids carry the connection namespace ("ssh:...")
const ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;

interface JournalMeta {
  path: string;
  mtimeMs: number;
  size: number;
  sha256: string | null;
  cursor: number;
  scroll: number;
}

function decodeMeta(header: string | undefined): JournalMeta {
  if (header === undefined || header === "") {
    throw AppError.badRequest("x-wsed-meta header required");
  }
  let json: string;
  try {
    json = Buffer.from(header, "base64url").toString("utf8");
  } catch {
    throw AppError.badRequest("x-wsed-meta is not valid base64url");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw AppError.badRequest("x-wsed-meta is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw AppError.badRequest("x-wsed-meta must be a JSON object");
  }
  const o = parsed as Record<string, unknown>;
  if (typeof o.path !== "string" || o.path === "") throw AppError.badRequest("meta.path required");
  if (typeof o.mtimeMs !== "number" || !Number.isFinite(o.mtimeMs) || o.mtimeMs < 0) {
    // (neon-ev-rt) negative mtime/size are garbage — reject, don't coerce
    throw AppError.badRequest("meta.mtimeMs must be a non-negative number");
  }
  if (typeof o.size !== "number" || !Number.isFinite(o.size) || o.size < 0) {
    throw AppError.badRequest("meta.size must be a non-negative number");
  }
  // cursor/scroll stay opaque (client state — same contract as journal.ts F8)
  if (o.sha256 !== null && typeof o.sha256 !== "string") {
    throw AppError.badRequest("meta.sha256 must be a string or null");
  }
  return {
    path: o.path,
    mtimeMs: o.mtimeMs,
    size: o.size,
    sha256: o.sha256,
    cursor: typeof o.cursor === "number" ? o.cursor : 0,
    scroll: typeof o.scroll === "number" ? o.scroll : 0,
  };
}

function queryRequired(c: Context): (name: string) => string {
  return (name) => {
    const v = c.req.query(name) ?? "";
    if (v === "") throw AppError.badRequest(`${name} required`);
    return v;
  };
}

export function registerJournalRoutes(app: Hono, store: JournalStore): void {
  app.put("/api/journal/entry", async (c) => {
    const q = queryRequired(c);
    const wid = q("wid");
    const windowId = q("windowId");
    if (!ID_RE.test(wid) || !ID_RE.test(windowId)) throw AppError.badRequest("wid/windowId must match [A-Za-z0-9_-]{1,128}");
    const meta = decodeMeta(c.req.header("x-wsed-meta"));
    meta.path = normalizeRel(meta.path); // key consistency + no traversal (neon R1-1)
    // reject obviously oversized bodies BEFORE buffering them (neon R1-3)
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > LIMITS.fileReadBytes) {
      throw AppError.tooLarge(`journal payload exceeds ${LIMITS.fileReadBytes}B`);
    }
    // (neon-ev-rt HIGH) chunked / missing Content-Length bypasses the header
    // pre-check — stream-read with a hard cap instead of slurping c.req.text()
    let text: string;
    if (contentLength > 0) {
      text = await c.req.text();
    } else {
      const reader = c.req.raw.body?.getReader();
      if (reader === undefined) {
        text = "";
      } else {
        const chunks: Uint8Array[] = [];
        let total = 0;
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > LIMITS.fileReadBytes) {
            await reader.cancel();
            throw AppError.tooLarge(`journal payload exceeds ${LIMITS.fileReadBytes}B`);
          }
          chunks.push(value);
        }
        text = chunks.map((c) => dec.decode(c, { stream: true })).join("") + dec.decode();
      }
    }
    if (Buffer.byteLength(text, "utf8") > LIMITS.fileReadBytes) {
      throw AppError.tooLarge(`journal payload exceeds ${LIMITS.fileReadBytes}B`);
    }
    const key = { wid, windowId, path: meta.path };
    const base = { mtimeMs: meta.mtimeMs, size: meta.size, sha256: meta.sha256 };
    const build = (rev: number): JournalEntry => ({
      key,
      path: key.path,
      base,
      text,
      cursor: meta.cursor,
      scroll: meta.scroll,
      rev,
      saved: false,
      updatedAt: Date.now(),
    });
    let rev = (await store.peekRev(key)) + 1;
    let result = await store.put(build(rev));
    if (!result.accepted) {
      // a concurrent writer won the slot — take the next rev and try once more
      rev = (await store.peekRev(key)) + 1;
      result = await store.put(build(rev));
    }
    if (!result.accepted) {
      throw AppError.conflict(`journal rev conflict on "${meta.path}"`);
    }
    return c.json({ saved: true, path: meta.path, rev: result.rev });
  });

  app.get("/api/journal/entries", async (c) => {
    const q = queryRequired(c);
    const wid = q("wid");
    const windowId = q("windowId");
    if (!ID_RE.test(wid) || !ID_RE.test(windowId)) throw AppError.badRequest("wid/windowId must match [A-Za-z0-9_-]{1,128}");
    const entries = (await store.list(windowId)).filter((e) => e.key.wid === wid);
    return c.json({ entries });
  });

  app.delete("/api/journal/entry", async (c) => {
    const q = queryRequired(c);
    const wid = q("wid");
    const windowId = q("windowId");
    const p = normalizeRel(q("path"));
    if (p.length > 1024) throw AppError.badRequest("path too long"); // (neon-ev-rt) uncapped path length
    if (!ID_RE.test(wid) || !ID_RE.test(windowId)) throw AppError.badRequest("wid/windowId must match [A-Za-z0-9_-]{1,128}");
    const rawRev = c.req.query("rev") ?? "";
    // (neon-ev-rt) rev 0 / leading zeros: DELETE ?rev=0 on a never-existing path
    // would idempotent-true on the tombstone-default — require a real rev ≥ 1
    if (!/^[1-9]\d*$/.test(rawRev) || !Number.isSafeInteger(Number(rawRev))) {
      throw AppError.badRequest("integer rev >= 1 required");
    }
    const rev = Number(rawRev);
    const removed = await store.remove({ wid, windowId, path: p }, rev);
    if (!removed) {
      throw AppError.conflict(`journal rev mismatch on "${p}" (already saved or newer rev)`);
    }
    return c.json({ removed: true });
  });
}
