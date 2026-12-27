import type { JSX } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";

export interface WsFileEntry {
  name: string;
  kind: "file" | "directory";
  size: number;
  mtimeMs: number;
}

export interface FileTreeProps {  onOpenFile: (path: string) => void;
  refreshSignal: number;
  showHidden: boolean;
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

  const toggleDir = useCallback(
    (dirPath: string): void => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(dirPath)) {
          next.delete(dirPath);
        } else {
          next.add(dirPath);
          if (childrenByDir[dirPath] === undefined) {
            void loadDir(dirPath);
          }
        }        return next;
      });
    },
    [childrenByDir, loadDir],
  );  const renderDir = (dirPath: string, depth: number): JSX.Element[] => {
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
          style={{ paddingLeft: `${depth * 14}px`, cursor: "pointer", userSelect: "none" }}
          onClick={() => (isDir ? toggleDir(fullPath) : onOpenFile(fullPath))}
        >
          <span>{glyph}</span> <span>{entry.name}</span>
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
}
