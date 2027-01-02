import type { JSX } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { Term } from "./term";

export interface DockProps {
  onCloseSession?: (id: string) => void;
}

interface SessionItem {
  id: string;
  info: Record<string, unknown>;
}

const HEIGHT_STORAGE_KEY = "wsed.dock.h";
const DEFAULT_HEIGHT = Math.max(240, Math.round(window.innerHeight * 0.35)); // (user review B4) nano needs room
const MIN_HEIGHT = 120;
const KEYBOARD_STEP = 24;function readAuthToken(): string {
  try {
    const raw = localStorage.getItem("wsed.state.v1");
    if (!raw) return "";
    const parsed = JSON.parse(raw) as { token?: unknown };
    return typeof parsed?.token === "string" ? parsed.token : "";
  } catch {
    return "";
  }
}

function getMaxHeight(): number {
  return Math.max(MIN_HEIGHT, Math.floor(window.innerHeight * 0.7));
}

function clampHeight(value: number): number {
  return Math.min(getMaxHeight(), Math.max(MIN_HEIGHT, Math.round(value)));
}

function loadHeight(): number {
  try {
    const raw = localStorage.getItem(HEIGHT_STORAGE_KEY);
    if (raw !== null) {      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clampHeight(parsed);
    }
  } catch {
    // ignore storage errors
  }
  return clampHeight(DEFAULT_HEIGHT);
}

function saveHeight(value: number): void {
  try {
    localStorage.setItem(HEIGHT_STORAGE_KEY, String(clampHeight(value)));
  } catch {    // ignore storage errors
  }
}

function buildAuthHeaders(withJson = false): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = readAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (withJson) headers["Content-Type"] = "application/json";
  return headers;
}

function parseSessionList(payload: unknown): SessionItem[] {
  const rawList = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === "object" &&
        Array.isArray((payload as { sessions?: unknown }).sessions)      ? (payload as { sessions: unknown[] }).sessions
      : [];

  return rawList
    .filter(
      (item): item is { id: string; info?: unknown } =>
        !!item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string"
    )
    .map((item) => ({
      id: item.id,
      info:
        item.info && typeof item.info === "object"
          ? (item.info as Record<string, unknown>)
          : {},
    }));
}

function extractCreatedId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as { id?: unknown; session?: { id?: unknown } };
  if (typeof record.id === "string") return record.id;
  if (record.session && typeof record.session.id === "string") {
    return record.session.id;
  }
  return null;
}

function formatTabLabel(session: SessionItem, index: number): string {
  const candidate =
    session.info.title ?? session.info.name ?? session.info.shell;
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    return candidate.trim();
  }
  return session.id.length > 8 ? session.id.slice(0, 8) : session.id || `#${index + 1}`;
}

export function TerminalDock({ onCloseSession }: DockProps) {
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [height, setHeight] = useState<number>(loadHeight);
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [statusLine, setStatusLine] = useState<string | null>(null);

  const heightRef = useRef<number>(height);  heightRef.current = height;

  const dragRef = useRef<{
    active: boolean;    pointerId: number;
    startY: number;
    startHeight: number;
  }>({
    active: false,
    pointerId: -1,
    startY: 0,
    startHeight: height,
  });

  const fetchSessions = useCallback(async (): Promise<SessionItem[]> => {    const res = await fetch("/api/terminal/sessions", {
      method: "GET",
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return parseSessionList(await res.json());
  }, []);

  const openSession = useCallback(async (): Promise<{
    list: SessionItem[];
    createdId: string | null;
  }> => {
    const res = await fetch("/api/terminal/sessions", {
      method: "POST",
      headers: buildAuthHeaders(true),
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    let createdId: string | null = null;
    try {
      createdId = extractCreatedId(await res.json());
    } catch {
      createdId = null;    }
    const list = await fetchSessions();
    return { list, createdId };
  }, [fetchSessions]);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const list = await fetchSessions();
        if (cancelled) return;
        setUnavailable(null);
        setSessions(list);
        setActiveId(list[0]?.id ?? null);
      } catch (err) {
        if (cancelled) return;
        const detail = err instanceof Error ? err.message : "unavailable";
        setUnavailable(detail);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [fetchSessions, openSession]);

  const handleNewSession = useCallback(async () => {
    try {
      const { list, createdId } = await openSession();
      setUnavailable(null);
      setSessions(list);
      setStatusLine(null);
      setActiveId(
        createdId ?? list[list.length - 1]?.id ?? list[0]?.id ?? null
      );
      if (collapsed) setCollapsed(false);
    } catch (err) {
      const detail = err instanceof Error ? err.message : "unavailable";
      setUnavailable(detail);
    }
  }, [collapsed, openSession]);

  const handleCloseTab = useCallback(
    async (
      id: string,
      ev: JSX.TargetedMouseEvent<HTMLButtonElement>
    ): Promise<void> => {
      ev.stopPropagation();
      try {
        const res = await fetch(
          `/api/terminal/sessions/${encodeURIComponent(id)}`,
          {
            method: "DELETE",
            headers: buildAuthHeaders(),
          }
        );
        if (!res.ok && res.status !== 404) {
          throw new Error(`HTTP ${res.status}`);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : "close failed";
        setStatusLine(`close error: ${detail}`);
        return;
      }

      // (neon-dock #5) side effects OUT of the state updater
      setSessions((prev) => prev.filter((item) => item.id !== id));
      setActiveId((currentActive) => (currentActive === id ? null : currentActive));
      setStatusLine(null);
      onCloseSession?.(id);    },
    [onCloseSession]
  );

  const handlePointerDown = useCallback(
    (ev: JSX.TargetedPointerEvent<HTMLDivElement>) => {
      if (collapsed) return;
      if (ev.button !== 0) return; // (neon-dock #3) primary button only
      if (dragRef.current.active) return; // (neon-dock #3) concurrent pointer
      ev.preventDefault();
      try {
        ev.currentTarget.setPointerCapture(ev.pointerId); // (neon-dock #3) may throw
      } catch {
        return;
      }
      dragRef.current = {
        active: true,
        pointerId: ev.pointerId,
        startY: ev.clientY,
        startHeight: heightRef.current,
      };
    },
    [collapsed]
  );

  const handlePointerMove = useCallback(
    (ev: JSX.TargetedPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag.active || drag.pointerId !== ev.pointerId) return;
      const next = clampHeight(drag.startHeight + (drag.startY - ev.clientY));
      heightRef.current = next;
      setHeight(next);
    },
    []
  );

  // (neon-dock #4) re-clamp persisted/active height when the viewport shrinks
  useEffect(() => {
    const onResize = (): void => setHeight((h) => clampHeight(h));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const finishPointerDrag = useCallback(
    (ev: JSX.TargetedPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag.active || drag.pointerId !== ev.pointerId) return;
      drag.active = false;
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
      saveHeight(heightRef.current);
    },
    []
  );

  const handleHandleKeyDown = useCallback(
    (ev: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
      if (collapsed) return;
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        const next = clampHeight(heightRef.current + KEYBOARD_STEP);
        heightRef.current = next;
        setHeight(next);
        saveHeight(next);
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        const next = clampHeight(heightRef.current - KEYBOARD_STEP);
        heightRef.current = next;
        setHeight(next);
        saveHeight(next);
      }
    },
    [collapsed]
  );

  if (unavailable !== null) {
    // (user fix: '+ new not working without any err log') the early-return hid
    // the "+ new" button forever after ONE failure - render it + a retry here
    return (
      <section className="terminal-dock" aria-label="Terminal">
        <div className="terminal-unavailable">
          Terminal unavailable ({unavailable})
        </div>
        <button
          type="button"
          className="dock-action"
          onClick={() => {
            setUnavailable(null);
            void handleNewSession();
          }}
        >
          + retry
        </button>
      </section>
    );
  }

  return (
    <section
      className="terminal-dock"
      aria-label="Terminal"
      style={collapsed ? undefined : { height: `${height}px` }}
    >
      <div
        className="dock-handle"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal dock"
        aria-valuemin={MIN_HEIGHT}
        aria-valuemax={getMaxHeight()}
        aria-valuenow={height}        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerDrag}
        onPointerCancel={finishPointerDrag}
        onLostPointerCapture={finishPointerDrag}
        onKeyDown={handleHandleKeyDown}
      />

      <div className="dock-header">        <span className="dock-title">TERMINAL</span>

        <div className="dock-tabs" role="tablist" aria-label="Terminal sessions">
          {sessions.map((session, index) => {
            const isActive = session.id === activeId;
            return (
              <div
                key={session.id}
                role="tab"
                aria-selected={isActive}
                tabIndex={0}
                className={isActive ? "dock-tab dock-tab-active" : "dock-tab"}
                onClick={() => {
                  setActiveId(session.id);
                  setStatusLine(null);
                }}
                // (neon-dock #2) the nested close <button> handles its own
                // keyboard activation — no Enter/Space interception here
              >
                <span>{formatTabLabel(session, index)}</span>
                <button                  type="button"
                  className="dock-tab-close"
                  aria-label={`Close terminal ${formatTabLabel(session, index)}`}
                  onClick={(ev) => void handleCloseTab(session.id, ev)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>

        {sessions.length === 0 && (
          <div class="dock-empty">no terminal sessions — press + new to open one</div>
        )}
        <button
          type="button"
          className="dock-action"
          onClick={() => void handleNewSession()}
        >
          + new
        </button>

        {statusLine && <span className="dock-status">{statusLine}</span>}

        <button
          type="button"
          className="dock-action dock-collapse"
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Expand terminal dock" : "Collapse terminal dock"}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          {collapsed ? "▸" : "▾"}
        </button>
      </div>

      {!collapsed && activeId !== null && (
        <div className="dock-body">
          <Term
            key={activeId}            wsUrl={`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws/terminal`}
            token={readAuthToken()}
            sessionId={activeId}
            onStatus={setStatusLine}
            className="term-host"
          />
        </div>
      )}
    </section>
  );
}

/*
 * App.tsx wiring (do not place in dock.tsx — apply in src/ui/App.tsx):
 *
 * 1. Import the dock component:
 *      import { TerminalDock } from "./terminal/dock";
 *
 * 2. For M2, enable rendering unconditionally (the server returns 404 when the
 *    terminal bridge is disabled, and TerminalDock renders the unavailable state):
 *      const termAvailable = true;
 *
 * 3. Inside `.main-col`, immediately after `.editor-host`:
 *      <div className="main-col">
 *        <div className="editor-host">...</div>
 *        {termAvailable && <TerminalDock />}
 *      </div>
 */
