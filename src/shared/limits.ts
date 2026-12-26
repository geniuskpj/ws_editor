/** Central resource/artifact budgets (plan.md §9.6). Decimal bytes. */
export const LIMITS = {
  /** Whole-file read cap, local + SFTP (user decision 2026-12-26). 413 above. */
  fileReadBytes: 30_000_000,
  /** Warm interactive target (ms) — measured warm, cold budget set at M3. */
  interactiveWarmMs: 150,
  /** Packaged payload cap: bundled node_modules incl. exe (user-set, supersedes 80MB). */
  executableBytes: 100_000_000,
  /** Initial-load UI JS+CSS+HTML raw bytes (excludes lazy CM language chunks). */
  uiRawBytes: 1_500_000,
  /** Same set, Brotli q11. */
  uiBrotliBytes: 400_000,
  /** Final server bundle size (incl. embedded asset manifest expansion). */
  serverJsBytes: 15_000_000,
  /** Per-directory listing cap. */
  maxListEntries: 2_000,
  /** fs.watch coalescing window (ms). */
  watchDebounceMs: 150,
} as const;
