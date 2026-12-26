/** Workspace boundary policy (plan.md §10.3): reject absolute paths, `..`
 *  traversal and null bytes, then verify the deepest EXISTING ancestor via
 *  realpath so symlinks cannot escape the root.
 *  Hardened per neon core-review 2026-12-27:
 *  - root must realpath (404 when missing) and `joined` resolves from rootReal;
 *  - dangling symlinks are rejected (they would be followed by create/mkdir);
 *  - symlink loops map to 403; withinRoot handles "..foo"-style names. */
import path from "node:path";
import fsp from "node:fs/promises";
import { AppError } from "../shared/errors";

export interface ContainmentPolicy {
  readonly root: string;
  readonly mode: "restricted";
}

export function createContainment(rootAbs: string): ContainmentPolicy {
  return { root: path.resolve(rootAbs), mode: "restricted" };
}

/** Pure path validation/normalization (no fs, no policy): rejects null bytes,
 *  absolute/drive paths and traversal; returns the slash-normalized rel path
 *  ("" = the workspace root itself). Shared by containment and journal routes. */
export function normalizeRel(relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw AppError.badRequest("path required");
  }
  if (relPath.includes("\0")) throw AppError.forbidden("null byte in path");
  if (path.win32.isAbsolute(relPath) || path.posix.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) {
    throw AppError.forbidden(
      `absolute paths are not allowed: ${JSON.stringify(relPath.slice(0, 60))}`,
    );
  }
  const norm = path.posix.normalize(relPath.replace(/\\/g, "/"));
  if (norm === ".." || norm.startsWith("../")) {
    throw AppError.forbidden("path escapes the workspace root");
  }
  if (norm === ".") return ""; // the workspace root itself
  return norm;
}

/** Validate + normalize a workspace-relative path without touching the fs. */
export function validateRel(policy: ContainmentPolicy, relPath: string): string {
  const norm = normalizeRel(relPath);
  void policy;
  return norm;
}

function withinRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  // note: "..foo" is a LEGAL name — only exact ".." and "../" prefixes escape
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Resolve a validated rel path to a REAL absolute path (symlink-safe).
 *  TOCTOU note: callers that create files must do so with exclusive flags
 *  (local.ts uses open "wx" for temps); full fd-anchored operations are a
 *  documented follow-up (plan.md §9 risks). */
export async function resolveContained(policy: ContainmentPolicy, relPath: string): Promise<string> {
  const rel = validateRel(policy, relPath);
  let rootReal: string;
  try {
    rootReal = await fsp.realpath(policy.root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw AppError.notFound(`workspace root missing: ${policy.root}`);
    }
    throw err;
  }
  const joined = path.resolve(rootReal, rel);

  // Walk up to the deepest existing ancestor, realpath it, re-verify containment.
  let cur = joined;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = await fsp.realpath(cur);
      const target = suffix.length === 0 ? real : path.join(real, ...suffix);
      if (!withinRoot(rootReal, target)) {
        throw AppError.forbidden("path escapes the workspace root");
      }
      return target;
    } catch (err) {
      if (err instanceof AppError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") throw AppError.forbidden("symlink loop");
      if (code === "ENOENT") {
        // a dangling symlink exists but realpath fails — creating through it
        // would follow it outside the root; reject instead of walking up.
        const st = await fsp.lstat(cur).catch(() => null);
        if (st !== null && st.isSymbolicLink()) {
          throw AppError.forbidden("dangling symlink is not allowed");
        }
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const base = path.basename(cur);
      const parent = path.dirname(cur);
      if (parent === cur) {
        throw AppError.notFound(`workspace root missing: ${policy.root}`);
      }
      suffix.unshift(base);
      cur = parent;
    }
  }
}
