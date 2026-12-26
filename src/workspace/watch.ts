/** Local recursive fs.watch with a 150ms coalescing window (plan.md D4, M0).
 *  Windows: recursive is native. On Linux, fs.watch recursion is not
 *  guaranteed — M0 targets the Windows dev box; the client's manual refresh
 *  stays the fallback everywhere. */
import { watch, type FSWatcher } from "node:fs";
import { LIMITS } from "../shared/limits";
import { log } from "../shared/log";
import { resolveContained, type ContainmentPolicy } from "./containment";
import type { WatchEvent } from "./types";

export class WorkspaceWatcher {
  #watchers = new Set<FSWatcher>();

  async watch(
    policy: ContainmentPolicy,
    rel: string,
    fn: (e: WatchEvent) => void,
  ): Promise<() => void> {
    const dir = await resolveContained(policy, rel);
    const pending = new Map<string, "change" | "rename">();
    let timer: NodeJS.Timeout | null = null;
    const flush = (): void => {
      timer = null;
      for (const [filename, kind] of pending) {
        fn({ kind, filename: filename === "\0" ? null : filename });
      }
      pending.clear();
    };
    const w = watch(dir, { recursive: true }, (_event, filename) => {
      const name = filename === null ? "\0" : filename.replace(/\\/g, "/");
      pending.set(name, "change"); // fs.watch collapses create/modify; rename kept simple
      if (timer === null) timer = setTimeout(flush, LIMITS.watchDebounceMs);
    });
    w.on("error", (err: NodeJS.ErrnoException) => {
      // overflow / unexpected error: surface a refresh-all so the client reloads
      log.error(`[watch] ${err.message}`);
      fn({ kind: "rename", filename: null });
    });
    this.#watchers.add(w);
    return () => {
      w.close();
      this.#watchers.delete(w);
      if (timer !== null) clearTimeout(timer);
    };
  }

  dispose(): void {
    for (const w of this.#watchers) w.close();
    this.#watchers.clear();
  }
}
