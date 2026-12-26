/** Local terminal capability stub (M0). The real hub lands in M2 using the
 *  pi-web-ui bridge tiers: MSYS2 script.exe PTY -> conhost ConPTY -> pipes
 *  (no node-pty, no native builds), ring-buffer replay, 30ms flush. */
import { AppError } from "../shared/errors";
import type {
  TerminalCapabilities,
  TerminalHub,
  TerminalInfo,
  TerminalSession,
  TerminalSessionOptions,
} from "./types";

export class LocalTerminal implements TerminalHub {
  capabilities(): TerminalCapabilities {
    return { interactive: false, resize: false, replay: false };
  }

  sessions(): readonly TerminalInfo[] {
    return [];
  }

  async open(_opts: TerminalSessionOptions): Promise<TerminalSession> {
    throw AppError.notImplemented("local terminal lands in M2 (plan.md milestones)");
  }

  async reset(_id: string): Promise<void> {
    throw AppError.notImplemented("M2");
  }

  async close(_id: string): Promise<void> {
    throw AppError.notImplemented("M2");
  }

  async dispose(): Promise<void> {}
}
