#!/usr/bin/env python3
"""Regenerate the M6 workflow: Windows Job Object ownership for the desktop
sidecar, per-user data dir, and the pipes-unconditional desktop terminal."""
import json

NL = chr(10)

# ---- server-side changes (index.ts + probe/local) are applied by separate edits;
# ---- this script fixes the WORKFLOW only (the user's "discuss with astra" ask).
conf = json.dumps({
    "productName": "ws_editor",
    "version": "0.1.0",
    "identifier": "dev.wseditor.shell",
    "build": {"frontendDist": "../dist/public"},
    "app": {"windows": [], "security": {"csp": None}},
    "bundle": {"active": True, "icon": ["icons/icon.png"]},
}, indent=2)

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
    'windows = { version = "0.58", features = ["Win32_System_JobObjects", "Win32_System_Threading", "Win32_Security"] }',
]

scaffold = [
    "      - name: Scaffold minimal src-tauri (per-file, only missing files)",
    "        if: startsWith(github.ref, 'refs/tags/v') || github.event_name == 'workflow_dispatch'",
    "        run: |",
    "          mkdir -p src-tauri/src src-tauri/icons",
    "          [ -f src-tauri/Cargo.toml ] || python3 -c \"import pathlib; pathlib.Path('src-tauri/Cargo.toml').write_text(chr(10).join(['[package]', 'name = \\\"ws-editor-shell\\\"', 'version = \\\"0.1.0\\\"', 'edition = \\\"2021\\\"', '', '[build-dependencies]', 'tauri-build = { version = \\\"2\\\", features = [] }', '', '[dependencies]', 'tauri = { version = \\\"2\\\", features = [] }', 'windows = { version = \\\"0.58\\\", features = [\\\"Win32_System_JobObjects\\\", \\\"Win32_System_Threading\\\", \\\"Win32_Security\\\"] }']))\"",
    "          [ -f src-tauri/tauri.conf.json ] || python3 -c \"import json,pathlib; pathlib.Path('src-tauri/tauri.conf.json').write_text(json.dumps({'productName':'ws_editor','version':'0.1.0','identifier':'dev.wseditor.shell','build':{'frontendDist':'../dist/public'},'app':{'windows':[],'security':{'csp':None}},'bundle':{'active':True,'icon':['icons/icon.png']}}, indent=2))\"",
    "          [ -f src-tauri/build.rs ] || python3 -c \"import pathlib; pathlib.Path('src-tauri/build.rs').write_text('fn main() { tauri_build::build() }')\"",
    "          [ -f src-tauri/src/main.rs ] || echo 'main.rs is committed in the repo (the real sidecar shell)'",
    "          printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' | base64 -d > src-tauri/icons/icon.png",
    "          [ -f src-tauri/icons/icon.ico ] || python3 -c \"import struct,pathlib,os; w=h=32; px=bytes([136,20,108,255])*1024; hdr=struct.pack('<IiiHHIIiiII',40,w,h*2,1,32,0,len(px)+h*4,0,0,0,0); andmask=bytes(h*4); img=hdr+px+andmask; entry=struct.pack('<BBBBHHII',w%256,h%256,0,0,1,32,len(img),22); os.makedirs('src-tauri/icons',exist_ok=True); pathlib.Path('src-tauri/icons/icon.ico').write_bytes(bytes([0,0,1,0,1,0])+entry+img)\"",
    "          echo 'scaffold ready (per-file generated)'",
    "",
]

wf_path = ".github/workflows/release.yml"
lines = open(wf_path, encoding="utf-8").read().split("\n")

s = next((i for i, l in enumerate(lines) if "name: Scaffold minimal" in l), None)
e = next((i for i, l in enumerate(lines) if i > (s or 0) and "name: Install the Rust target" in l), None)
if s is None or e is None:
    raise SystemExit("scaffold range not found")
lines[s:e] = scaffold
open(wf_path, "w", encoding="utf-8").write("\n".join(lines))
print("workflow scaffold updated (Job Object deps + windows:[] conf)")
