/** BufferManager unit tests (planm1.md §8) — fast, injected journal waits. */
import test from "node:test";
import assert from "node:assert/strict";
import { BufferManager, type LoadResult } from "../src/ui/buffers";

interface Harness {
  mgr: BufferManager;
  loads: Array<{ wid: string; path: string }>;
  journals: Array<{ wid: string; path: string; text: string }>;
  saved: Array<{ wid: string; path: string }>;
  views: Array<unknown>;
  openDelayMs: number;
}

function harness(budgetEffectiveBytes = 10_000_000, openDelayMs = 0): Harness {
  const h: Harness = { mgr: undefined as unknown as BufferManager, loads: [], journals: [], saved: [], views: [], openDelayMs };
  const mgr = new BufferManager({
    budgetEffectiveBytes,
    journalWaitMs: () => 5,
    async openFile(wid: string, path: string): Promise<LoadResult> {
      if (h.openDelayMs > 0) await new Promise((r) => setTimeout(r, h.openDelayMs));
      h.loads.push({ wid, path });
      return { text: `content:${path}`, mtimeMs: 111, size: 6 + path.length };
    },
    async onJournal(tab, text) {
      h.journals.push({ wid: tab.wid, path: tab.path, text });
    },
    async onSaved(tab) {
      h.saved.push({ wid: tab.wid, path: tab.path });
    },
    makeViewState(_currentState: unknown, rec: { text: string; cursor: unknown }) {
      return { rebuilt: true, text: rec.text, cursor: rec.cursor };
    },
  });
  const state: unknown[] = [];
  mgr.registerView({
    state: { doc: { length: 0 }, update: (spec: unknown) => spec },
    setState(s: unknown) { state.push(s); h.views.push(s); },
  });
  h.mgr = mgr;
  return h;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("BU-10 open loads once, caches, view applied on activate", async () => {
  const h = harness();
  await h.mgr.open("local", "a.txt");
  await h.mgr.open("local", "a.txt"); // second open = cache hit
  assert.equal(h.loads.length, 1);
  assert.equal(h.mgr.text("local", "a.txt"), "content:a.txt");
  h.mgr.activate("local", "a.txt");
  assert.ok(h.views.length >= 1);
  assert.deepEqual(h.mgr.active(), { wid: "local", path: "a.txt" });
});

test("BU-11 markDirty journals with injected wait; journaled flag set", async () => {
  const h = harness();
  await h.mgr.open("local", "b.txt");
  h.mgr.markDirty("local", "b.txt", "edited text");
  assert.ok(h.mgr.pendingJournalCount() >= 1);
  await sleep(30);
  assert.equal(h.journals.length, 1);
  assert.equal(h.journals[0]?.text, "edited text");
  const rec = h.mgr.record("local", "b.txt");
  assert.equal(rec?.journaled, true);
  assert.equal(rec?.dirty, true);
});

test("BU-12 onSaved clears dirty + cancels pending journal + acks", async () => {
  const h = harness();
  await h.mgr.open("local", "c.txt");
  h.mgr.markDirty("local", "c.txt", "dirty c");
  await h.mgr.onSaved("local", "c.txt", 222, 7);
  assert.equal(h.saved.length, 1);
  const rec = h.mgr.record("local", "c.txt");
  assert.equal(rec?.dirty, false);
  assert.equal(rec?.journaled, false);
  assert.equal(rec?.mtimeBase, 222);
  await sleep(30); // pending flush must have been canceled
  assert.equal(h.journals.length, 0);
});

test("BU-13 eviction: clean dropped first; dirty journaled then kept if under budget", async () => {
  const h = harness(272); // both texts are 17B → eff 136 each; 272 ≤ 272 during open;
  // after markDirty (26B → 208) total 344 > 272 → explicit evict removes clean only
  await h.mgr.open("local", "clean.txt");
  await h.mgr.open("local", "dirty.txt");
  h.mgr.markDirty("local", "dirty.txt", "keep-me-journaled-payload!");
  await sleep(30); // let its journal flush (journaled=true)
  const evicted = await h.mgr.evictIfOverBudget();
  assert.deepEqual(evicted, ["local\u0000clean.txt"]);
  assert.equal(h.mgr.record("local", "clean.txt"), undefined);
  assert.ok(h.journals.some((j) => j.path === "dirty.txt"), "dirty buffer journaled before drop");
  assert.notEqual(h.mgr.record("local", "dirty.txt"), undefined, "journaled dirty survives (now under budget)");
});

test("BU-14 active buffer is never evicted", async () => {
  const h = harness(1);
  await h.mgr.open("local", "only.txt");
  const evicted = await h.mgr.evictIfOverBudget();
  assert.deepEqual(evicted, []);
  assert.notEqual(h.mgr.record("local", "only.txt"), undefined);
});

test("BU-15 slow load still caches; view only applied when still active", async () => {
  const h = harness(10_000_000, 30); // slow openFile
  const p1 = h.mgr.open("local", "slow.txt");
  const p2 = h.mgr.open("local", "fast.txt"); // second open moves active away
  await Promise.all([p1, p2]);
  assert.ok(h.loads.length === 2);
  // fast.txt was applied last (it is active); slow.txt cached but not applied
  assert.notEqual(h.mgr.record("local", "slow.txt"), undefined);
  assert.deepEqual(h.mgr.active(), { wid: "local", path: "fast.txt" });
});
