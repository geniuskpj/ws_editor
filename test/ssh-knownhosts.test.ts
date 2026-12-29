/** M4(3) host-key pin store tests — temp dirs, no real server. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnownHosts, HostKeyChangedError } from "../src/server/ssh/knownHosts";

function tmpStore(): string {
  return join(mkdtempSync(join(tmpdir(), "wshosts-")), "known-hosts.json");
}

const FP_OLD = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const FP_NEW = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

test("first-use -> approve -> match lifecycle", async () => {
  const path = tmpStore();
  const kh = new KnownHosts(path, () => 1000);
  assert.equal(await kh.verify("h", 22, FP_OLD, "ssh-ed25519"), "first-use");
  assert.equal(await kh.approve("h", 22, FP_OLD, "ssh-ed25519"), true);
  assert.equal(await kh.verify("h", 22, FP_OLD, "ssh-ed25519"), "match");
  // persisted
  const again = new KnownHosts(path, () => 1000);
  await again.load();
  assert.equal(await again.verify("h", 22, FP_OLD, "ssh-ed25519"), "match");
  rmSync(join(path, ".."), { recursive: true, force: true });
});

test("changed key: verify rejects + old pin NOT overwritten by verify", async () => {
  const path = tmpStore();
  const kh = new KnownHosts(path, () => 1000);
  await kh.approve("h", 22, FP_OLD, "ssh-ed25519");
  assert.equal(await kh.verify("h", 22, FP_NEW, "ssh-ed25519"), "changed");
  // the store still holds the old pin (only approve() writes)
  assert.equal(await kh.verify("h", 22, FP_OLD, "ssh-ed25519"), "match");
  rmSync(join(path, ".."), { recursive: true, force: true });
});

test("CAS approve: expectedOld guards racing re-pins", async () => {
  const path = tmpStore();
  const kh = new KnownHosts(path, () => 1000);
  await kh.approve("h", 22, FP_OLD, "ssh-ed25519");
  const seen = await kh.get("h", 22);
  // (design note) approve() without expectedOld pins FIRST-USE only — a changed
  // key re-pin MUST carry the old pin the user saw (the two-step UI contract)
  const otherHost = tmpStore();
  const kh2 = new KnownHosts(otherHost, () => 1000);
  // a DIFFERENT host's pin changes under the approver (simulate the race on kh2):
  await kh2.approve("h", 22, FP_OLD, "ssh-ed25519");
  const stale = await kh2.get("h", 22);
  await kh2.approve("h", 22, FP_NEW, "ssh-ed25519", stale); // legit re-pin
  // a CAS carrying the now-STALE expectation (FP_OLD) fails
  assert.equal(await kh2.approve("h", 22, FP_OLD, "ssh-ed25519", stale), false);
  assert.equal(await kh2.verify("h", 22, FP_NEW, "ssh-ed25519"), "match");
  rmSync(join(otherHost, ".."), { recursive: true, force: true });
  // back on kh: the changed-key re-pin carries expectedOld (the pin the user saw)
  assert.equal(await kh.approve("h", 22, FP_NEW, "ssh-ed25519", seen), true);
  assert.equal(await kh.verify("h", 22, FP_NEW, "ssh-ed25519"), "match");
  rmSync(join(path, ".."), { recursive: true, force: true });
});

test("canonical keys: case + IPv6 variants share one pin", async () => {
  const path = tmpStore();
  const kh = new KnownHosts(path, () => 1000);
  await kh.approve("Example.COM", 22, FP_OLD, "ssh-ed25519");
  assert.equal(await kh.verify("example.com", 22, FP_OLD, "ssh-ed25519"), "match");
  await kh.approve("::1", 2222, FP_OLD, "ssh-ed25519");
  assert.equal(await kh.verify("::1", 2222, FP_OLD, "ssh-ed25519"), "match");
  const pins = await kh.pins();
  assert.ok(pins.every((p) => p.key === p.key.toLowerCase() || p.key.startsWith("[")));
  rmSync(join(path, ".."), { recursive: true, force: true });
});

test("fingerprint validation rejects garbage", async () => {
  const path = tmpStore();
  const kh = new KnownHosts(path, () => 1000);
  await assert.rejects(() => kh.verify("h", 22, "not-a-fp", "ssh-ed25519"), /fingerprint/);
  await assert.rejects(
    () => kh.verify("h", 22, "SHA256:=======================================", "ssh-ed25519"),
    /fingerprint/,
  );
  rmSync(join(path, ".."), { recursive: true, force: true });
});

test("corrupt store -> .corrupt + empty start", async () => {
  const path = tmpStore();
  writeFileSync(path, "{ not json !!!");
  const kh = new KnownHosts(path, () => 1000);
  assert.equal(await kh.verify("h", 22, FP_OLD, "ssh-ed25519"), "first-use");
  assert.ok(existsSync(`${path}.corrupt`), "corrupt file preserved");
  rmSync(join(path, ".."), { recursive: true, force: true });
});

test("HostKeyChangedError carries old+new fingerprints", () => {
  const e = new HostKeyChangedError("h", 22, FP_OLD, FP_NEW, "ssh-ed25519", "ssh-rsa");
  assert.equal(e.oldFp, FP_OLD);
  assert.equal(e.newFp, FP_NEW);
  assert.equal(e.oldAlg, "ssh-rsa");
  assert.equal(e.name, "HostKeyChangedError");
});

test("remove(key) deletes the pin", async () => {
  const path = tmpStore();
  const kh = new KnownHosts(path, () => 1000);
  await kh.approve("h", 22, FP_OLD, "ssh-ed25519");
  assert.equal(await kh.remove("h:22"), true);
  assert.equal(await kh.verify("h", 22, FP_OLD, "ssh-ed25519"), "first-use");
  rmSync(join(path, ".."), { recursive: true, force: true });
});
