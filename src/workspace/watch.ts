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
  #cleanups = new Set<() => void>(); // (ds A2 #3) dispose must run full cleanups
  #disposed = false; // (neon-small) an in-flight watch() must not register after dispose

  async watch(
    policy: ContainmentPolicy,
    rel: string,
    fn: (e: WatchEvent) => void,
  ): Promise<() => void> {
    const dir = await resolveContained(policy, rel);
    if (this.#disposed) {
      // (neon-small #1) dispose() ran while resolveContained was in flight —
      // registering now would leak a live watcher past teardown
      return () => {};
    }
    const pending = new Map<string, "change" | "rename">();
    let timer: NodeJS.Timeout | null = null;
    let stopped = false; // (ds A2 #3) no callbacks after teardown
    const flush = (): void => {
      timer = null;
      if (stopped) return;
      for (const [filename, kind] of pending) {
        fn({ kind, filename: filename === "\0" ? null : filename });
      }
      pending.clear();
    };
    const w = watch(dir, { recursive: true }, (_event, filename) => {
      if (stopped) return;
      const name = filename === null ? "\0" : filename.replace(/\\/g, "/");
      // (ds A2 #4) rename-priority merge: a create/delete/rename must not be
      // downgraded to "change" by a later modify for the same file
      pending.set(name, _event === "rename" || pending.get(name) === "rename" ? "rename" : "change");
      if (timer === null) timer = setTimeout(flush, LIMITS.watchDebounceMs);
    });
    w.on("error", (err: NodeJS.ErrnoException) => {
      // overflow / unexpected error: surface a refresh-all VIA the debounce
      // path (ds A2 #5) — a direct fn() call storms the client, and the dead
      // watcher must be torn down, not left in the set
      log.error(`[watch] ${err.message}`);
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending.clear();
      w.close();
      this.#watchers.delete(w);
      this.#cleanups.delete(cleanup); // (neon-small #2) dead cleanup must not linger
      fn({ kind: "rename", filename: null });
    });
    this.#watchers.add(w);
    const cleanup = (): void => {
      if (stopped) return; // (neon-small #2) error path already tore down
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending.clear();
      w.close();
      this.#watchers.delete(w);
      this.#cleanups.delete(cleanup);
    };
    this.#cleanups.add(cleanup);
    return cleanup;
  }

  dispose(): void {
    this.#disposed = true; // (neon-small #1) block in-flight watch() registration
    // (ds A2 #3) route through the cleanups — timers and pending maps die too
    for (const stop of [...this.#cleanups]) stop();
    this.#cleanups.clear();
    for (const w of this.#watchers) w.close();
    this.#watchers.clear();
  }
}
