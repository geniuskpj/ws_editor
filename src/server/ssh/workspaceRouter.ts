/** M4(7) wid-routed workspace: maps a session's `wid` to its WorkspaceAdapter.
 *  The local adapter (M0) stays the default for LOCAL_WID; ssh wids (M4) route
 *  through the ConnectionManager's SftpWorkspaceAdapter. The fs routes keep
 *  their shapes — only the adapter selection is wid-dependent. */
import type { WorkspaceAdapter } from "../../workspace/types";
import { LOCAL_WID } from "../../shared/protocol";

export interface SshWorkspaceEntry {
  /** connection identity (host:port:user) — the journal hostId */
  hostId: string;
  adapter: WorkspaceAdapter;
}

export class WorkspaceRouter {
  private readonly ssh = new Map<string, SshWorkspaceEntry>();

  constructor(private readonly local: WorkspaceAdapter) {}

  get(wid: string): WorkspaceAdapter {
    if (wid === LOCAL_WID || wid === "") return this.local;
    const entry = this.ssh.get(wid);
    if (entry === undefined) {
      // unknown wid = the connection dropped or never existed — the fs routes
      // surface a clean 409 (the UI prompts a reconnect)
      const err = new Error(`no ssh workspace for wid "${wid}"`) as Error & { status?: number };
      err.status = 409;
      throw err;
    }
    return entry.adapter;
  }

  /** hostId for the journal key (LOCAL_WID → the local namespace). */
  hostIdOf(wid: string): string {
    if (wid === LOCAL_WID || wid === "") return LOCAL_WID;
    return this.ssh.get(wid)?.hostId ?? wid;
  }

  register(wid: string, entry: SshWorkspaceEntry): void {
    this.ssh.set(wid, entry);
  }

  unregister(wid: string): void {
    this.ssh.delete(wid);
  }

  registered(): readonly string[] {
    return [...this.ssh.keys()];
  }
}
