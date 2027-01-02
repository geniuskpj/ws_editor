/** (user decision: terminal opens on BUTTON CLICK) A terminal hub that does NO
 *  startup work: the pty probe runs ONCE, lazily, on the first session-open
 *  request — with a hard wall-clock budget so a hanging probe (the GUI-spawned
 *  server has no console for script.exe/conhost) can never stall the click.
 *  Probe success → the pty tier; probe failure/hang/timeout → the pipes tier
 *  (pi-web-ui's documented headless tier). The result is cached for the
 *  process lifetime. */
import { AppError } from "../shared/errors";
import { LocalTerminal, type LocalTerminalOpts } from "./local";
import { pickBridge, bashCandidates } from "./probe";
import type { Bridge } from "./probe";

const PROBE_BUDGET_MS = 12_000; // 8s probe timeout + slack

export class LazyTerminalHub {
  private local: LocalTerminal | null = null;
  private initPromise: Promise<LocalTerminal> | null = null;

  constructor(private readonly workspaceRoot: string) {}

  /** Probes once (cached); hard-timeout → pipes fallback. */
  private async ensure(): Promise<LocalTerminal> {
    if (this.local !== null) return this.local;
    if (this.initPromise !== null) return this.initPromise;
    this.initPromise = this.init().catch((err: unknown) => {
      this.initPromise = null; // retryable on the next click
      throw err;
    });
    return this.initPromise;
  }

  private async init(): Promise<LocalTerminal> {
    const bash = bashCandidates()[0] ?? null;
    const bridge = await this.pickBridgeWithBudget(bash);
    this.local = new LocalTerminal({
      bridge,
      bashPath: bash ?? "bash",
      workspaceRoot: this.workspaceRoot,
    });
    return this.local;
  }

  /** pickBridge with a hard wall-clock budget — a hanging probe rejects. */
  private async pickBridgeWithBudget(bash: string | null): Promise<Bridge> {
    const probePromise = pickBridge(bash);
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new AppError(503, "probe_timeout", "pty probe exceeded its budget")), PROBE_BUDGET_MS),
    );
    try {
      const result = await Promise.race([probePromise, timeout]);
      if (result.bridge !== null) return result.bridge;
      // no bridge proven → the pipes tier still gives a usable shell
      return { kind: "pipes", exe: bash ?? "bash", label: "pipes (probe found no pty)" };
    } catch {
      // probe hung or errored → pipes fallback (documented tier)
      return { kind: "pipes", exe: bash ?? "bash", label: "pipes (probe failed)" };
    }
  }

  async open(opts: { cols: number; rows: number }) {
    const local = await this.ensure();
    return local.open(opts);
  }

  sessions() {
    return this.local?.sessions() ?? [];
  }

  /** (routes) direct session lookup for the WS attach frame. */
  session(id: string): import("./local").LocalSession | null {
    return this.local?.session(id) ?? null;
  }

  async close(id: string): Promise<void> {
    await this.local?.close(id);
  }

  async reset(id: string): Promise<void> {
    await this.local?.reset(id);
  }

  async dispose(): Promise<void> {
    await this.local?.dispose();
  }

  capabilities() {
    // before the first open, report the LOCAL shape (the dock renders normally)
    return this.local?.capabilities() ?? { interactive: true, resize: true, replay: true };
  }
}
