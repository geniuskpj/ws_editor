/** Tab strip (planm1.md §5, §7, §12) — dirty dot, middle-click close, × button
 *  with dirty-confirm callback, and windowed rendering (max 50 tabs) centered
 *  around the active tab so huge tab sets never mount thousands of nodes.
 *  Pure view: every mutation is reported through the callback props. */
import { h } from "preact";
import { useEffect, useMemo, useRef } from "preact/hooks";
import type { TabInfo } from "./store";

/** Max tabs rendered in the strip at once (virtualization window). */
export const MAX_VISIBLE_TABS = 50;

export interface TabsProps {
  tabs: TabInfo[];
  activePath: string | null;
  onSelect: (path: string) => void;
  onClose: (path: string) => void;
  onRefresh: () => void;
  /** Called INSTEAD of onClose when the tab still has unsaved changes. */
  onDirtyCloseAttempt: (path: string) => void;
}

export interface TabWindow {
  start: number;
  end: number;
}

/** Pure: pick a `size`-tab slice centered on `activeIndex` (clamped to bounds). */
export function computeTabWindow(
  count: number,
  activeIndex: number,
  size: number = MAX_VISIBLE_TABS,
): TabWindow {
  if (!Number.isFinite(activeIndex)) activeIndex = -1; // NaN guard (neon NIT)
  if (count <= 0) return { start: 0, end: 0 };
  const width = size > 0 ? Math.min(size, count) : count;
  if (count <= width) return { start: 0, end: count };
  const idx = activeIndex < 0 ? 0 : activeIndex > count - 1 ? count - 1 : activeIndex;
  let start = idx - Math.floor(width / 2);
  if (start < 0) start = 0;
  if (start + width > count) start = count - width;
  return { start, end: start + width };
}

/** Basename for display; the full path stays in the `title` tooltip. */
function baseName(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (norm === "") return p; // root-ish path keeps its label (neon NIT)
  const cut = norm.lastIndexOf("/");
  const name = cut === -1 ? norm : norm.slice(cut + 1);
  return name === "" ? norm : name;
}

export function Tabs(props: TabsProps) {
  const tabs = props.tabs;
  const activePath = props.activePath;

  const activeIndex = useMemo(
    () => (activePath === null ? -1 : tabs.findIndex((t) => t.path === activePath)),
    [tabs, activePath],
  );

  const win = useMemo(() => computeTabWindow(tabs.length, activeIndex), [tabs.length, activeIndex]);
  const visible = useMemo(() => tabs.slice(win.start, win.end), [tabs, win.start, win.end]);

  const stripRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = stripRef.current;
    if (el === null) return;
    const active = el.querySelector<HTMLElement>(".tab-active");
    if (active !== null && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activePath, win.start, win.end]);

  const attemptClose = (tab: TabInfo): void => {
    if (tab.dirty) props.onDirtyCloseAttempt(tab.path);
    else props.onClose(tab.path);
  };

  const windowed = tabs.length > MAX_VISIBLE_TABS;
  const windowHint = `${win.start + 1}-${win.end} / ${tabs.length}`;

  return (
    <div class="tabs" aria-label="open files">
      <div
        class="tabs-strip"
        role="tablist"
        aria-label="open files"
        ref={stripRef}
        data-window-start={win.start}
        data-window-end={win.end}
        data-tab-count={tabs.length}
      >
        {windowed ? (
          <span class="tabs-truncated tabs-truncated-before" title={windowHint} aria-hidden="true">
            {"…"}
          </span>
        ) : null}

        {visible.map((tab, i) => {
          const index = win.start + i;
          const active = tab.path === activePath;
          return (
            <div
              key={`${tab.wid}\u0000${tab.path}`}
              class={active ? "tab tab-active" : "tab"}
              role="tab"
              aria-selected={active ? "true" : "false"}
              tabIndex={active ? 0 : -1}
              title={tab.path}
              data-index={index}
              data-path={tab.path}
              data-wid={tab.wid}
              data-dirty={tab.dirty ? "true" : "false"}
              onClick={(e) => {
                if (e.button !== 0) return; // auxclick environments re-select after middle-close (neon R-2)
                props.onSelect(tab.path);
              }}
              onKeyDown={(e) => {
                // role=tab keyboard contract (neon R-1)
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  props.onSelect(tab.path);
                } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const dir = e.key === "ArrowLeft" ? -1 : 1;
                  const next = tabs[(index + dir + tabs.length) % tabs.length];
                  if (next !== undefined) props.onSelect(next.path);
                }
              }}
              onMouseDown={(e) => {
                // middle-click (button === 1) closes, like a browser tab
                if (e.button === 1) {
                  e.preventDefault(); // suppress middle-click autoscroll
                  attemptClose(tab);
                }
              }}
            >
              {tab.dirty ? (
                <span class="tab-dirty" title="unsaved changes" aria-label="unsaved changes">
                  {"●"}
                </span>
              ) : null}
              <span class="tab-label">{baseName(tab.path)}</span>
              <button
                type="button"
                class="tab-close"
                title="close"
                aria-label={`close ${tab.path}`}
                onClick={(e) => {
                  e.stopPropagation();
                  attemptClose(tab);
                }}
              >
                {"×"}
              </button>
            </div>
          );
        })}

        {windowed ? (
          <span class="tabs-truncated tabs-truncated-after" title={windowHint} aria-hidden="true">
            {"…"}
          </span>
        ) : null}
      </div>

      <button
        type="button"
        class="tabs-refresh"
        onClick={() => props.onRefresh()}
        title="refresh tab list"
        aria-label="refresh tab list"
      >
        {"↻"}
      </button>
    </div>
  );
}
