/** Spike report validation (plan.md §10.6, SP-01..06) — schema only; execution
 *  is env-gated in spike/ssh2-compat.ts. */
import test from "node:test";
import assert from "node:assert/strict";
import {
  SPIKE_CAPABILITIES,
  emptyReport,
  summarize,
  type CompatibilityReport,
  type SpikeResult,
  type SpikeStatus,
} from "../spike/result";

function fresh(): CompatibilityReport {
  return emptyReport({ runtime: "node", runtimeVersion: "24.0.0", libraryVersion: "1.16.0", compiled: false });
}

function set(r: CompatibilityReport, capability: string, status: SpikeStatus): void {
  const x: SpikeResult | undefined = r.results.find((v) => v.capability === capability);
  if (x === undefined) throw new Error(`missing capability ${capability}`);
  x.status = status;
}

test("SP-01/02 report fields present", () => {
  const r = fresh();
  assert.equal(r.runtime, "node");
  assert.equal(r.libraryVersion, "1.16.0");
  assert.equal(typeof r.timestamp, "string");
});

test("SP-03 all capabilities represented", () => {
  assert.deepEqual(fresh().results.map((x) => x.capability), [...SPIKE_CAPABILITIES]);
});

test("SP-04 required FAIL blocks acceptance", () => {
  const r = fresh();
  set(r, "handshake", "FAIL");
  assert.equal(summarize(r).overall, "FAIL");
});

test("SP-05 optional skip stays distinguishable and can still PASS", () => {
  const r = fresh();
  for (const x of r.results) x.status = "PASS";
  set(r, "auth-agent", "SKIP");
  const s = summarize(r);
  assert.equal(s.overall, "PASS");
  assert.equal(s.skip, 1);
});

test("SP-06 NOT_RUN cannot produce a false PASS", () => {
  assert.equal(summarize(fresh()).overall, "INCOMPLETE");
});
