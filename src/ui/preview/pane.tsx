import { Fragment } from "preact";
import type { JSX } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";

export interface PreviewPaneProps {
  open: boolean;
  kind: "markdown" | "html";
  text: string;
  largeFile: boolean;
  dragging: boolean;
  conflict: boolean;
  onClose(): void;
}

interface RenderInput {
  text: string;
  kind: "markdown" | "html";
}

interface RenderResult {
  html: string;
  warnings: string[];
}

type RenderFn = (input: RenderInput) => RenderResult;

interface RenderModule {
  readonly renderPreview: RenderFn;
}

type LoadState = "idle" | "loading" | "ready" | "error";

const SKELETON_DELAY_MS = 150;
const DEBOUNCE_MS = 200;
const MAX_WAIT_MS = 600;
const DRAGGING_STYLE: JSX.CSSProperties = { pointerEvents: "none" };
const IDLE_STYLE: JSX.CSSProperties = {};
const CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none';">`;

function buildSrcDoc(sanitizedHtml: string): string {
  return `<!doctype html><html><head><meta charset="utf-8">${CSP_META}</head><body>${sanitizedHtml}</body></html>`;
}

export function PreviewPane(props: PreviewPaneProps): JSX.Element {
  const { open, kind, text, largeFile, dragging, conflict, onClose } = props;

  const [loadState, setLoadState] = useState<LoadState>("idle");
  const [showSkeleton, setShowSkeleton] = useState<boolean>(false);
  const [rendered, setRendered] = useState<RenderResult | null>(null);

  const mountedRef = useRef<boolean>(true);
  const openRef = useRef<boolean>(open);
  const inFlightRef = useRef<boolean>(false);
  const loadSeqRef = useRef<number>(0);
  const rendererRef = useRef<RenderFn | null>(null);
  const latestInputRef = useRef<RenderInput>({ text, kind });
  const lastRenderedRef = useRef<RenderInput | null>(null);
  const wasOpenRef = useRef<boolean>(false);

  const trailingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // (neon pane review #3) refs sync in an effect, not the render body — a
  // discarded render must not leave ref state ahead of committed state
  useEffect(() => {
    openRef.current = open;
    latestInputRef.current = { text, kind };
  }, [open, text, kind]);

  const clearRenderTimers = useCallback((): void => {
    if (trailingTimerRef.current !== null) {
      clearTimeout(trailingTimerRef.current);
      trailingTimerRef.current = null;
    }
    if (maxWaitTimerRef.current !== null) {
      clearTimeout(maxWaitTimerRef.current);
      maxWaitTimerRef.current = null;
    }
  }, []);

  const executeRender = useCallback((): void => {
    clearRenderTimers();    const renderPreview = rendererRef.current;
    if (!renderPreview || !mountedRef.current || !openRef.current) {      return;
    }
    const input = latestInputRef.current;
    try {
      const result = renderPreview(input);
      lastRenderedRef.current = { text: input.text, kind: input.kind };
      setRendered(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Preview render failed";
      // (neon pane review #2) record the FAILED input so the debounce does not
      // treat it as unchanged, and drop the stale html — blank beats wrong
      lastRenderedRef.current = { text: input.text, kind: input.kind };
      setRendered({ html: "", warnings: [msg] });
    }
  }, [clearRenderTimers]);

  const loadRenderer = useCallback((): void => {
    if (rendererRef.current !== null || inFlightRef.current) {
      return;
    }
    const token = loadSeqRef.current + 1;
    loadSeqRef.current = token;
    inFlightRef.current = true;
    setLoadState("loading");

    void import("../preview/render").then(
      (mod: RenderModule): void => {
        if (!mountedRef.current || loadSeqRef.current !== token) {
          return;
        }
        inFlightRef.current = false;
        if (typeof mod.renderPreview !== "function") {
          setLoadState("error");
          return;
        }
        rendererRef.current = mod.renderPreview;
        setLoadState("ready");
      },
      (): void => {
        if (!mountedRef.current || loadSeqRef.current !== token) {
          return;
        }
        inFlightRef.current = false;
        setLoadState("error");
      },
    );
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      inFlightRef.current = false;
      clearRenderTimers();
    };
  }, [clearRenderTimers]);

  useEffect(() => {
    if (!open || loadState !== "loading") {
      setShowSkeleton(false);
      return;
    }
    const timerId = setTimeout((): void => {
      setShowSkeleton(true);
    }, SKELETON_DELAY_MS);
    return () => {
      clearTimeout(timerId);
    };
  }, [open, loadState]);

  useEffect(() => {
    if (open && loadState === "idle") {
      loadRenderer();
    }
  }, [open, loadState, loadRenderer]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;

    if (!open || largeFile || loadState !== "ready") {
      clearRenderTimers();
      return;
    }

    const prev = lastRenderedRef.current;
    const unchanged = prev !== null && prev.text === text && prev.kind === kind;
    if (unchanged) {      clearRenderTimers();
      return;
    }

    if (prev === null || justOpened) {
      executeRender();
      return;
    }

    if (trailingTimerRef.current !== null) {
      clearTimeout(trailingTimerRef.current);
    }
    trailingTimerRef.current = setTimeout(executeRender, DEBOUNCE_MS);
    if (maxWaitTimerRef.current === null) {
      maxWaitTimerRef.current = setTimeout(executeRender, MAX_WAIT_MS);
    }
  }, [open, largeFile, loadState, text, kind, clearRenderTimers, executeRender]);

  const handleRetry = useCallback((): void => {
    loadRenderer();
  }, [loadRenderer]);

  const handleRenderOnce = useCallback((): void => {    if (loadState === "ready") {
      executeRender();
    }
  }, [loadState, executeRender]);

  // (neon pane review #1) a largeFile transition must not leave the previous
  // document visible under the >512KB banner — drop rendered state
  useEffect(() => {
    if (largeFile) {
      lastRenderedRef.current = null;
      setRendered(null);
    }
  }, [largeFile]);

  // (neon pane review #4) memo on the html STRING, not the object — warning-only
  // updates no longer rebuild srcdoc, and closed panes keep ""
  const renderedHtml = rendered ? rendered.html : "";
  const srcDoc = useMemo((): string => buildSrcDoc(renderedHtml), [open, renderedHtml]);

  if (!open) {
    return <Fragment />;
  }

  const warnings = rendered ? rendered.warnings : [];

  return (
    <section class="preview-pane" aria-label="Preview">
      <header class="preview-header">        <span class="preview-title">preview</span>
        <button
          type="button"
          class="preview-close"
          onClick={onClose}
          aria-label="Close preview"
        >
          ×
        </button>
      </header>

      {conflict && (
        <div class="preview-banner preview-banner--amber" role="alert">
          out of sync — 409 conflict
        </div>
      )}      {largeFile && (
        <div class="preview-banner preview-banner--info" role="status">
          <span>large file — live preview off</span>
          <button
            type="button"
            class="preview-btn"
            onClick={handleRenderOnce}
            disabled={loadState !== "ready"}
          >
            render once
          </button>
        </div>
      )}

      {loadState === "error" && (
        <div class="preview-banner preview-banner--error" role="alert">
          <span>failed to load preview</span>
          <button type="button" class="preview-btn" onClick={handleRetry}>            retry
          </button>
        </div>
      )}

      {loadState === "loading" && showSkeleton && (
        <div class="preview-skeleton" role="status" aria-busy="true">          loading preview…
        </div>
      )}

      <div
        class="preview-frame-wrap"
        style={dragging ? DRAGGING_STYLE : IDLE_STYLE}
      >
        <iframe
          class="preview-frame"
          sandbox=""          referrerPolicy="no-referrer"
          title="preview"
          srcDoc={srcDoc}
        />
      </div>

      {warnings.length > 0 && (
        <details class="preview-warnings">
          <summary>warnings ({warnings.length})</summary>
          <ul>
            {warnings.map((warning: string, idx: number): JSX.Element => (
              <li key={idx}>{warning}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );}