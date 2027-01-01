# M5(4) dock backend UX draft (D4) — agent-drafted with astra guidance

## New prop (astra-confirmed name)
```diff
 export interface DockProps {
   ...
+  /** (M5 D4) ssh connection targets for the backend picker — empty until M4 wiring.
+   *  The call site passes sshTargets={[]} before M4 lands. */
+  sshTargets: readonly { wid: string; label: string }[];
 }
```
(Call site: App.tsx `<TerminalDock ... sshTargets={[]} />` until M4.)

## Backend picker next to "+ new"
```diff
+      <select
+        class="dock-backend"
+        aria-label="terminal backend"
+        value={backendChoice}
+        onChange={(e) => setBackendChoice(e.currentTarget.value)}
+      >
+        <option value="local">local</option>
+        {sshTargets.map((t) => (
+          <option key={t.wid} value={`ssh:${t.wid}`}>{t.label}</option>
+        ))}
+      </select>
       <button type="button" className="dock-action" onClick={() => void handleNewSession()}>
         + new
       </button>
```
- `backendChoice` state defaults "local"; if the chosen target disappears from
  sshTargets, reset to "local" (astra: 선택한 대상이 목록에서 사라지면 local로 되돌리기).

## POST body (astra: only ssh selections add backend + wid)
```diff
-  await fetch("/api/terminal/sessions", { method: "POST", body: JSON.stringify({ cols: 80, rows: 24 }) });
+  const body: { cols: number; rows: number; backend?: "ssh"; wid?: string } = { cols: 80, rows: 24 };
+  if (backendChoice.startsWith("ssh:")) {
+    body.backend = "ssh";
+    body.wid = backendChoice.slice(4);
+  }
+  await fetch("/api/terminal/sessions", { method: "POST", body: JSON.stringify(body) });
```

## Session tab backend tag + exit-note distinction
```diff
-        <span className="tab-label">{t.label}{t.dirty ? " •" : ""}</span>
+        <span className="tab-label">
+          {t.label}
+          {t.backend !== "local" && <span className="tab-backend">{t.backend}</span>}
+          {t.dirty ? " •" : ""}
+        </span>
```
- exit notes: failed → "connection lost", closed → "process exited" (astra: per-session,
  from the sessions list `info.state`+note; do NOT record unmount as process exit).

## Per-backend resize debounce (astra: pass the delay into the existing Term send path)
```diff
-  const RESIZE_DEBOUNCE_MS = 600;
+  // (M5 D4) local resize = stty input line (600ms settle); ssh/agent = real
+  // remote resize (setWindow / agent-side stty) — snappier at 200ms
+  const resizeDelay = t.backend === "local" ? 600 : 200;
```
(The existing term.tsx resize scheduler takes the delay as a parameter.)

## CSS
```diff
+.dock-backend { background: #171b21; color: #c7cdd8; border: 1px solid var(--border); font-size: 11px; padding: 2px 4px; }
+.tab-backend { margin-left: 4px; font-size: 9px; color: #8b93a1; border: 1px solid var(--border); padding: 0 3px; }
```

## astra open questions resolved for wiring
- DockProps (not TerminalDockProps) is the actual type name.
- The `ssh:<wid>` select value is UI-only — never sent as `backend`.
- The Term resize-send contract (term.tsx) takes the delay param — verify at wiring.
