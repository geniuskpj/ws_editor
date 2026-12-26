/** M0 shell (plan.md §10.1 App.tsx): path bar + Open/Save + one CM6 view.
 *  Token: pasted once, kept in localStorage (loopback-only default). */
import { useEffect, useRef, useState } from "preact/hooks";
import { Compartment } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { createEditor, makeState } from "./editor";
import { extLanguage, loadLanguage } from "./languages";
import { loadState, saveState } from "./storage";

export function App() {
  const [path, setPath] = useState<string>(loadState().lastPath ?? "");
  const [status, setStatus] = useState<string>("ready");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langComp = useRef(new Compartment());
  const mtimeRef = useRef<number | null>(null);

  useEffect(() => {
    if (hostRef.current === null || viewRef.current !== null) return;
    const state = makeState("", [langComp.current.of([])]);
    viewRef.current = createEditor(hostRef.current, state);
    return () => {
      viewRef.current?.destroy();
      viewRef.current = null;
    };
  }, []);

  const setDoc = (text: string): void => {
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  };

  const open = async (): Promise<void> => {
    if (path === "") return;
    setStatus("opening…");
    try {
      const res = await authFetch(`/api/ws/file?path=${encodeURIComponent(path)}`);
      if (!res.ok) {
        setStatus(`open failed: HTTP ${res.status}`);
        return;
      }
      const body = (await res.json()) as { text: string; mtimeMs: number };
      mtimeRef.current = body.mtimeMs;
      setDoc(body.text);
      const lang = await loadLanguage(extLanguage(path));
      const view = viewRef.current;
      if (view !== null) {
        view.dispatch({ effects: langComp.current.reconfigure(lang === null ? [] : [lang]) });
      }
      setStatus(`opened ${path}`);
      saveState({ lastPath: path });
    } catch (e) {
      setStatus(`open failed: ${(e as Error).message}`);
    }
  };

  const save = async (): Promise<void> => {
    const view = viewRef.current;
    if (view === null || path === "") return;
    setStatus("saving…");
    const text = view.state.doc.toString();
    const base = mtimeRef.current === null ? undefined : mtimeRef.current;
    try {
      const res = await authFetch("/api/ws/file", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, text, base }),
      });
      const body = (await res.json()) as { mtimeMs?: number; message?: string };
      if (!res.ok) {
        setStatus(
          res.status === 409
            ? `conflict: ${body.message ?? "file changed on disk — reload or overwrite"}`
            : `save failed: HTTP ${res.status}`,
        );
        return;
      }
      mtimeRef.current = typeof body.mtimeMs === "number" ? body.mtimeMs : null;
      setStatus(`saved ${path}`);
    } catch (e) {
      setStatus(`save failed: ${(e as Error).message}`);
    }
  };

  return (
    <div class="app">
      <header>
        <input
          class="path"
          value={path}
          placeholder="workspace-relative path…"
          onInput={(e) => setPath((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void open();
          }}
        />
        <button onClick={() => void open()}>Open</button>
        <button onClick={() => void save()}>Save</button>
        <span class="status">{status}</span>
      </header>
      <div class="editor-host" ref={hostRef} />
    </div>
  );
}

function authFetch(url: string, init?: RequestInit): Promise<Response> {
  const { token } = loadState();
  const headers = new Headers(init?.headers);
  if (token !== undefined && token !== "") headers.set("authorization", `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}
