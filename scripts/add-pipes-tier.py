#!/usr/bin/env python3
"""Insert the pipes tier into local.ts (CRLF-safe, exact text)."""
import sys

path = "src/terminal/local.ts"
with open(path, "rb") as f:
    raw = f.read()

crlf = b"\r\n" in raw
nl = b"\r\n" if crlf else b"\n"

old = (
    b"      );" + nl +
    b"    } else {" + nl +
    b"      child = spawnImpl(" + nl +
    b"        bridge.exe," + nl +
    b"        [" + nl +
    b'          "--headless",' + nl +
    b'          "--headless",' + nl +
    b'          "--width",' + nl +
    b'          String(Math.max(2, opts.cols)),' + nl +
    b'          "--height",' + nl +
    b'          String(Math.max(1, opts.rows)),' + nl +
    b"          bashPath," + nl +
    b'          "-i",' + nl +
    b"        ]," + nl +
    b"        { windowsHide: true, cwd: workspaceRoot }," + nl +
    b"      );" + nl +
    b"    }"
)
new = (
    b"      );" + nl +
    b'    } else if (bridge.kind === "pipes") {' + nl +
    b"      // (M6, pi-web-ui pattern) the pipes tier: bash DIRECTLY (no script.exe" + nl +
    b"      // wrapper) - no pty probe needed, works headless (the GUI context)." + nl +
    b"      // COLUMNS/LINES size readline; nano/vim degrade (documented)." + nl +
    b"      child = spawnImpl(" + nl +
    b"        bridge.exe," + nl +
    b'        ["-i"],' + nl +
    b"        {" + nl +
    b"          windowsHide: true," + nl +
    b"          cwd: workspaceRoot," + nl +
    b"          env: {" + nl +
    b"            ...process.env," + nl +
    b'            TERM: "xterm-256color",' + nl +
    b"            COLUMNS: String(Math.max(2, opts.cols))," + nl +
    b"            LINES: String(Math.max(1, opts.rows))," + nl +
    b"          }," + nl +
    b"        } as never," + nl +
    b"      );" + nl +
    b"    } else {" + nl +
    b"      child = spawnImpl(" + nl +
    b"        bridge.exe," + nl +
    b"        [" + nl +
    b'          "--headless",' + nl +
    b'          "--headless",' + nl +
    b'          "--width",' + nl +
    b'          String(Math.max(2, opts.cols)),' + nl +
    b'          "--height",' + nl +
    b'          String(Math.max(1, opts.rows)),' + nl +
    b"          bashPath," + nl +
    b'          "-i",' + nl +
    b"        ]," + nl +
    b"        { windowsHide: true, cwd: workspaceRoot }," + nl +
    b"      );" + nl +
    b"    }"
)
if old not in raw:
    print("BLOCK NOT FOUND", file=sys.stderr)
    sys.exit(1)
raw = raw.replace(old, new, 1)

# BridgeKind extension
kind_old = b'export type BridgeKind = "script" | "conhost";'
kind_new = b'export type BridgeKind = "script" | "conhost" | "pipes";'
raw = raw.replace(kind_old, kind_new, 1)

with open(path, "wb") as f:
    f.write(raw)
print("pipes tier inserted (CRLF preserved)")
