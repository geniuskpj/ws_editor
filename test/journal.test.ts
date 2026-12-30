/** JournalStore unit tests (planm1.md §8). Covers rev monotonicity, DELETE
 *  tombstones (neon missed-risk), corrupt-file tolerance, sweep, prune. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, utimes, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { JournalStore, type JournalEntry } from "../src/journal/journal";

function makeEntry(rev: number, overrides?: Partial<JournalEntry>): JournalEntry {
  const key = overrides?.key ?? { wid: "local", windowId: "win-test", path: "a/b.txt" };
  return {
    key,
    path: key.path,
    base: overrides?.base ?? { mtimeMs: 100, size: 3, sha256: null },
    text: overrides?.text ?? "abc",
    cursor: 0,
    scroll: 0,
    rev,
    saved: false,
    updatedAt: overrides?.updatedAt ?? Date.now(),
  };
}

async function withStore(maxTotalBytes?: number): Promise<{ store: JournalStore; dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wsed-journal-"));
  const store = new JournalStore(dir, maxTotalBytes);
  return { store, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("J-01 put/list/remove round-trip", async () => {
  const { store, cleanup } = await withStore();
  try {
    const r1 = await store.put(makeEntry(1));
    assert.deepEqual(r1, { accepted: true, rev: 1 });
    const entries = await store.list("win-test");
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.text, "abc");
    assert.equal(entries[0]?.key.path, "a/b.txt");
    assert.equal(await store.remove({ wid: "local", windowId: "win-test", path: "a/b.txt" }, 1), true);
    assert.equal((await store.list("win-test")).length, 0);
  } finally {
    await cleanup();
  }
});

test("J-02 rev monotonicity: older-or-equal rejected with existing rev", async () => {
  const { store, cleanup } = await withStore();
  try {
    const key = { wid: "local", windowId: "win-test", path: "x.txt" };
    assert.equal((await store.put(makeEntry(1, { key }))).accepted, true);
    const again = await store.put(makeEntry(1, { key, text: "newer" }));
    assert.deepEqual(again, { accepted: false, rev: 1 });
    assert.equal((await store.put(makeEntry(2, { key, text: "newer" }))).accepted, true);
    const stale = await store.put(makeEntry(0, { key }));
    assert.deepEqual(stale, { accepted: false, rev: 2 });
    const listed = await store.list("win-test");
    assert.equal(listed[0]?.text, "newer");
    assert.equal(await store.peekRev(key), 2);
  } finally {
    await cleanup();
  }
});

test("J-03 DELETE tombstone blocks stale in-flight PUT (neon missed-risk)", async () => {
  const { store, cleanup } = await withStore();
  try {
    const key = { wid: "local", windowId: "win-test", path: "y.txt" };
    await store.put(makeEntry(1, { key }));
    assert.equal(await store.remove(key, 1), true);
    const stale = await store.put(makeEntry(1, { key, text: "resurrected" }));
    assert.deepEqual(stale, { accepted: false, rev: 1 });
    assert.equal(await store.peekRev(key), 1);
    assert.equal((await store.put(makeEntry(2, { key, text: "fresh" }))).accepted, true);
  } finally {
    await cleanup();
  }
});

test("J-04 corrupt JSON files are skipped by list()", async () => {
  const { store, dir, cleanup } = await withStore();
  try {
    await store.put(makeEntry(1));
    const winDir = path.join(dir, "win-test");
    await writeFile(path.join(winDir, "corrupt.json"), "{not json at all");
    const entries = await store.list("win-test");
    assert.equal(entries.length, 1);
  } finally {
    await cleanup();
  }
});

test("J-05 sweep removes old orphan temps, keeps fresh ones", async () => {
  const { store, dir, cleanup } = await withStore();
  try {
    const winDir = path.join(dir, "win-test");
    await mkdir(winDir, { recursive: true });
    const oldTmp = path.join(winDir, "abc.json.tmp-111-old");
    const newTmp = path.join(winDir, "def.json.tmp-111-new");
    await writeFile(oldTmp, "junk");
    await writeFile(newTmp, "junk");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(oldTmp, old, old);
    await store.sweep();
    const names = (await readdir(winDir)).sort();
    assert.ok(!names.includes("abc.json.tmp-111-old"));
    assert.ok(names.includes("def.json.tmp-111-new"));
  } finally {
    await cleanup();
  }
});

test("J-06 prune: over-cap removes oldest first, protects recent (10min)", async () => {
  const { store, dir, cleanup } = await withStore(400);
  try {
    const keyOld = { wid: "local", windowId: "win-test", path: "old.txt" };
    const keyNew = { wid: "local", windowId: "win-test", path: "new.txt" };
    await store.put(makeEntry(1, { key: keyOld, updatedAt: Date.now() - 2 * 60 * 60 * 1000, text: "old-payload-" + "0".repeat(60) }));
    await store.put(makeEntry(1, { key: keyNew, updatedAt: Date.now(), text: "new-payload-" + "0".repeat(60) }));
    await store.sweep();
    const names = (await readdir(path.join(dir, "win-test"))).sort();
    const hashes = names.filter((n) => n.endsWith(".json"));
    assert.equal(hashes.length, 1, "one entry should survive: " + names.join(","));
    const surviving = JSON.parse(await readFile(path.join(dir, "win-test", hashes[0] ?? ""), "utf8")) as { path: string };
    assert.equal(surviving.path, "new.txt");
  } finally {
    await cleanup();
  }
});

test("J-07 untrusted windowId is sanitized (no traversal)", async () => {
  const { store, dir, cleanup } = await withStore();
  try {
    const key = { wid: "local", windowId: "../evil", path: "z.txt" };
    await store.put(makeEntry(1, { key }));
    const entries = await store.list("../evil");
    assert.equal(entries.length, 1);
    const rootDirs = (await readdir(dir)).filter((n) => !n.startsWith("wsed"));
    assert.ok(!rootDirs.includes("evil"), "no escaped directory");
    assert.ok(rootDirs.every((n) => n.startsWith("w_")), "sanitized dir used: " + rootDirs.join(","));
  } finally {
    await cleanup();
  }
});
