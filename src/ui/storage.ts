/** Versioned localStorage persistence (plan.md D7). UI state only — never
 *  credentials beyond the loopback token the user pasted, never file contents
 *  (those belong to the disk-backed buffer journal, plan §9 Q2, M1). */
const KEY = "wsed.state.v1";

export interface UiState {
  token?: string;
  lastPath?: string;
}

export function loadState(): UiState {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as Partial<UiState>;
    const out: UiState = {};
    if (typeof parsed.token === "string") out.token = parsed.token;
    if (typeof parsed.lastPath === "string") out.lastPath = parsed.lastPath;
    return out;
  } catch {
    return {};
  }
}

export function saveState(patch: UiState): void {
  const prev = loadState();
  const next: UiState = {
    ...(prev.token !== undefined ? { token: prev.token } : {}),
    ...(prev.lastPath !== undefined ? { lastPath: prev.lastPath } : {}),
    ...(patch.token !== undefined ? { token: patch.token } : {}),
    ...(patch.lastPath !== undefined ? { lastPath: patch.lastPath } : {}),
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* quota / private mode — state is best-effort */
  }
}
