#!/usr/bin/env python3
"""Regenerate the scaffold step: ONE python3 -c command per file, where the
file content is built with chr(34) (double-quote) and chr(10) (newline) so the
bash double-quoted command string is never broken by content quotes."""
import json

BS = chr(92)
DQ = chr(34)   # double quote
NL = chr(10)   # newline
SQ = chr(39)   # single quote

def esc(s):
    # escape for embedding in a bash double-quoted python -c payload:
    # double quotes and backslashes must be escaped with backslashes;
    # dollar signs too (bash would expand $VARS)
    return s.replace(BS, BS + BS).replace(DQ, BS + DQ).replace("$", BS + "$")

def pymk(path, content):
    # python3 -c "import pathlib; pathlib.Path('...').write_text('...')"
    # the content string uses chr(10)/chr(34) calls so no raw quotes/newlines
    # appear in the payload
    py_content = "chr(10).join([" + ", ".join(
        "'" + esc(l).replace("'", SQ + " + " + DQ + BS + DQ + DQ + " + " + SQ + "'") + "'" for l in content
    ) + "])"
    # for single-line content (list of one), chr(10).join still works
    return ('          python3 -c "import pathlib; pathlib.Path(' + SQ + path + SQ
            + ').write_text(' + py_content + ')"')

cargo = [
    "[package]",
    "name = " + DQ + "ws-editor-shell" + DQ,
    "version = " + DQ + "0.1.0" + DQ,
    "edition = " + DQ + "2021" + DQ,
    "",
    "[build-dependencies]",
    "tauri-build = { version = " + DQ + "2" + DQ + ", features = [] }",
    "",
    "[dependencies]",
    "tauri = { version = " + DQ + "2" + DQ + ", features = [] }",
]
conf_compact = ('{"productName":"ws_editor","version":"0.1.0",'
                '"identifier":"dev.wseditor.shell",'
                '"build":{"frontendDist":"../dist/public"},'
                '"app":{"windows":[{"title":"ws_editor","width":800,"height":600}],'
                '"security":{"csp":null}},'
                '"bundle":{"active":true,"icon":["icons/icon.png"]}}')
buildrs = ["fn main() { tauri_build::build() }"]
mainrs = [
    "#![cfg_attr(not(debug_assertions), windows_subsystem = " + DQ + "windows" + DQ + ")]",
    "fn main() {",
    "  tauri::Builder::default()",
    "    .run(tauri::generate_context!())",
    '    .expect("tauri probe failed");',
    "}",
]

scaffold = [
    "      - name: Scaffold minimal src-tauri (only if the repo has none)",
    "        if: startsWith(github.ref, 'refs/tags/v')",
    "        run: |",
    "          if [ -d src-tauri ]; then",
    '            echo "src-tauri exists - building the real app (later milestones)"',
    "          else",
    "            mkdir -p src-tauri/src src-tauri/icons",
    pymk("src-tauri/Cargo.toml", cargo),
    pymk("src-tauri/tauri.conf.json", [conf_compact]),
    pymk("src-tauri/build.rs", buildrs),
    pymk("src-tauri/src/main.rs", mainrs),
    "          printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' | base64 -d > src-tauri/icons/icon.png",
    "            echo 'scaffold generated'",
    "          fi",
    "",
]

wf_path = ".github/workflows/release.yml"
lines = open(wf_path, encoding="utf-8", errors="replace").read().split("\n")
s = next((i for i, l in enumerate(lines) if "name: Scaffold minimal" in l), None)
e = next((i for i, l in enumerate(lines) if i > (s or 0) and "name: Install the Rust target" in l), None)
if s is None or e is None:
    raise SystemExit("range not found")
lines[s:e] = scaffold
open(wf_path, "w", encoding="utf-8").write("\n".join(lines))
print("workflow scaffold rewritten (chr-escaped payloads)")
