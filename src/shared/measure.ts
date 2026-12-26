/** Size measurement primitives shared by scripts/measure.ts (CLI) and test/size.test.ts. */
import { readFile } from "node:fs/promises";
import { brotliCompressSync, constants } from "node:zlib";

export interface FileMeasure {
  file: string;
  rawBytes: number;
  brotliBytes: number;
}

export function measureBytes(data: Uint8Array, file: string): FileMeasure {
  const compressed = brotliCompressSync(data, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  return { file, rawBytes: data.byteLength, brotliBytes: compressed.byteLength };
}

export async function measureFile(file: string): Promise<FileMeasure> {
  const data = await readFile(file);
  return measureBytes(data, file);
}

export function evaluate(actual: number, maximum: number): "PASS" | "FAIL" {
  return actual <= maximum ? "PASS" : "FAIL";
}

export interface BudgetResult {
  name: string;
  actual: number;
  maximum: number;
  remaining: number;
  status: "PASS" | "FAIL";
}

export function budgetResult(name: string, actual: number, maximum: number): BudgetResult {
  return {
    name,
    actual,
    maximum,
    remaining: maximum - actual,
    status: evaluate(actual, maximum),
  };
}

export interface EsbuildMetaOutput {
  entryPoint?: string;
  imports?: Array<{ path: string; kind: string; external?: boolean }>;
}
export type EsbuildMetafile = { outputs: Record<string, EsbuildMetaOutput> };

const normKey = (s: string): string => s.replace(/\\/g, "/").replace(/^\.\//, "");

/** Walk the STATIC import graph from the UI entry output (kind "import-statement")
 *  and return the JS output paths it reaches. dynamic-import chunks are excluded —
 *  they are the lazy CM language packs and stay outside the initial-load budget.
 *  Hardened per neon core-review 2026-12-27: only JS outputs that exist in the
 *  metafile are visited; external imports and non-JS targets are ignored. */
export function collectStaticJs(meta: EsbuildMetafile, entryPoint: string): string[] {
  const byEntry = new Map<string, string>();
  for (const [outPath, out] of Object.entries(meta.outputs ?? {})) {
    const ep = out.entryPoint;
    if (typeof ep === "string" && /\.[cm]?js$/i.test(outPath)) {
      byEntry.set(normKey(ep), outPath);
    }
  }
  const start = byEntry.get(normKey(entryPoint));
  if (start === undefined) return [];
  const seen = new Set<string>();
  const queue: string[] = [start];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (cur === undefined || seen.has(cur)) continue;
    if (!Object.hasOwn(meta.outputs, cur) || !/\.[cm]?js$/i.test(cur)) continue;
    seen.add(cur);
    const out = meta.outputs[cur];
    for (const imp of out?.imports ?? []) {
      if (imp.kind === "import-statement" && imp.external !== true) queue.push(imp.path);
    }
  }
  return [...seen].sort();
}
