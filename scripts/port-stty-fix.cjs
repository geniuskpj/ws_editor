/** One-shot port: pi-web-ui's spawn-time sizing (fixes the repeated stty lines).
 *  Run once: node scripts/port-stty-fix.cjs — then DELETE this file. */
const fs = require("node:fs");

const BS = String.fromCharCode(92); // a single backslash
const NL = String.fromCharCode(92) + "n"; // the two-char escape \n

let t = fs.readFileSync("src/terminal/local.ts", "utf8");

// ---------- 1) ensureRcFile() before class LocalSession ----------
const clsAnchor = t.indexOf("class LocalSession");
if (clsAnchor === -1) throw new Error("LocalSession anchor missing");
const rcHelper = [
  "/** (stty-fix, ported from pi-web-ui's proven pattern) spawn-time sizing: the rc",
  " *  applies stty ONCE inside the session startup - invisible to the user (it",
  " *  runs before the prompt, never typed into the shell). The old live-resize",
  " *  wrote stty cols/rows into the input line on every dock resize: visible",
  " *  garbage repeated on every layout tick (user report: 10+ stty lines). */",
  "let rcFileCache: string | null = null;",
  "function ensureRcFile(): string | null {",
  "  if (rcFileCache !== null) return rcFileCache;",
  "  try {",
  '    const { mkdirSync, writeFileSync } = require("node:fs") as typeof import("node:fs");',
  '    const { tmpdir } = require("node:os") as typeof import("node:os");',
  '    const p = require("node:path") as typeof import("node:path");',
  '    const dir = p.join(tmpdir(), "ws-editor-terminal");',
  "    mkdirSync(dir, { recursive: true });",
  '    const file = p.join(dir, "rc.sh");',
  '    const NL = String.fromCharCode(10);',
  "    const body =",
  '      "# ws-editor terminal shell integration (generated on server boot)" + NL +',
  '      "stty cols $WSEDIT_TERM_COLS rows $WSEDIT_TERM_ROWS 2>/dev/null || true" + NL +',
  '      "kill -s WINCH $$ 2>/dev/null || true" + NL;',
  '    writeFileSync(file, body, "utf8");',
  "    rcFileCache = file;",
  "    return file;",
  "  } catch {",
  "    return null;",
  "  }",
  "}",
  "",
].join("\n");
t = t.slice(0, clsAnchor) + rcHelper + t.slice(clsAnchor);

// ---------- 2) script spawn: rcfile + env ----------
// find the exact script block with regex (backslash-tolerant)
const scriptRe = /    if \(bridge\.kind === "script"\) \{[\s\S]*?\n    \} else \{/;
const m = t.match(scriptRe);
if (!m) throw new Error("script block not found");
const posixLine = "      const posix = bashPath.replace(/" + BS + BS + "/g, \"/\").replace(/^([A-Za-z]):/, (_m, d) => `/" + "${d.toLowerCase()}`);".replace("${d.toLowerCase()}", "${d".slice(0, 0) + "d.toLowerCase()}");
// simpler: build the posix line verbatim
const posixVerbatim = "      const posix = bashPath.replace(/" + BS + BS + "/g, \"/\").replace(/^([A-Za-z]):/, (_m, d) => `/" + "$" + "{d.toLowerCase()}`);";
const wsRootReplace = "workspaceRoot.replace(/" + BS + BS + "/g, \"/\")";
const newScript = [
  '    if (bridge.kind === "script") {',
  "      // (planm2 D1) script.exe wraps bash in a real msys pty; POSIX-style path",
  posixVerbatim,
  "      const rc = ensureRcFile();",
  "      const inner =",
  "        rc !== null",
  '          ? `cd "${' + wsRootReplace + '}" && exec bash --rcfile "${' + 'rc.replace(/' + BS + BS + '/g, "/")' + '}" -i`',
  '          : `cd "${' + wsRootReplace + '}" && exec bash -i`;',
  "      child = spawnImpl(",
  "        bridge.exe,",
  '        ["-q", "-f", "-c", `"${posix}" -i -c "${inner}"`, "/dev/null"],',
  "        {",
  "          windowsHide: true,",
  "          cwd: workspaceRoot,",
  "          // (stty-fix) pi-web-ui pattern: the spawn env carries the session",
  "          // grid; the rc applies stty once + a self-addressed WINCH (bash",
  "          // overwrites COLUMNS/LINES at startup, so dedicated vars feed the rc)",
  "          env: {",
  "            ...process.env,",
  "            WSEDIT_TERM_COLS: String(Math.max(2, opts.cols)),",
  "            WSEDIT_TERM_ROWS: String(Math.max(1, opts.rows)),",
  "          },",
  "        } as never,",
  "      );",
  "    } else {",
].join("\n");
t = t.replace(scriptRe, newScript);

// ---------- 3) resize(): informational only ----------
const resizeRe = /  resize\(cols: number, rows: number\): void \{[\s\S]*?\n  \}/;
const mr = t.match(resizeRe);
if (!mr) throw new Error("resize block not found");
const newResize = [
  "  resize(cols: number, rows: number): void {",
  "    // (stty-fix, pi-web-ui pattern) resize is INFORMATIONAL for the script tier:",
  "    // no live-resize channel exists into script.exe's pty, so record the grid",
  "    // for the next spawn (reset/restart applies it). The old stty-typing made",
  "    // every dock resize print a visible command line (user report).",
  "    this.#spawnOpts = {",
  "      ...this.#spawnOpts,",
  "      cols: Math.max(2, Math.floor(cols)),",
  "      rows: Math.max(1, Math.floor(rows)),",
  "    };",
  "  }",
].join("\n");
t = t.replace(resizeRe, newResize);

fs.writeFileSync("src/terminal/local.ts", t);
console.log("port complete");
