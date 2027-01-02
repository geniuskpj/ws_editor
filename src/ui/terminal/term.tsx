import { useEffect, useRef } from "preact/hooks";

export interface TermProps {
  wsUrl: string;
  token: string;
  sessionId: string;
  onStatus?: (line: string) => void;
  className?: string;
}

type ServerFrame =
  | {
      t: "ready";
      from: number;
      next: number;
      truncated: boolean;
      b64?: string;
      data?: string;
    }  | { t: "data"; at: number; b64: string }
  | { t: "exit"; code: number; reason: string };

type ClientFrame =
  | { t: "attach"; token: string; id: string; after: number | null }
  | { t: "data"; b64: string }
  | { t: "ack"; next: number }
  | { t: "resize"; cols: number; rows: number };

const BACKOFF_MS = [1000, 2000, 4000] as const;const utf8Encoder = new TextEncoder();

function decodeBase64(b64: string): Uint8Array {
  // (neon-term #4) callers guard — atob throws on invalid base64
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}function encodeBase64Utf8(text: string): string {
  const bytes = utf8Encoder.encode(text);
  let bin = "";
  const chunkSize = 0x8000;  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

export function Term({
  wsUrl,
  token,
  sessionId,
  onStatus,
  className,
}: TermProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const renderedCursor = useRef<number>(0);
  const tokenRef = useRef(token); // (neon-term #5) fresh token on reconnects without re-running the effect
tokenRef.current = token;
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let exited = false;
    let reconnectAttempts = 0;
    let reconnectTimer: number | null = null;
    let rafId: number | null = null;
    let resizeSendTimer: number | null = null; // (user review B3) trailing resize debounce
    let ws: WebSocket | null = null;
    let observer: ResizeObserver | null = null;
    let term: import("@xterm/xterm").Terminal | null = null;
    let fit: import("@xterm/addon-fit").FitAddon | null = null;
    let onDataDisposable: { dispose: () => void } | null = null;
    let lastSentCols = 0;
    let lastSentRows = 0;

    renderedCursor.current = 0;

    const sendFrame = (frame: ClientFrame): boolean => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(frame));
      return true;
    };

    // (user review B3) resize → stty lines are VISIBLE shell input; a drag
    // would spam them. fit continuously (visual), but SEND the frame only
    // after 250ms of settle (trailing debounce).
    const scheduleResize = () => {
      if (disposed || rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (disposed || !fit || !term) return;
        fit.fit();
        // (user review B3/Bug: stty lines visible + merge with typing) send ONCE
        // 600ms after the last resize event, prefixed with Ctrl-U (kill-line)
        // so it can never concatenate with partially-typed user input
        if (resizeSendTimer !== null) window.clearTimeout(resizeSendTimer);
        resizeSendTimer = window.setTimeout(() => {
          resizeSendTimer = null;
          if (disposed || !term) return;
          const { cols, rows } = term;
          if (
            cols >= 2 &&
            cols <= 500 &&
            rows >= 1 &&
            rows <= 200 &&
            (cols !== lastSentCols || rows !== lastSentRows)
          ) {
            if (sendFrame({ t: "resize", cols, rows })) {
              lastSentCols = cols;
              lastSentRows = rows;
            }
          }
        }, 600);
      });
    };

    const connect = () => {
      if (disposed || exited || !term) return;
      const socket = new WebSocket(wsUrl);
      ws = socket;      socket.onopen = () => {
        if (disposed || ws !== socket || !term) return;
        // (neon-term #3) backoff resets on READY (auth accepted), not on open —
        // an auth/session rejection right after upgrade must keep backing off
        lastSentCols = 0;
        lastSentRows = 0;
        onStatusRef.current?.("connected");

        sendFrame({
          t: "attach",
          token: tokenRef.current,
          id: sessionId,
          after: renderedCursor.current === 0 ? null : renderedCursor.current,
        });

        onDataDisposable?.dispose();
        onDataDisposable = term.onData((data) => {
          sendFrame({ t: "data", b64: encodeBase64Utf8(data) });
        });

        scheduleResize();
      };

      socket.onmessage = (ev) => {
        if (disposed || ws !== socket || !term) return;
        let frame: ServerFrame;
        try {
          frame = JSON.parse(String(ev.data)) as ServerFrame;
        } catch {
          return;
        }

        if (frame.t === "ready") {
          if (frame.truncated) {
            term.writeln("[replay gap — truncated]");
          }
          const replayB64 =
            typeof frame.b64 === "string"
              ? frame.b64
              : typeof frame.data === "string"
                ? frame.data
                : "";
          if (replayB64.length > 0) {
            term.write(decodeBase64(replayB64));
          }
          renderedCursor.current = frame.next;
          // (neon-term #3) auth accepted — NOW reset the backoff
          reconnectAttempts = 0;
        } else if (frame.t === "data") {
          if (frame.at > renderedCursor.current) {
            term.writeln("[gap]");
          }
          let bytes: Uint8Array;
          try {
            bytes = decodeBase64(frame.b64); // (neon-term #4) atob throws on garbage
          } catch {
            return;
          }
          // (neon-term #1/#2) sync the cursor to the SERVER cursor (a trimmed
          // overlap frame starts before renderedCursor — `+=` desynced it), and
          // ack AFTER xterm accepted the write (its callback), not before
          const next = Math.max(renderedCursor.current, frame.at + bytes.length);
          term.write(bytes, () => {
            renderedCursor.current = next;
            sendFrame({ t: "ack", next });
          });
        } else if (frame.t === "exit") {          exited = true;
          if (reconnectTimer !== null) {
            window.clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          const statusLine = `[process exited: code ${frame.code} — ${frame.reason}]`;
          term.writeln(statusLine);
          onStatusRef.current?.(statusLine);
        }
      };

      socket.onclose = (ev) => {
        if (disposed || ws !== socket) return;
        onDataDisposable?.dispose();
        onDataDisposable = null;
        if (exited) return;

        // (desktop-fix 3, astra round-4) surface the SERVER's close reason
        // (fail() sends it as the 1008 reason, e.g. "token rejected") — a
        // bare "disconnected" hid the actual failure from the user
        // (deepseek r1 #2) the reason is server-controlled — strip C0/ESC
        // control chars so it can never inject ANSI into the xterm write path
        const raw =
          typeof ev.reason === "string"
            ? ev.reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()
            : "";
        const closeReason = raw.length > 0 ? raw.slice(0, 80) : `code ${ev.code}`;

        if (reconnectAttempts < BACKOFF_MS.length) {
          const delay = BACKOFF_MS[reconnectAttempts++] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!;
          onStatusRef.current?.(
            `reconnecting in ${delay / 1000}s (${reconnectAttempts}/${BACKOFF_MS.length}) — ${closeReason}`
          );
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, delay);
        } else {
          onStatusRef.current?.(`disconnected — ${closeReason}`);
        }
      };
    };

    void (async () => {
      // (css) the xterm stylesheet ships via styles.css build copy — a css
      // dynamic import has no type declarations and tsc rejects it
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;

      term = new Terminal({
        scrollback: 5000,
        fontSize: 12,
        fontFamily: "monospace",
        cursorBlink: true,
        theme: {
          background: "#14161a",
          foreground: "#d6dbe0",          cursor: "#4aa3ff",
          selectionBackground: "rgba(74,163,255,0.3)",
        },
        convertEol: false,
      });

      fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host);
      // (user review B5) Ctrl+C copies the selection; Ctrl+V pastes
      const t = term;
      t.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== 'keydown') return true;
        if (ev.ctrlKey && !ev.shiftKey && (ev.key === 'c' || ev.key === 'C') && t.hasSelection()) {
          void navigator.clipboard.writeText(t.getSelection());
          return false;
        }
        if (ev.ctrlKey && (ev.key === 'v' || ev.key === 'V')) {
          void navigator.clipboard.readText().then((text) => t.paste(text));
          return false;
        }
        return true;
      });

      observer = new ResizeObserver(() => {
        scheduleResize();
      });
      observer.observe(host);
      window.addEventListener("resize", scheduleResize);

      connect();
    })();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;      }
      window.removeEventListener("resize", scheduleResize);
      observer?.disconnect();
      if (resizeSendTimer !== null) window.clearTimeout(resizeSendTimer);
      onDataDisposable?.dispose();
      ws?.close();
      term?.dispose();
    };
  // (neon-term #5) token is read from storage per connect (loadState) — keeping
  // it out of deps stops a token refresh from tearing down the terminal
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsUrl, sessionId]);

  return <div ref={hostRef} className={className} />;
}
