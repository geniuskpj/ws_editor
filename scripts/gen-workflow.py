#!/usr/bin/env python3
"""Regenerate .github/workflows/release.yml — the scaffold uses python3 -c
writers whose \\n sequences are constructed WITHOUT literal backslash-n in
this file (chr(10)), so no shell/heredoc can mangle them."""
import json

NL = chr(10)          # newline character
BS = chr(92)          # backslash
ESCN = BS + "n"       # the two-character escape sequence "\n"

# python3 -c writer snippets: each is a one-line bash command whose python
# string literals embed newlines via chr(10) concatenation — immune to
# shell/heredoc escape mangling.
def pywrite(path, content_lines):
    # build: python3 -c "import pathlib; pathlib.Path('p').write_text(chr(10).join(['l1','l2']))"
    inner = ", ".join("'" + l.replace("'", "' + chr(39) + '") + "'" for l in content_lines)
    return 'python3 -c "import pathlib; pathlib.Path(' + "'" + path + "'" + ').write_text(chr(10).join([' + inner + ']))"'

cargo = [
    "[package]",
    'name = "ws-editor-shell"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
    "[build-dependencies]",
    'tauri-build = { version = "2", features = [] }',
    "",
    "[dependencies]",
    'tauri = { version = "2", features = [] }',
]
conf = json.dumps({
    "productName": "ws_editor",
    "version": "0.1.0",
    "identifier": "dev.wseditor.shell",
    "build": {"frontendDist": "../dist/public"},
    "app": {"windows": [{"title": "ws_editor", "width": 800, "height": 600}],
            "security": {"csp": None}},
    "bundle": {"active": True, "icon": ["icons/icon.png"]},
})
buildrs = ["fn main() { tauri_build::build() }"]
mainrs = [
    "#![cfg_attr(not(debug_assertions), windows_subsystem = \"windows\")]",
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
    "            echo \"src-tauri exists - building the real app (later milestones)\"",
    "          else",
    "            mkdir -p src-tauri/src src-tauri/icons",
    "            " + pywrite("src-tauri/Cargo.toml", cargo),
    "          " + pywrite("src-tauri/tauri.conf.json", [conf]),
    "          " + pywrite("src-tauri/build.rs", buildrs),
    "          " + pywrite("src-tauri/src/main.rs", mainrs),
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
print("workflow regenerated with chr(10)-based writers")
