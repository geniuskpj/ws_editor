# M5(3) routes.ts wiring draft (D3) — mechanical, agent-drafted

## Change 1: imports + signature
```diff
-import type { LocalTerminal } from "./local";
+import type { TerminalHub } from "./hub";
```
```diff
 export function attachTerminalRoutes(
   server: ServerType,
   app: { get: (p: string, h: unknown) => void; post: (p: string, h: unknown) => void; delete: (p: string, h: unknown) => void },
-  hub: LocalTerminal,
+  hub: TerminalHub,
```

## Change 2: POST open route — backend field + HubError mapping
```diff
 export function attachTerminalRoutes(...) {
+  const LOCAL_WID = "local"; // (M4 wiring: connection-scoped wids arrive there)
   ...
   app.post("/api/terminal/sessions", async (c) => {
-    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as { cols?: unknown; rows?: unknown };
+    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as { cols?: unknown; rows?: unknown; backend?: unknown };
     const cols = ...; const rows = ...;
     if (cols < 2 || cols > 500 || rows < 1 || rows > 200) {
       throw AppError.badRequest("cols must be 2-500, rows 1-200");
     }
-    const session = await hub.open({ cols, rows });
+    const backend = body.backend === undefined ? "local" : body.backend;
+    if (backend !== "local" && backend !== "ssh" && backend !== "agent") {
+      throw AppError.badRequest(`unsupported backend: ${String(backend)}`);
+    }
+    try {
+      const session = await hub.open(LOCAL_WID, { cols, rows, backend });
+      return c.json({ id: session.id, info: session.info });
+    } catch (err) {
+      if (err instanceof HubError) {
+        return c.json({ error: err.code, message: err.msg }, err.http as 400);
+      }
+      throw err;
+    }
   });
```

## Change 3 (unchanged-by-design)
- GET sessions / DELETE :id / POST :id/reset — the hub interface keeps the same shapes; the reset route's `hub.reset(id)` call is unchanged. WS attach flow, frames, token logic, caps: byte-identical.

## astra turn-3 guidance incorporated
- hub.get(id) returns TerminalSession | undefined — the WS attach path uses `hub.get(id)` already-compatible lookups; any `LocalSession`-typed locals widen to TerminalSession.
