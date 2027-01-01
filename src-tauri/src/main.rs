// ws_editor desktop shell (planm6 D4): spawns the ws_editor server (Bun exe or
// node runtime) as a child process, waits for its readiness line, then opens a
// WebView pointed at the server's loopback URL.
//
// (user report: "gui closed without any log; bun closed after 20-30s") — the
// shell writes EVERYTHING to a log file beside the exe (eprintln is invisible
// in a windows_subsystem binary), and the server child is spawned with stdin
// null + stdout piped so its lifecycle is fully owned here.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const LOG: &str = "ws_editor-shell.log";

fn log(msg: &str) {
    // append beside the exe — visible to the user even without a console
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(LOG) {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

fn find_server_exe() -> Option<std::path::PathBuf> {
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
        "server exe not found next to the gui (looked for ws_editor-windows-x64.exe / ws_editor-linux-x64)".to_string()
    })?;
    log(&format!("spawning server: {}", server.display()));

    let mut cmd = Command::new(&server);
    // stdin NULL: the server's stdin guard must never see a closed pipe as a
    // shutdown signal when the gui owns it
    cmd.env(
        "WSEDIT_PORT",
        std::env::var("WSEDIT_PORT").unwrap_or_else(|_| "0".into()),
    )
    .env("WSEDIT_HOST", "127.0.0.1")
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {}: {e}", server.display()))?;
    log("server spawned, waiting for readiness");

    let stdout = child.stdout.take().ok_or("no server stdout")?;
    let stderr = child.stderr.take();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(rest) = line.strip_prefix("http://127.0.0.1:") {
                let port: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                if !port.is_empty() {
                    let _ = tx.send(port);
                    break;
                }
            }
        }
    });
    // mirror stderr into the log — server panics/crashes become visible
    if let Some(err) = stderr {
        std::thread::spawn(move || {
            let reader = BufReader::new(err);
            for line in reader.lines().map_while(Result::ok) {
                log(&format!("[server] {line}"));
            }
        });
    }

    // (user report: FATAL at 20s) the server's terminal probe runs BEFORE serve()
    // with up to 8s per candidate — on a cold start the probe alone can exceed 20s
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        match rx.try_recv() {
            Ok(port) => {
                log(&format!("server ready at port {port}"));
                return Ok((child, format!("http://127.0.0.1:{port}")));
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                return Err("server stdout closed before readiness (crashed?) — see the log".into());
            }
            Err(mpsc::TryRecvError::Empty) => {}
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            return Err("server did not become ready within 90s (probe/startup too slow - see the server log)".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn main() {
    log("shell starting");
    let (server_child, url) = match spawn_server() {
        Ok(v) => v,
        Err(msg) => {
            log(&format!("FATAL: {msg}"));
            eprintln!("ws_editor shell: {msg}");
            std::process::exit(1);
        }
    };

    // reap the server on any exit path — share it via Arc<Mutex> so the
    // final kill() can still reach it after the waiter thread takes ownership
    let server_child = std::sync::Arc::new(std::sync::Mutex::new(server_child));
    {
        let child = std::sync::Arc::clone(&server_child);
        std::thread::spawn(move || {
            let mut guard = child.lock().unwrap();
            let _ = guard.wait();
            log("server process exited");
        });
    }

    log(&format!("opening webview at {url}"));
    let run_result = tauri::Builder::default()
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
        .run(tauri::generate_context!());
    if let Err(e) = run_result {
        log(&format!("FATAL: tauri run loop exited: {e}"));
    }
    log("shell exiting — stopping the server");
    let kill_result = {
        let mut guard = server_child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.kill()
    }; // the temporary guard drops HERE, before the Arc
    if let Err(e) = kill_result {
        log(&format!("server kill failed: {e}"));
    }
}
