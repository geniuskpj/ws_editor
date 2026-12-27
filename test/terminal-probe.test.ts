/** Terminal bridge probe tests (planm2.md commit 1). Windows-only: prove the
 *  bridge tiers on THIS machine — script.exe (msys pty) then conhost ConPTY. */
import test from "node:test";
import assert from "node:assert/strict";
import {
  bashCandidates,
  conhostPath,
  pickBridge,
  scriptExeCandidates,
} from "../src/terminal/probe";

const isWindows = process.platform === "win32";

test("P-01 conhost.exe exists in System32 (Windows)", () => {
  if (!isWindows) return; // Windows-first milestone (planm2.md)
  assert.equal(process.platform, "win32");
  assert.ok(conhostPath().endsWith("conhost.exe"));
});

test("P-02 script.exe candidates include the provisioned bridge", () => {
  if (!isWindows) return;
  const cands = scriptExeCandidates(null);
  assert.ok(
    cands.some((c) => c.toLowerCase().includes("pi-web-ui")),
    `provisioned bridge missing from candidates: ${cands.join(", ")}`,
  );
});

test("P-03 pickBridge proves a working pty bridge on this machine", async () => {
  if (!isWindows) return;
  const bash = bashCandidates()[0] ?? null;
  assert.ok(bash, "bash.exe not found");
  const result = await pickBridge(bash);
  assert.notEqual(result.bridge, null, `no bridge proven; notes: ${result.notes.join(" | ")}`);
  assert.ok(
    result.bridge?.kind === "script" || result.bridge?.kind === "conhost",
  );
  // the proven bridge must actually echo through bash (pickBridge did the
  // round-trip; assert the chosen tier label matches the kind)
  if (result.bridge?.kind === "script") {
    assert.match(result.bridge.label, /script\.exe/);
  } else {
    assert.match(result.bridge!.label, /conhost/);
  }
});
