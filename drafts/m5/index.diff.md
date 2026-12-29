# M5(3) index.ts wiring draft (D3) — mechanical, agent-drafted

## Change 1: construct the hub around the frozen LocalTerminal
```diff
-import { LocalTerminal } from "./terminal/local";
+import { LocalTerminal } from "./terminal/local";
+import { TerminalHub } from "./terminal/hub";
```
```diff
-  let terminalHub: LocalTerminal | null = null;
+  let terminalHub: LocalTerminal | null = null;
+  let hub: TerminalHub | null = null;
   if (isLoopbackHost(cfg.host)) {
     const bash = bashCandidates()[0] ?? null;
     const probe = await pickBridge(bash);
     if (probe.bridge !== null && bash !== null) {
       terminalHub = new LocalTerminal({ bridge: probe.bridge, bashPath: bash, workspaceRoot: cfg.workspaceRoot });
+      // (M5 D1) backend dispatch — ssh/agent arrive at M4/M4b wiring:
+      hub = new TerminalHub({
+        local: terminalHub,
+        ssh: undefined,      // M4 wiring fills this (ConnectionManager bundle)
+        agent: undefined,    // M4b wiring fills this (agent channel)
+      });
       log.info(`[terminal] ready: ${probe.bridge.label}`);
```

## Change 2: routes receive the hub
```diff
-  attachTerminalRoutes(server, app, terminalHub, {...});
+  attachTerminalRoutes(server, app, hub ?? terminalHub-as-hub, {...});
```
(actual wiring: `if (hub !== null) attachTerminalRoutes(server, app, hub, {...})` — the routes stay unmounted when the terminal is unavailable, same as M2)

## Change 3: shutdown (astra turn-3 guidance: hub.dispose() does NOT dispose local)
```diff
       await terminalHub?.dispose(); // kill session trees FIRST
+      await hub?.dispose();          // (M5) close ssh/agent sessions + hub timers
       workspace.dispose();
```
Both disposes: the hub tears down remote sessions; the LocalTerminal dispose (M2, frozen) still owns the local PTY trees.
