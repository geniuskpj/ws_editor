import type { JSX } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";

export interface WsFileEntry {
  name: string;
  kind: "file" | "directory";
  size: number;
  mtimeMs: number;
}

export interface FileTreeProps {
  onOpenFile: (path: string) => void;
  refreshSignal: number;
  showHidden: boolean;
  /** (planm1 §7 gap) fire after rename/delete so the app can reload the file */
  onMutated?: (kind: "renamed" | "deleted", from: string, to?: string) => void;
}

function readAuthToken(): string {
  try {
    const raw = localStorage.getItem("wsed.state.v1");
    if (!raw) return "";
    const parsed = JSON.parse(raw) as { token?: string };
    return parsed.token ?? "";
  } catch {
    return ""; // DEBUG-LATER: surface auth state errors
  }
}

function joinPath(dir: string, name: string): string {
  return dir === "." ? name : `${dir}/${name}`;
}

function dirOf(filePath: string): string {
  const cut = filePath.lastIndexOf("/");
  return cut === -1 ? "." : filePath.slice(0, cut);
}

async function fetchDir(dirPath: string): Promise<WsFileEntry[]> {
  const token = readAuthToken();
  const res = await fetch(`/api/ws/files?path=${encodeURIComponent(dirPath)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: "no-store", // (ds A2 #8) a cached listing defeats refreshSignal
  });
  if (!res.ok) throw new Error(`fetchDir failed: ${res.status}`);
  const data = (await res.json()) as { entries?: WsFileEntry[] };
  if (!Array.isArray(data?.entries)) return []; // (ds A2 #8) malformed body guard
  return [...data.entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function FileTree({
  onOpenFile,
  refreshSignal,
  showHidden,
  onMutated,
}: FileTreeProps): JSX.Element {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["."]));
  const [childrenByDir, setChildrenByDir] = useState<Record<string, WsFileEntry[]>>({});
  const [errorByDir, setErrorByDir] = useState<Record<string, string>>({});
  const expandedRef = useRef<Set<string>>(expanded);
  expandedRef.current = expanded;
  const seqByDir = useRef(new Map<string, number>()); // (ds A2 #1) stale-response guard

  const loadDir = useCallback(async (dirPath: string): Promise<void> => {
    const seq = (seqByDir.current.get(dirPath) ?? 0) + 1; // (ds A2 #1)
    seqByDir.current.set(dirPath, seq);
    try {
      const entries = await fetchDir(dirPath);
      if (seqByDir.current.get(dirPath) !== seq) return; // superseded — drop
      setErrorByDir((prev) => {
        if (!(dirPath in prev)) return prev;
        const next = { ...prev };
        delete next[dirPath];
        return next;
      });
      setChildrenByDir((prev) => ({ ...prev, [dirPath]: entries }));
    } catch (err: unknown) {
      // (ds A2 #2) surface load failures — a silent catch shows a lying empty tree
      if (seqByDir.current.get(dirPath) !== seq) return;
      setErrorByDir((prev) => ({
        ...prev,
        [dirPath]: err instanceof Error ? err.message : "load failed",
      }));
    }
  }, []);

  // Load root "." on mount and refetch all expanded dirs when refreshSignal changes
  useEffect(() => {
    const dirs = Array.from(expandedRef.current);
    if (!dirs.includes(".")) dirs.unshift(".");
    void Promise.all(dirs.map((d) => loadDir(d)));
  }, [refreshSignal, loadDir]);

  // (planm1 §7 gap) rename/delete actions — server routes PATCH/DELETE /api/ws/file
  const renameFile = useCallback(
    async (filePath: string): Promise<void> => {
      const next = window.prompt("rename to", filePath);
      if (next === null || next.trim() === "" || next.trim() === filePath) return;
      const token = readAuthToken();
      const res = await fetch("/api/ws/file", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ path: filePath, to: next.trim() }),
      });
      if (!res.ok) {
        setErrorByDir((prev) => ({ ...prev, [dirOf(filePath)]: `rename failed: HTTP ${res.status}` }));
        return;
      }
      await loadDir(dirOf(next.trim()));
      onMutated?.("renamed", filePath, next.trim());
    },
    [loadDir, onMutated],
  );

  const deleteFile = useCallback(
    async (filePath: string): Promise<void> => {
      if (!window.confirm(`delete ${filePath}?`)) return;
      const token = readAuthToken();
      const res = await fetch(`/api/ws/file?path=${encodeURIComponent(filePath)}`, {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        setErrorByDir((prev) => ({ ...prev, [dirOf(filePath)]: `delete failed: HTTP ${res.status}` }));
        return;
      }
      await loadDir(dirOf(filePath));
      onMutated?.("deleted", filePath);
    },
    [loadDir, onMutated],
  );

  const toggleDir = useCallback(
    (dirPath: string): void => {
      // (neon-small #4) loadDir must NOT run inside the state updater — Preact
      // may invoke updaters twice (StrictMode), double-fetching and double-
      // bumping seqByDir. Decide from current state, fetch after.
      const willOpen = !expandedRef.current.has(dirPath);
      setExpanded((prev) => {
        const next = new Set(prev);
        if (willOpen) next.add(dirPath);
        else next.delete(dirPath);
        return next;
      });
      if (willOpen && childrenByDir[dirPath] === undefined) {
        void loadDir(dirPath);
      }
    },
    [childrenByDir, loadDir],
  );  const renderDir = (dirPath: string, depth: number): JSX.Element[] => {
    // (neon-small #1) load errors were updated into state but never rendered —
    // failures showed a silently empty/stale tree
    const error = errorByDir[dirPath];
    if (error !== undefined) {
      return [
        <div key={`${dirPath}:error`} role="alert" style={{ paddingLeft: `${depth * 14}px`, color: "#e06c75" }}>
          {`load failed: ${error}`}
        </div>,
      ];
    }
    const entries = childrenByDir[dirPath];
    if (!entries) return [];

    const out: JSX.Element[] = [];
    for (const entry of entries) {
      if (!showHidden && entry.name.startsWith(".")) continue;
      const fullPath = joinPath(dirPath, entry.name);      const isDir = entry.kind === "directory";
      const isOpen = isDir && expanded.has(fullPath);
      const glyph = isDir ? (isOpen ? "▾" : "▸") : "📄";

      out.push(
        <div
          key={fullPath}
          role="treeitem"
          aria-expanded={isDir ? isOpen : undefined}
          style={{
            paddingLeft: `${depth * 14}px`,
            cursor: "pointer",
            userSelect: "none",
            display: "flex",
            alignItems: "center",
            gap: "4px",
          }}
          onClick={() => (isDir ? toggleDir(fullPath) : onOpenFile(fullPath))}
        >
          <span>{glyph}</span> <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{entry.name}</span>
          {/* (planm1 §7) inline rename/delete — stopPropagation so the row click
              doesn't open/toggle; confirm() guards the destructive delete */}
          <button
            type="button"
            title={`rename ${entry.name}`}
            style={{ border: "none", background: "transparent", cursor: "pointer", padding: "0 2px", color: "#8b93a1" }}
            onClick={(e) => {
              e.stopPropagation();
              void renameFile(fullPath);
            }}
          >
            {"✎"}
          </button>
          <button
            type="button"
            title={`delete ${entry.name}`}
            style={{ border: "none", background: "transparent", cursor: "pointer", padding: "0 2px", color: "#8b93a1" }}
            onClick={(e) => {
              e.stopPropagation();
              void deleteFile(fullPath);
            }}
          >
            {"×"}
          </button>
        </div>,
      );

      if (isOpen) {
        out.push(...renderDir(fullPath, depth + 1));
      }
    }
    return out;
  };

  // DEBUG-LATER: add loading indicator, keyboard navigation, and active-file highlight
  return <div role="tree">{renderDir(".", 0)}</div>;
  // (neon-small #3, deferred) seqByDir/childrenByDir grow per visited dir —
  // bounded by an editor session's directory count; prune when dirs are removed
}
