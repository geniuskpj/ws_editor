/** Pure buffer-management decision functions (plan.md §9 Q3, §12) — no DOM/CM6
 *  imports so they unit-test in node. neon M1 core code, lightly adapted. */

/** Size-scaled journal debounce (plan §9 Q2: never 30MB posts every 1-2s). */
export function debounceFor(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 262_144) return 1_000; // (neon-small) NaN fell through to 10s
  if (bytes <= 1_048_576) return 2_000;
  if (bytes <= 5_242_880) return 5_000;
  return 10_000;
}

/** Ceiling since the FIRST unflushed edit — continuous typing must not starve
 *  crash recovery indefinitely (neon plan-review risk). The journal client
 *  computes: wait = min(debounceFor(bytes), maxWaitSinceFirstDirty). */
export const DEBOUNCE_MAX_WAIT_MS = 15_000;

/** Lezer trees + undo history inflate resident memory ~5-10x over raw text. */
export function effectiveBytes(rawBytes: number): number {
  // (neon-small) NaN would poison every `<=` comparison below and evict the
  // whole hot set — treat non-finite as 0
  if (!Number.isFinite(rawBytes) || rawBytes <= 0) return 0;
  return rawBytes * 8;
}

export interface HotBuffer {
  key: string;
  rawBytes: number;
  dirty: boolean;
  journaled: boolean;
  active: boolean;
  lastUseMs: number;
}

function compareLru(a: HotBuffer, b: HotBuffer): number {
  // (neon-small) NaN lastUseMs breaks sort transitivity — push non-finite first
  const aFin = Number.isFinite(a.lastUseMs);
  const bFin = Number.isFinite(b.lastUseMs);
  if (aFin && bFin && a.lastUseMs !== b.lastUseMs) return a.lastUseMs - b.lastUseMs;
  if (aFin !== bFin) return aFin ? 1 : -1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Eviction order: clean LRU-first, then dirty-with-journal-ACK LRU-first.
 *  active is never evicted; dirty&&!journaled is never evicted (plan §9 Q2). */
export function evictCandidates(
  hot: Iterable<HotBuffer>,
  budgetEffectiveBytes: number,
): string[] {
  const buffers = Array.from(hot);
  let remaining = 0;
  const clean: HotBuffer[] = [];
  const dirtyJournaled: HotBuffer[] = [];
  for (const buf of buffers) {
    remaining += effectiveBytes(buf.rawBytes);
    if (buf.active) continue;
    if (!buf.dirty) clean.push(buf);
    else if (buf.journaled) dirtyJournaled.push(buf);
  }
  if (remaining <= budgetEffectiveBytes) return [];
  clean.sort(compareLru);
  dirtyJournaled.sort(compareLru);
  const evicted: string[] = [];
  for (const tier of [clean, dirtyJournaled]) {
    for (const buf of tier) {
      if (remaining <= budgetEffectiveBytes) return evicted;
      evicted.push(buf.key);
      remaining -= effectiveBytes(buf.rawBytes);
    }
  }
  return evicted;
}

/** An async load must not land on the wrong buffer (single-view + slow fetch). */
export function isStaleLoad(
  cur: { wid: string; path: string; rev: number },
  want: { wid: string; path: string; rev: number },
): boolean {
  return cur.wid !== want.wid || cur.path !== want.path || cur.rev !== want.rev;
}
