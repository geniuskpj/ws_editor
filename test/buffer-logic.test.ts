/** Pure buffer-management decisions (planm1.md §8) — debounce scale, eviction,
 *  stale-load guard. */
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEBOUNCE_MAX_WAIT_MS,
  debounceFor,
  effectiveBytes,
  evictCandidates,
  isStaleLoad,
  type HotBuffer,
} from "../src/ui/buffer-logic";

test("BL-01 debounce scales by size", () => {
  assert.equal(debounceFor(0), 1_000);
  assert.equal(debounceFor(262_144), 1_000);
  assert.equal(debounceFor(262_145), 2_000);
  assert.equal(debounceFor(1_048_576), 2_000);
  assert.equal(debounceFor(5_242_881), 10_000);
});

test("BL-02 debounce has a max-wait ceiling constant (starvation guard)", () => {
  assert.ok(DEBOUNCE_MAX_WAIT_MS >= 10_000);
  assert.ok(DEBOUNCE_MAX_WAIT_MS <= 30_000);
});

test("BL-03 effectiveBytes inflates by 8x (Lezer+history)", () => {
  assert.equal(effectiveBytes(0), 0);
  assert.equal(effectiveBytes(-5), 0);
  assert.equal(effectiveBytes(100), 800);
});

function hot(partial: Partial<HotBuffer> & { key: string }): HotBuffer {
  return {
    rawBytes: 100,
    dirty: false,
    journaled: false,
    active: false,
    lastUseMs: 0,
    ...partial,
  };
}

test("BL-04 under budget -> no evictions", () => {
  const hotSet = [hot({ key: "a", rawBytes: 10 }), hot({ key: "b", rawBytes: 10 })];
  assert.deepEqual(evictCandidates(hotSet, 1_000_000), []);
});

test("BL-05 over budget: clean evicted LRU-first, active skipped", () => {
  const hotSet = [
    hot({ key: "active", rawBytes: 900, active: true }),
    hot({ key: "recent", rawBytes: 100, lastUseMs: 200 }),
    hot({ key: "old", rawBytes: 100, lastUseMs: 100 }),
  ];
  // total effective 8800 > budget 800; active skipped; both clean go (7200 still > 800)
  assert.deepEqual(evictCandidates(hotSet, 800), ["old", "recent"]);
});

test("BL-06 dirty&&!journaled never evicted; journaled dirty is second tier", () => {
  const hotSet = [
    hot({ key: "locked", rawBytes: 500, dirty: true, journaled: false, lastUseMs: 50 }),
    hot({ key: "dirty-ok", rawBytes: 100, dirty: true, journaled: true, lastUseMs: 200 }),
    hot({ key: "clean-a", rawBytes: 100, lastUseMs: 300 }),
    hot({ key: "clean-b", rawBytes: 100, lastUseMs: 100 }),
  ];
  // effective total = 4000 + 800*3 = 6400. Budget 5600: one clean (oldest) leaves 5600.
  assert.deepEqual(evictCandidates(hotSet, 5_600), ["clean-b"]);
  // Budget 4000: clean-b, clean-a, then dirty-ok; locked (unjournaled dirty) survives.
  assert.deepEqual(evictCandidates(hotSet, 4_000), ["clean-b", "clean-a", "dirty-ok"]);
});

test("BL-07 stale-load guard compares wid+path+rev", () => {
  const want = { wid: "local", path: "a.txt", rev: 3 };
  assert.equal(isStaleLoad({ wid: "local", path: "a.txt", rev: 3 }, want), false);
  assert.equal(isStaleLoad({ wid: "local", path: "a.txt", rev: 2 }, want), true);
  assert.equal(isStaleLoad({ wid: "ssh:x", path: "a.txt", rev: 3 }, want), true);
  assert.equal(isStaleLoad({ wid: "local", path: "b.txt", rev: 3 }, want), true);
});
