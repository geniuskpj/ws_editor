/** Workspace contract (plan.md §10.3 / D3). Local fs in M0; ssh2/SFTP (transport
 *  A) in M4; ws agent daemon (transport B, D8) in M4b — all behind this one
 *  interface, namespaced by `wid` (shared/protocol.ts LOCAL_WID, "ssh:*", "agent:*").
 *  Errors surface as AppError: 403 containment, 404, 409 mtime conflict,
 *  413 >30MB, 415 binary. */
export interface FileStat {
  kind: "file" | "directory";
  size: number;
  mtimeMs: number;
}

export interface FileEntry extends FileStat {
  name: string;
}

export interface WatchEvent {
  kind: "change" | "rename";
  /** slash-normalized rel path, or null when the platform drops the name. */
  filename: string | null;
}

export interface WorkspaceAdapter {
  list(path: string): Promise<FileEntry[]>;
  read(path: string): Promise<Uint8Array>;
  /** Whole-file write (plan §9). `expectedMtimeMs` turns save into
   *  conflict-checked: drift -> 409 AppError.conflict. */
  write(path: string, data: Uint8Array, expectedMtimeMs?: number): Promise<FileStat>;
  stat(path: string): Promise<FileStat>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Files only for M0; directories must be empty (empty dirs deleted via rmdir). */
  delete(path: string): Promise<void>;
  /** Subscribe to recursive change events under `path`; returns unsubscribe. */
  watch(path: string, fn: (e: WatchEvent) => void): Promise<() => void>;
}
