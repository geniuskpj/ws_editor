/** Size-budget unit tests (plan.md §10.6, SZ-01..08) against the shared
 *  measure primitives. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  budgetResult,
  collectStaticJs,
  evaluate,
  measureBytes,
  measureFile,
  type EsbuildMetafile,
} from "../src/shared/measure";

test("SZ-01..03 evaluate boundaries (under/exact/over)", () => {
  assert.equal(evaluate(9, 10), "PASS");
  assert.equal(evaluate(10, 10), "PASS");
  assert.equal(evaluate(11, 10), "FAIL");
});

test("SZ-03 budgetResult: one byte excess fails, exact passes", () => {
  assert.equal(budgetResult("b", 1_500_001, 1_500_000).status, "FAIL");
  assert.equal(budgetResult("b", 1_500_000, 1_500_000).status, "PASS");
});

test("SZ-04 brotli measurement returns valid byte counts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wssize-"));
  try {
    const f = path.join(dir, "a.js");
    await writeFile(f, "console.log('wsedit');".repeat(100));
    const m = await measureFile(f);
    assert.ok(m.rawBytes > 0);
    assert.ok(m.brotliBytes > 0);
    assert.ok(m.brotliBytes < m.rawBytes * 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SZ-05/06 static graph: shared chunk counted once, lazy-only excluded", () => {
  const meta: EsbuildMetafile = {
    outputs: {
      "dist/public/app.js": {
        entryPoint: "src/ui/index.tsx",
        imports: [{ path: "dist/public/chunks/shared-1.js", kind: "import-statement" }],
      },
      "dist/public/chunks/shared-1.js": { imports: [] },
      "dist/public/chunks/lazy-1.js": {
        imports: [{ path: "dist/public/chunks/shared-1.js", kind: "import-statement" }],
      },
    },
  };
  const statics = collectStaticJs(meta, "src/ui/index.tsx");
  assert.deepEqual(statics, ["dist/public/app.js", "dist/public/chunks/shared-1.js"]);
  assert.ok(!statics.includes("dist/public/chunks/lazy-1.js"));
});

test("SZ-07 missing artifact fails measurement", async () => {
  await assert.rejects(measureFile("definitely/missing/file.js"));
});

test("SZ-08 measureBytes is deterministic", () => {
  const data = new TextEncoder().encode("abcdef");
  const m1 = measureBytes(data, "x");
  const m2 = measureBytes(data, "x");
  assert.equal(m1.rawBytes, m2.rawBytes);
  assert.equal(m1.brotliBytes, m2.brotliBytes);
});
