#!/usr/bin/env python3
"""Rewrite index.ts startup: no terminal work until first open (lazy hub)."""
import re
import sys

path = "src/index.ts"
with open(path, "rb") as f:
    raw = f.read()
nl_str = "\r\n" if b"\r\n" in raw else "\n"
text = raw.decode("utf-8")

pattern = re.compile(
    r"  let terminalHub: LocalTerminal \| null = null;" + re.escape(nl_str) +
    r"  if \(isLoopbackHost\(cfg\.host\)\) \{" + re.escape(nl_str) +
    r".*?" +
    re.escape(nl_str) + r"  \}" + re.escape(nl_str),
    re.DOTALL,
)

replacement = (
    "  // (user decision: terminal opens on BUTTON CLICK) NO terminal work at" + nl_str +
    "  // startup - no probe, no hub construction. The lazy hub probes ONCE on" + nl_str +
    "  // the first session-open request (hard budget), falling back to pipes." + nl_str +
    "  const terminalHub = new LazyTerminalHub(cfg.workspaceRoot);" + nl_str +
    '  log.info("[terminal] lazy hub ready - the probe runs on the first session open");' + nl_str
)

new_text, count = pattern.subn(replacement, text, count=1)
if count != 1:
    print("PATTERN NOT MATCHED", file=sys.stderr)
    sys.exit(1)

new_text = new_text.replace(
    'import { LocalTerminal } from "./terminal/local";' + nl_str,
    'import { LazyTerminalHub } from "./terminal/lazyHub";' + nl_str,
)
new_text = new_text.replace(
    'import { bashCandidates, pickBridge } from "./terminal/probe";' + nl_str,
    "",
)

with open(path, "wb") as f:
    f.write(new_text.encode("utf-8"))
print("index.ts rewritten (lazy hub)")
