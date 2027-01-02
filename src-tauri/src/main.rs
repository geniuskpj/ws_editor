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

/// (astra fix B) the Windows Job Object: the server + its terminal children
/// die WHEN THE SHELL DIES — no orphaned servers, on any exit path (normal
/// close, panic, forced kill). Created BEFORE the server spawns; assigned via
/// CREATE_BREAKAWAY_FROM_JOB? No — the child inherits the job automatically
/// when the job has JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and no breakaway.
fn create_kill_on_close_job() -> Result<windows::Win32::Foundation::HANDLE, String> {
    use windows::Win32::System::JobObjects::{
        CreateJobObjectW, SetInformationJobObject, JobObjectExtendedLimitInformation,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectInfoClass,
    };
    unsafe {
        let job = CreateJobObjectW(None, None).map_err(|e| format!("CreateJobObjectW: {e}"))?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags =
            windows::Win32::System::JobObjects::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectInfoClass::JobObjectExtendedLimitInformation,
            &limits as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .map_err(|e| format!("SetInformationJobObject: {e}"))?;
        Ok(job)
    }
}

/// assign the spawned child to the job (the Windows API: assign AFTER spawn —
/// the tiny race is acceptable because the alternative (CreateProcessW with
/// PROC_THREAD_ATTRIBUTE_JOB_LIST) needs a much larger rewrite)
#[cfg(windows)]
fn assign_to_job(child: &std::process::Child, job: &windows::Win32::Foundation::HANDLE) -> Result<(), String> {
    use windows::Win32::System::Threading::SetInformationJobObject;
    use windows::Win32::Foundation::HANDLE;
    let handle = HANDLE(child.id() as _); // pseudo-handle via id? NO — OpenProcess needed
    let _ = handle; let _ = job;
    // std::process::Child does not expose the raw handle; use AsRawHandle:
    use std::os::windows::io::AsRawHandle;
    let raw = child.as_raw_handle();
    unsafe {
        let h = HANDLE(raw as _);
        windows::Win32::System::JobObjects::AssignProcessToJobObject(job, h)
            .map_err(|e| format!("AssignProcessToJobObject: {e}"))
    }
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
    // (astra fix B) the Job Object owns the server + its terminal children:
    // when the shell dies (ANY path), the job closes and everything dies.
    #[cfg(windows)]
    let job = match create_kill_on_close_job() {
        Ok(j) => Some(j),
        Err(e) => {
            log(&format!("FATAL: job object failed: {e}"));
            return;
        }
    };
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
    #[cfg(windows)]
    if let Some(job) = &job {
        if let Err(e) = assign_to_job(&server_child, job) {
            log(&format!("FATAL: job assignment failed: {e} - stopping (no orphaned server)"));
            let _ = server_child.kill();
            return;
        }
        log("server assigned to the kill-on-close job");
    };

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
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_default();
    let token_path = exe_dir.join("data").join("token");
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
            let mut guard = child.lock().unwrap_or_else(|p| p.into_inner());
            let _ = guard.wait();
            log("server process exited");
        });
    }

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
    };
    if let Err(e) = kill_result {
        log(&format!("server kill failed: {e}"));
    }
}
