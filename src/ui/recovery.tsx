/** Recovery panel (planm1.md §5, §7) — lists unflushed journal entries left
 *  behind by a crashed / hard-killed browser. Pure view: fetching entries and
 *  computing `drift` (journal base vs current stat) live in the journal client
 *  and App shell. Empty list renders nothing (no empty chrome on clean boots). */
import { h } from "preact";
import { useState } from "preact/hooks";

export interface RecoveryEntry {
  path: string;
  /** epoch milliseconds of the journal write (formatted with toLocaleString) */
  updatedAt: number;
  /** raw byte size of the journaled text */
  size: number;
  /** true when the file on disk no longer matches the journal base (mtime/size/sha) */
  drift: boolean;
}

export interface RecoveryPanelProps {
  entries: RecoveryEntry[];
  onRestore: (path: string) => void;
  onDiscard: (path: string) => void;
  onClose: () => void;
  /** path with an in-flight restore/discard — disables ALL action buttons
   *  (neon t2-1: duplicate clicks must not double-fire journal ops) */
  busy?: string | null;
}

function formatTime(updatedAt: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return "—";
  const d = new Date(updatedAt);
  if (Number.isNaN(d.getTime())) return "—";
  try {
    return d.toLocaleString();
  } catch {
    return d.toISOString();
  }
}

function formatSize(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 ** 3) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / 1024 ** 3).toFixed(1)} GB`; // journal cap is 200MB but be safe (neon NIT)
}

export function RecoveryPanel(props: RecoveryPanelProps) {
  // Discard is destructive (the journal copy may be the ONLY copy) — two-step
  // confirm: first click arms the row, second click within the panel fires.
  const [armed, setArmed] = useState<string | null>(null);
  const entries = props.entries;
  if (entries.length === 0) return null;

  return (
    <div
      class="recovery-panel"
      role="dialog"
      aria-modal="false"
      aria-label="journal recovery"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose(); // neon NIT
      }}
    >
      <div class="recovery-header">
        <h2 class="recovery-title">{`복구할 항목 ${entries.length}개`}</h2>
        <button
          type="button"
          class="recovery-close"
          onClick={() => props.onClose()}
          aria-label="close recovery panel"
          title="close"
        >
          {"닫기"}
        </button>
      </div>

      <ul class="recovery-list">
        {entries.map((entry) => (
          <li class="recovery-item" key={entry.path} data-path={entry.path} data-drift={entry.drift ? "true" : "false"}>
            <div class="recovery-meta">
              <span class="recovery-path" title={entry.path}>
                {entry.path}
              </span>
              <span class="recovery-time" title="journal updated at">
                {formatTime(entry.updatedAt)}
              </span>
              <span class="recovery-size" title="journaled size">
                {formatSize(entry.size)}
              </span>
              {entry.drift ? (
                <span class="recovery-drift" title="file changed on disk" aria-label="file changed on disk">
                  {"파일 변경 감지"}
                </span>
              ) : null}
            </div>

            <div class="recovery-actions">
              <button
                type="button"
                class="recovery-restore"
                disabled={props.busy != null}
                onClick={() => props.onRestore(entry.path)}
                title={
                  entry.drift
                    ? "restore journal text — OVERWRITES the newer file on disk" // neon R-4
                    : "restore journal text as a dirty buffer"
                }
              >
                {"Restore"}
              </button>
              <button
                type="button"
                class={armed === entry.path ? "recovery-discard recovery-discard-armed" : "recovery-discard"}
                disabled={props.busy != null}
                onClick={() => {
                  // destructive: the journal copy may be the ONLY copy (neon R-3)
                  if (armed === entry.path) {
                    setArmed(null);
                    props.onDiscard(entry.path);
                  } else {
                    setArmed(entry.path);
                  }
                }}
                title={armed === entry.path ? "click again to permanently delete" : "delete this journal entry"}
              >
                {armed === entry.path ? "삭제 확인" : "Discard"}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
