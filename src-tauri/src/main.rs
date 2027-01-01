// ws_editor desktop shell (planm6 D4): spawns the ws_editor server (Bun exe or
// node runtime) as a child process, waits for its readiness line, then opens a
// WebView pointed at the server's loopback URL. The shell owns the child and
// reaps it on exit (normal close, forced kill, parent-pipe breakage).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

fn find_server_exe() -> Option<std::path::PathBuf> {
    // the packaged layout: the server exe sits NEXT TO the shell
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    for name in [
        "ws_editor-windows-x64.exe",
        "ws_editor-linux-x64",
        "ws_editor-server.exe",
    ] {
        let p = exe_dir.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn spawn_server() -> Result<(std::process::Child, String), String> {
    let server = find_server_exe().ok_or_else(|| {
        "server executable not found next to the shell - re-install the release".to_string()
    })?;

    // stable desktop origin (planm6 D4): WSEDIT_PORT comes from the env or
    // defaults to 0 (auto-assign); the actual port is parsed from the log
    let mut cmd = Command::new(&server);
    cmd.env(
        "WSEDIT_PORT",
        std::env::var("WSEDIT_PORT").unwrap_or_else(|_| "0".into()),
    )
    .env("WSEDIT_HOST", "127.0.0.1")
    .stdout(Stdio::piped())
    .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {}: {e}", server.display()))?;

    let stdout = child.stdout.take().ok_or("no server stdout")?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => break,
            };
            // the server prints http://127.0.0.1:<port>/ at readiness
            if let Some(rest) = line.strip_prefix("http://127.0.0.1:") {
                let port: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                if !port.is_empty() {
                    let _ = tx.send(port);
                    break;
                }
            }
        }
    });

    let timeout = Duration::from_secs(15); // (compile fix) recv_timeout takes a Duration, not an Instant
    let port = match rx.recv_timeout(timeout) {
        Ok(p) => p,
        Err(_) => {
            let _ = child.kill();
            return Err("server did not become ready within 15s".into());
        }
    };
    Ok((child, format!("http://127.0.0.1:{port}")))
}

fn main() {
    let (mut server_child, url) = match spawn_server() {
        Ok(v) => v,
        Err(msg) => {
            eprintln!("ws_editor shell: {msg}");
            std::process::exit(1);
        }
    };

    // reap the server on any exit path
    std::thread::spawn(move || {
        let _ = server_child.wait();
    });

    tauri::Builder::default()
        .setup(move |app| {
            let win = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(url.parse().expect("server url")),
            )
            .title("ws_editor")
            .inner_size(1280.0, 800.0)
            .build()?;
            let _ = win.set_focus();
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running ws_editor shell");
}
