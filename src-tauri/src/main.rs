// ws_editor desktop shell (planm6 D4, pi-web-ui pattern): extracts the server
// exe beside itself, spawns it with WSEDIT_TERM_BRIDGE=pipes (the GUI cannot
// run the pty probe — pi-web-ui's proven approach), connects the WebView to
// the KNOWN port (picked in Rust, not parsed from logs), and logs everything.
//
// (user report: "your code stucks — you need to split node_modules/cli/gui like
// pi-web-ui") — the root cause was the server's terminal probe hanging when
// spawned by the GUI: the probe tries script.exe/conhost bridges that need a
// console. pi-web-ui's GUI forces the pipe tier via env, which skips probing.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LOG: &str = "ws_editor-shell.log";
const SERVER_NAMES: &[&str] = &[
    "ws_editor-server-windows-x64.exe", // (the desktop-archive name)
    "ws_editor-windows-x64.exe",
    "ws_editor-server-linux-x64",
    "ws_editor-linux-x64",
    "ws_editor-server.exe",
];

fn log(msg: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(LOG) {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

/// (astra fix C) per-user data dir — %LOCALAPPDATA%/ws_editor/data. The server
/// writes token/journal/known-hosts HERE (never the download dir), and the
/// shell reads the token from the same place.
fn data_dir() -> std::path::PathBuf {
    if let Ok(la) = std::env::var("LOCALAPPDATA") {
        return std::path::PathBuf::from(la).join("ws_editor").join("data");
    }
    if let Ok(h) = std::env::var("HOME") {
        return std::path::PathBuf::from(h).join(".ws_editor").join("data");
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("data")))
        .unwrap_or_else(|| std::path::PathBuf::from("data"))
}

fn find_server_exe() -> Option<std::path::PathBuf> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    SERVER_NAMES
        .iter()
        .map(|name| exe_dir.join(name))
        .find(|p| p.is_file())
}

/// pi-web-ui pattern: bind a free port IN RUST so the GUI knows the URL before
/// spawning — no readiness parsing race at all.
/// (planm6 D4 stable origin) the desktop port persists in the per-user config —
/// the webview's localStorage (token, layout) is scoped per ORIGIN (host:port),
/// so a random port every launch wipes the UI state and forces token re-entry.
fn stable_port() -> Result<u16, String> {
    let dir = dirs_config();
    let file = dir.join("port.txt");
    if let Ok(saved) = std::fs::read_to_string(&file) {
        if let Ok(p) = saved.trim().parse::<u16>() {
            // the saved port is free? reuse it; busy -> warn + rebind
            if std::net::TcpListener::bind(("127.0.0.1", p)).is_ok() {
                std::fs::write(&file, p.to_string()).ok();
                return Ok(p);
            }
            log("WARN: the saved desktop port is in use - rebinding to a fresh one");
        }
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("cannot pick a free port: {e}"))?;
    let p = listener.local_addr().map_err(|e| e.to_string())?.port();
    std::fs::create_dir_all(&dir).ok();
    std::fs::write(&file, p.to_string()).ok();
    Ok(p)
}

fn dirs_config() -> std::path::PathBuf {
    // per-user config dir: %APPDATA%/ws_editor (win) | ~/.config/ws_editor (unix)
    if let Ok(cfg) = std::env::var("APPDATA") {
        return std::path::PathBuf::from(cfg).join("ws_editor");
    }
    if let Ok(home) = std::env::var("HOME") {
        return std::path::PathBuf::from(home).join(".config").join("ws_editor");
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| std::path::PathBuf::from("."))
}

fn spawn_server(port: u16) -> Result<std::process::Child, String> {
    let server = find_server_exe().ok_or_else(|| {
        "server exe not found next to the gui (looked for ws_editor-windows-x64.exe)".to_string()
    })?;
    log(&format!("spawning server: {}", server.display()));

    let mut cmd = Command::new(&server);
    // (desktop-fix 2, astra round-4) CREATE_NO_WINDOW — the server exe is a
    // console-subsystem binary; without this flag a visible CLI window opens
    // beside the GUI (user report). stdout/stderr are piped + drained, the
    // server needs no interactive console.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    // (pi-web-ui pattern) pipes tier = NO pty probe — the script.exe/conhost
    // probes need a console and HANG when spawned by a GUI process
    cmd.env("WSEDIT_TERM_BRIDGE", "pipes")
        .env("WSEDIT_PORT", port.to_string())
        .env("WSEDIT_HOST", "127.0.0.1")
        .env("WSEDIT_PACKAGED", "1")
        // (astra fix C) the per-user data dir - token/journal/known-hosts
        // persist here, never the download dir
        .env("WSEDIT_DATA_DIR", data_dir().to_string_lossy().to_string())
        .env(
            "WSEDIT_JOURNAL_DIR",
            data_dir().join("journal").to_string_lossy().to_string(),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {}: {e}", server.display()))?;
    log("server spawned (pipes terminal tier, no probe)");
    // (astra fix B, watchdog pattern) a PowerShell watchdog kills the ENTIRE
    // server tree when the SHELL process dies - no windows-crate dependency,
    // no FFI. The watchdog polls the shell PID every 2s and taskkill /T /F the
    // server when the shell is gone. On non-windows, the OS reaps naturally.
    #[cfg(windows)]
    {
        let shell_pid = std::process::id();
        let server_pid = child.id();
        // (astra merge-gate #2) PID-reuse guard: the watchdog exits WITHOUT
        // killing when (a) the server is already gone, or (b) the PID now
        // belongs to a DIFFERENT exe (the server path rides in the env)
        let ps_script = String::new() +
            "$shell=" + &shell_pid.to_string() +
            ";$server=" + &server_pid.to_string() +
            ";while($true){" +
            "Start-Sleep -Seconds 2;" +
            "$p=Get-Process -Id $server -ErrorAction SilentlyContinue;" +
            "if(-not $p){break};" +
            "if($p.Path -ne $env:WSEDIT_SERVER_EXE){break};" +
            "if(-not (Get-Process -Id $shell -ErrorAction SilentlyContinue)){" +
            "taskkill /T /F /PID $server 2>$null;break}" +
            "}";
        // (desktop-fix 2, astra round-4) the watchdog PS process ALSO got a
        // visible window — build the Command, hide it, then spawn
        let mut wd = Command::new("powershell");
        wd.args(["-NoProfile", "-Command", &ps_script])
            .env("WSEDIT_SERVER_EXE", &server)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            wd.creation_flags(0x0800_0000);
        }
        let _ = wd.spawn();
        log(&format!("watchdog armed (shell {shell_pid} -> server {server_pid})"));
    }
    // (deadlock fix) the pipes MUST be drained — an unread pipe buffer fills and
    // BLOCKS the server mid-startup (it never reaches listen()). Mirror both
    // streams into the log file.
    if let Some(out) = child.stdout.take() {
        std::thread::spawn(move || {
            let reader = BufReader::new(out);
            for line in reader.lines().map_while(Result::ok) {
                log(&format!("[server] {line}"));
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        std::thread::spawn(move || {
            let reader = BufReader::new(err);
            for line in reader.lines().map_while(Result::ok) {
                log(&format!("[server:err] {line}"));
            }
        });
    }
    Ok(child)
}

/// wait until the server answers HTTP on the KNOWN port (no log parsing)
fn wait_http(port: u16, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Ok(status) = reqwest_blocking_get(port, "/api/health") {
            if status == 200 {
                return Ok(());
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(format!(
        "server not ready within {}s (see the log for its startup output)",
        timeout.as_secs()
    ))
}

/// minimal blocking HTTP GET (no reqwest dep — std TCP)
fn reqwest_blocking_get(port: u16, path: &str) -> Result<u16, String> {
    use std::io::Read;
    // (bug fix) the old code connected to "127.0.0.1:PORT/api/health" as the
    // TcpStream address - the path made the address INVALID, so connect failed
    // on every poll and readiness never resolved (the user's FATAL at 45s even
    // though the server was serving)
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port))
        .map_err(|e| format!("connect: {e}"))?;
    stream
        .write_all(
            format!(
                "GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .map_err(|e| format!("write: {e}"))?;
    let mut buf = String::new();
    stream
        .read_to_string(&mut buf)
        .map_err(|e| format!("read: {e}"))?;
    // "HTTP/1.1 200 OK"
    buf.split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "bad response".into())
}

fn main() {
    log("shell starting");
    let port = match stable_port() {
        Ok(p) => p,
        Err(msg) => {
            log(&format!("FATAL: {msg}"));
            return;
        }
    };
    log(&format!("picked port {port}"));

    let mut server_child = match spawn_server(port) {
        Ok(c) => c,
        Err(msg) => {
            log(&format!("FATAL: {msg}"));
            return;
        }
    }
;

    // readiness: HTTP health check against the KNOWN port (up to 45s — the
    // server's own startup is short, but cold caches exist)
    if let Err(msg) = wait_http(port, Duration::from_secs(45)) {
        log(&format!("FATAL: {msg}"));
        let _ = server_child.kill();
        return;
    }
    log("server ready (HTTP 200)");
    // (desktop auth) hand the generated token to the webview via ?token= — the
    // UI bootstraps it into localStorage for this origin (random-port origins
    // are fresh, so the stored token never carries over)
    let mut url = format!("http://127.0.0.1:{port}");
    let _exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_default();
    // (astra fix 5) read the token from the SAME data dir the server uses
    // (WSEDIT_DATA_DIR) — the exe-dir guess mismatched on fresh installs
    let token_path = data_dir().join("token");
    if let Ok(tok) = std::fs::read_to_string(&token_path) {
        let tok = tok.trim().to_string();
        if !tok.is_empty() {
            url = format!("{url}?token={tok}");
            log("token passed to the webview via the URL");
        }
    }
    // (user report: gui closed silently after 'server ready') a PANIC in the
    // tauri setup/runtime prints to stderr which is INVISIBLE in a
    // windows_subsystem binary - route panics into the log file
    std::panic::set_hook(Box::new(|info| {
        log(&format!("PANIC: {info}"));
    }));
    log("opening webview");

    let server_child = Arc::new(Mutex::new(server_child));
    {
        let child = Arc::clone(&server_child);
        std::thread::spawn(move || {
            // (astra fix 3) poll with SHORT lock holds — holding the mutex
            // across wait() deadlocked the final kill (the lock was never
            // released while the server lived)
            loop {
                let exited = {
                    let mut guard = child.lock().unwrap_or_else(|p| p.into_inner());
                    guard.try_wait().map(|r| r.is_some()).unwrap_or(false)
                };
                if exited {
                    log("server process exited");
                    return;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        });
    }

    let kill_child = {
        let child = Arc::clone(&server_child);
        // (astra merge-gate r2 #2) the ROOT kill leaves bash children alive —
        // tree-kill first on windows (fire-and-forget; the root kill reaps)
        let server_pid = server_child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .id();
        move || {
            let kill_result = {
                let mut guard = child
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                // (astra merge-gate r3 #2) tree-kill ONLY while the handle is
                // still alive (try_wait Ok(None)) — a reaped PID can be reused
                // by an unrelated process; #[cfg] keeps linux compiling
                #[cfg(windows)]
                if guard.try_wait().map(|s| s.is_none()).unwrap_or(false) {
                    use std::os::windows::process::CommandExt;
                    // (astra merge-gate r4) one retry, and a LOGGED failure —
                    // the tree-kill is best-effort; the guaranteed mechanism
                    // (Job Object + KILL_ON_JOB_CLOSE) was attempted and broke
                    // the cross-compile CI twice (windows-crate features), so
                    // it is a documented M7 job, not silently dropped
                    for attempt in 1..=2 {
                        let mut tk = Command::new("taskkill");
                        tk.args(["/T", "/F", "/PID", &server_pid.to_string()]);
                        tk.creation_flags(0x0800_0000);
                        let ok = tk
                            .status()
                            .map(|s| s.success())
                            .unwrap_or(false);
                        if ok {
                            break;
                        }
                        log(&format!(
                            "tree-kill attempt {attempt} failed — retrying"
                        ));
                    }
                }
                guard.kill()
            };
            if let Err(e) = kill_result {
                log(&format!("server kill failed: {e}"));
            }
        }
    };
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
        .build(tauri::generate_context!())
        .and_then(|app| {
            // (astra merge-gate #1) Builder::run consumes the app and the
            // post-run kill is NOT guaranteed to execute — kill in the
            // RunEvent::Exit callback instead (covers graceful exits on
            // BOTH OSes; linux has no watchdog)
            // (astra merge-gate r2 #1) the closure is move + non-Copy — give
            // the exit callback a CLONE and keep the original for the error path
            let kill_for_exit = kill_child.clone();
            app.run(move |_app, event| {
                if let tauri::RunEvent::Exit = event {
                    log("RunEvent::Exit — stopping the server");
                    kill_for_exit();
                }
            });
            Ok(())
        });
    if let Err(e) = run_result {
        log(&format!("FATAL: tauri run loop exited: {e}"));
    }
    // (belt+braces) if RunEvent::Exit never fired (error path), kill here
    kill_child();
}
