/** Containment unit test (plan.md §10.6, CT-01) — exactly one workspace-boundary
 *  policy unit test in M0; deep security suites come later. */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createContainment, validateRel } from "../src/workspace/containment";

test("CT-01: policy defaults to restricted; traversal/absolute/null rejected", () => {
  const policy = createContainment(path.resolve("test-fixtures-root"));
  assert.equal(policy.mode, "restricted");
  assert.equal(validateRel(policy, "src/app.ts"), "src/app.ts");
  assert.throws(() => validateRel(policy, "../escape"), /escapes the workspace root/);
  assert.throws(() => validateRel(policy, "a/../../b"));
  assert.throws(() => validateRel(policy, "/etc/passwd"), /absolute paths/);
  assert.throws(() => validateRel(policy, "C:\\Windows\\system32"), /absolute paths/);
  assert.throws(() => validateRel(policy, "bad\0name"), /null byte/);
  assert.throws(() => validateRel(policy, ""));
});
