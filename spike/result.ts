/** Spike report schema (plan.md §10.5). Bundling success ≠ compatibility;
 *  runtime success ≠ compiled success — each column is measured separately. */
export type SpikeStatus = "PASS" | "FAIL" | "SKIP" | "BLOCKED" | "NOT_RUN";

export interface SpikeResult {
  capability: string;
  status: SpikeStatus;
  durationMs?: number;
  note?: string;
}

export interface CompatibilityReport {
  timestamp: string;
  operatingSystem: string;
  runtime: string;
  runtimeVersion: string;
  libraryVersion: string;
  compiled: boolean;
  results: SpikeResult[];
}

export const SPIKE_CAPABILITIES = [
  "handshake",
  "auth-password",
  "auth-key",
  "auth-agent",
  "sftp-readdir",
  "sftp-read",
  "sftp-write",
  "sftp-stat",
  "pty-shell",
  "pty-resize",
  "reconnect",
  "cleanup",
] as const;
export type SpikeCapability = (typeof SPIKE_CAPABILITIES)[number];

export interface ReportFields {
  runtime: string;
  runtimeVersion: string;
  libraryVersion: string;
  compiled: boolean;
}

export function emptyReport(fields: ReportFields): CompatibilityReport {
  return {
    timestamp: new Date().toISOString(),
    operatingSystem: `${process.platform} ${process.arch}`,
    runtime: fields.runtime,
    runtimeVersion: fields.runtimeVersion,
    libraryVersion: fields.libraryVersion,
    compiled: fields.compiled,
    results: SPIKE_CAPABILITIES.map((capability) => ({ capability, status: "NOT_RUN" })),
  };
}

export interface SpikeSummary {
  pass: number;
  fail: number;
  skip: number;
  blocked: number;
  notRun: number;
  overall: "PASS" | "FAIL" | "INCOMPLETE";
}

/** Overall PASS only when every capability is PASS or SKIP (only auth-agent is
 *  legitimately skippable). NOT_RUN/BLOCKED can never yield PASS (SP-06). */
export function summarize(report: CompatibilityReport): SpikeSummary {
  const s: SpikeSummary = { pass: 0, fail: 0, skip: 0, blocked: 0, notRun: 0, overall: "PASS" };
  for (const r of report.results) {
    if (r.status === "PASS") s.pass++;
    else if (r.status === "FAIL") s.fail++;
    else if (r.status === "SKIP") s.skip++;
    else if (r.status === "BLOCKED") s.blocked++;
    else s.notRun++;
  }
  if (s.fail > 0) s.overall = "FAIL";
  else if (s.notRun > 0 || s.blocked > 0) s.overall = "INCOMPLETE";
  return s;
}
