#!/usr/bin/env python3
"""Regenerate the scaffold step using a SINGLE-QUOTED bash heredoc for the
python payload — no double-quote nesting, no escape mangling possible.
The heredoc delimiter must sit at line start inside the YAML run block, so
the python script is written to /tmp first (cat > /tmp/x.py << 'EOF' ...
EOF) then executed."""
import json

NL = chr(10)

def pywrite(path, content_lines):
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
})  # single-line JSON (no newlines to mangle)
buildrs = ["fn main() { tauri_build::build() }"]
mainrs = [
    "#![cfg_attr(not(debug_assertions), windows_subsystem = " + chr(34) + "windows" + chr(34) + ")]",
    "fn main() {",
    "  tauri::Builder::default()",
    "    .run(tauri::generate_context!())",
    '    .expect("tauri probe failed");',
    "}",
]

# Build the scaffold step. The 4 files are written via ONE python3 heredoc
# script (cat > /tmp/scaffold.py << 'PYEOF' ... PYEOF; python3 /tmp/scaffold.py).
# Single-quoted delimiter = no shell interpolation; the python content uses
# triple-quoted strings — immune to double-quote mangling.
scaffold = [
    "      - name: Scaffold minimal src-tauri (only if the repo has none)",
    "        if: startsWith(github.ref, 'refs/tags/v')",
    "        run: |",
    "          if [ -d src-tauri ]; then",
    '            echo "src-tauri exists - building the real app (later milestones)"',
    "          else",
    "            mkdir -p src-tauri/src src-tauri/icons",
    "            cat > /tmp/wsed-scaffold.py << 'PYEOF'",
    "            import pathlib",
    "            root = pathlib.Path('src-tauri')",
    "            (root / 'Cargo.toml').write_text('''" + NL.join(cargo) + "''')",
    "            (root / 'tauri.conf.json').write_text('''" + conf + "''')",
    "            (root / 'build.rs').write_text('" + buildrs[0] + "')",
    "            (root / 'src' / 'main.rs').write_text('''" + NL.join(mainrs) + "''')",
    "            print('scaffold written')",
    "            PYEOF",
    "            python3 /tmp/wsed-scaffold.py",
    "            printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' | base64 -d > src-tauri/icons/icon.png",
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
print("workflow scaffold rewritten with the heredoc python writer")
