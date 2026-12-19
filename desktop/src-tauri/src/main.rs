#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::time::{SystemTime, UNIX_EPOCH};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::Manager;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const DEFAULT_PORT: u16 = 47891;

/// Read APP_SERVICES_MCP_<suffix>, falling back to the legacy SPRING_MCP_<suffix>.
fn app_env(suffix: &str) -> Option<String> {
    for prefix in ["APP_SERVICES_MCP_", "SPRING_MCP_"] {
        if let Ok(v) = std::env::var(format!("{}{}", prefix, suffix)) {
            if !v.trim().is_empty() {
                return Some(v);
            }
        }
    }
    None
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let home = std::env::var("USERPROFILE").ok();
    #[cfg(not(target_os = "windows"))]
    let home = std::env::var("HOME").ok();
    home.filter(|h| !h.trim().is_empty()).map(PathBuf::from)
}

/// ~/.app-services-manager-mcp, or the legacy ~/.spring-mcp when only it exists.
fn default_state_dir() -> PathBuf {
    let home = home_dir().unwrap_or_else(|| PathBuf::from("."));
    let next = home.join(".app-services-manager-mcp");
    if next.is_dir() {
        return next;
    }
    let legacy = home.join(".spring-mcp");
    if legacy.is_dir() {
        return legacy;
    }
    next
}

fn daemon_port() -> u16 {
    app_env("DAEMON_PORT")
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT)
}

fn is_daemon_reachable(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

/// Return the newest `<dir>/<version>/<suffix>` binary (versions compared numerically).
fn newest_versioned_binary(dir: PathBuf, suffix: &str) -> Option<PathBuf> {
    fn version_key(name: &str) -> Vec<u64> {
        name.trim_start_matches('v')
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse::<u64>().ok())
            .collect()
    }
    let mut versions: Vec<(Vec<u64>, PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| {
            let key = version_key(&e.file_name().to_string_lossy());
            (key, e.path().join(suffix))
        })
        .filter(|(_, p)| p.is_file())
        .collect();
    versions.sort_by(|a, b| a.0.cmp(&b.0));
    versions.pop().map(|(_, p)| p)
}

/// Look up an executable on PATH (used when GUI launchers provide a usable PATH).
fn find_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        {
            let candidate = dir.join(format!("{}.exe", name));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Resolve the Node.js executable across platforms.
/// GUI apps launched from Finder / Applications / Linux desktop launchers often get a
/// minimal PATH that excludes Homebrew (/opt/homebrew/bin), /usr/local/bin, nvm, fnm, or volta.
/// `SPRING_MCP_NODE` can be set to force a specific Node.js binary.
fn resolve_node_binary() -> PathBuf {
    if let Some(custom) = app_env("NODE") {
        let custom = PathBuf::from(custom);
        if custom.is_file() {
            return custom;
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mut candidates: Vec<PathBuf> = vec![
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
        ];
        if let Ok(home) = std::env::var("HOME") {
            let home_path = PathBuf::from(home);
            candidates.push(home_path.join(".volta/bin/node"));
            // Check latest nvm version if installed
            let nvm_dir = home_path.join(".nvm/versions/node");
            if let Ok(entries) = std::fs::read_dir(nvm_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok().map(|x| x.path().join("bin/node")))
                    .filter(|p| p.exists())
                    .collect();
                versions.sort();
                if let Some(latest) = versions.pop() {
                    candidates.insert(0, latest);
                }
            }
            // Check fnm
            let fnm_dir = home_path.join(".fnm/node-versions");
            if let Ok(entries) = std::fs::read_dir(fnm_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok().map(|x| x.path().join("installation/bin/node")))
                    .filter(|p| p.exists())
                    .collect();
                versions.sort();
                if let Some(latest) = versions.pop() {
                    candidates.insert(0, latest);
                }
            }
        }
        for c in candidates {
            if c.exists() {
                return c;
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        // 1. PATH (terminal launches, AppImage AppRun, etc.)
        if let Some(node) = find_on_path("node") {
            return node;
        }
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(home) = std::env::var("HOME") {
            let home_path = PathBuf::from(home);
            // 2. Managed runtimes installed by the built-in environment manager
            let managed = app_env("STATE_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(default_state_dir)
                .join("runtimes/node");
            let _ = &home_path;
            if let Some(node) = newest_versioned_binary(managed, "bin/node") {
                candidates.push(node);
            }
            // 3. Version managers: nvm / fnm / volta / asdf
            let nvm_dir = std::env::var("NVM_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home_path.join(".nvm"))
                .join("versions/node");
            if let Some(node) = newest_versioned_binary(nvm_dir, "bin/node") {
                candidates.push(node);
            }
            for fnm_dir in [
                home_path.join(".local/share/fnm/node-versions"),
                home_path.join(".fnm/node-versions"),
            ] {
                if let Some(node) = newest_versioned_binary(fnm_dir, "installation/bin/node") {
                    candidates.push(node);
                }
            }
            candidates.push(home_path.join(".volta/bin/node"));
            candidates.push(home_path.join(".asdf/shims/node"));
            candidates.push(home_path.join(".local/bin/node"));
        }
        // 4. System packages / snap
        candidates.push(PathBuf::from("/usr/local/bin/node"));
        candidates.push(PathBuf::from("/usr/bin/node"));
        candidates.push(PathBuf::from("/snap/bin/node"));
        for c in candidates {
            if c.is_file() {
                return c;
            }
        }
    }

    PathBuf::from("node")
}

/// Scan `<lib_dir>/<product>/dist/cli.js` (and `_up_/_up_/dist/cli.js`) for the bundled CLI.
fn find_cli_under_usr_lib(lib_dir: &PathBuf) -> Option<PathBuf> {
    let entries = match std::fs::read_dir(lib_dir) {
        Ok(entries) => entries,
        Err(_) => return None,
    };
    let mut dirs: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
    dirs.sort();
    for d in dirs {
        let name = d
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !(name.contains("spring") || name.contains("app services") || name.contains("app-services")) {
            continue;
        }
        for rel in ["dist/cli.js", "_up_/_up_/dist/cli.js"] {
            let candidate = d.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn locate_cli_script(resource_dir: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(res) = resource_dir {
        for rel in ["dist/cli.js", "_up_/_up_/dist/cli.js", "cli.js"] {
            let candidate = res.join(rel);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    // AppImage: $APPDIR points at the mounted squashfs root.
    if let Ok(appdir) = std::env::var("APPDIR") {
        if !appdir.trim().is_empty() {
            let appdir = PathBuf::from(appdir);
            if let Some(found) = find_cli_under_usr_lib(&appdir.join("usr/lib")) {
                return Some(found);
            }
        }
    }
    // Linux packages (.deb / .rpm) install resources under /usr/lib/<product>/,
    // standalone release binaries may sit next to a dist/ directory.
    #[cfg(target_os = "linux")]
    {
        if let Some(found) = find_cli_under_usr_lib(&PathBuf::from("/usr/lib")) {
            return Some(found);
        }
        for base in [
            "/usr/lib/App Services Manager MCP",
            "/usr/lib/app-services-manager-mcp-desktop",
            "/opt/app-services-manager-mcp",
            "/usr/lib/spring-boot-mcp-desktop",
            "/usr/lib/Spring Boot MCP",
            "/opt/spring-boot-mcp",
        ] {
            let candidate = PathBuf::from(base).join("dist/cli.js");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        // Resolve symlinks so launchers that symlink the binary still find dist/cli.js.
        let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
        for ancestor in exe.ancestors().take(6) {
            let candidate = ancestor.join("dist").join("cli.js");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for rel in ["../dist/cli.js", "dist/cli.js"] {
            let candidate = cwd.join(rel);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Tauri shell system logging: writes JSONL entries compatible with the Daemon's
// <stateDir>/system-logs/system.jsonl so shell startup problems are captured on disk
// even when the Daemon never comes up.
// ---------------------------------------------------------------------------

fn state_dir() -> PathBuf {
    if let Some(dir) = app_env("STATE_DIR") {
        return PathBuf::from(dir);
    }
    default_state_dir()
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// ISO-8601 UTC timestamp without external crates (civil-from-days algorithm).
fn iso_timestamp() -> String {
    let ms = now_millis();
    let secs = (ms / 1000) as i64;
    let millis = (ms % 1000) as u32;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y, mo, d, h, m, s, millis
    )
}

static DAEMON_PORT_FOR_LOG: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

fn tauri_log(level: &str, event: &str, message: &str, meta_json: Option<&str>) -> String {
    let id = format!("tauri-{:x}-{:x}", now_millis(), std::process::id());
    let mut line = format!(
        "{{\"id\":\"{}\",\"timestamp\":\"{}\",\"level\":\"{}\",\"source\":\"tauri\",\"event\":\"{}\",\"message\":\"{}\"",
        id,
        iso_timestamp(),
        json_escape(level),
        json_escape(event),
        json_escape(message)
    );
    if let Some(meta) = meta_json {
        line.push_str(",\"meta\":");
        line.push_str(meta);
    }
    line.push('}');

    // If the Daemon is already up, forward through HTTP so it lands in the Daemon's
    // in-memory ring + disk exactly once; otherwise persist directly to disk.
    let port = DAEMON_PORT_FOR_LOG.load(std::sync::atomic::Ordering::Relaxed);
    if port != 0 && is_daemon_reachable(port) {
        let body = line.replacen("\"source\":\"tauri\"", "\"source\":\"tauri\"", 1);
        if post_to_daemon(port, "/api/system-logs/report", &body) {
            return line;
        }
    }

    let dir = state_dir().join("system-logs");
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("system.jsonl"))
    {
        let _ = writeln!(f, "{}", line);
    }
    line
}

/// Best-effort HTTP POST of a JSON body to the local Daemon (no external crates).
fn post_to_daemon(port: u16, path: &str, body: &str) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(400)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        path,
        port,
        body.len(),
        body
    );
    stream.write_all(req.as_bytes()).is_ok()
}


// ---------------------------------------------------------------------------
// "Stop Daemon when the UI closes" setting (<stateDir>/settings.json -> stopDaemonOnUiClose)
// ---------------------------------------------------------------------------

/// Daemon child process spawned by this shell (None if the Daemon was already running).
static SPAWNED_DAEMON: std::sync::Mutex<Option<std::process::Child>> = std::sync::Mutex::new(None);
static CLOSE_HANDLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Minimal JSON boolean lookup for a key (no external crates).
fn json_bool_field(raw: &str, key: &str) -> Option<bool> {
    let needle = format!("\"{}\"", key);
    let idx = raw.find(&needle)?;
    let rest = raw[idx + needle.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    if rest.starts_with("true") {
        Some(true)
    } else if rest.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

fn stop_daemon_on_ui_close_enabled() -> bool {
    std::fs::read_to_string(state_dir().join("settings.json"))
        .ok()
        .and_then(|raw| json_bool_field(&raw, "stopDaemonOnUiClose"))
        .unwrap_or(false)
}

/// POST to the Daemon and return true when it answers with a 2xx status.
fn post_to_daemon_checked(port: u16, path: &str, body: &str, timeout: Duration) -> bool {
    use std::io::Read;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, timeout) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        path,
        port,
        body.len(),
        body
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 2") || head.starts_with("HTTP/1.0 2")
        }
        // The Daemon may close the connection while shutting down after accepting the request.
        _ => true,
    }
}

fn terminate_spawned_daemon() -> bool {
    let mut child = match SPAWNED_DAEMON.lock() {
        Ok(mut slot) => match slot.take() {
            Some(c) => c,
            None => return false,
        },
        Err(_) => return false,
    };
    #[cfg(unix)]
    {
        let pid = child.id();
        // Ask the Daemon to shut down gracefully (stops managed services) before force killing.
        let _ = Command::new("kill")
            .arg("-TERM")
            .arg(pid.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return true;
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    true
}

/// Called when the desktop window/app is closing.
fn handle_ui_close(port: u16) {
    if CLOSE_HANDLED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    if !stop_daemon_on_ui_close_enabled() {
        tauri_log(
            "INFO",
            "tauri.ui_closed_daemon_kept",
            "Desktop UI closed; Daemon kept running in background (stopDaemonOnUiClose=false)",
            None,
        );
        return;
    }
    if !is_daemon_reachable(port) {
        tauri_log(
            "INFO",
            "tauri.ui_closed_daemon_not_running",
            "Desktop UI closed with stopDaemonOnUiClose=true, but Daemon was not running",
            None,
        );
        return;
    }
    let http_ok = post_to_daemon_checked(port, "/api/shutdown", "{}", Duration::from_secs(2));
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && is_daemon_reachable(port) {
        thread::sleep(Duration::from_millis(100));
    }
    if !is_daemon_reachable(port) {
        tauri_log(
            "INFO",
            "tauri.ui_closed_daemon_stopped",
            "Desktop UI closed; Daemon and managed services stopped (stopDaemonOnUiClose=true)",
            Some(&format!(
                "{{\"httpShutdownAccepted\":{},\"port\":{}}}",
                http_ok, port
            )),
        );
        return;
    }
    let killed = terminate_spawned_daemon();
    tauri_log(
        if killed { "WARN" } else { "ERROR" },
        "tauri.ui_closed_daemon_stop_failed",
        if killed {
            "Graceful Daemon shutdown did not complete; terminated the Daemon process spawned by this shell"
        } else {
            "Graceful Daemon shutdown did not complete and the Daemon was not spawned by this shell; leaving it running"
        },
        Some(&format!(
            "{{\"httpShutdownAccepted\":{},\"port\":{}}}",
            http_ok, port
        )),
    );
}

fn ensure_daemon_running(port: u16, resource_dir: Option<PathBuf>) {
    if is_daemon_reachable(port) {
        tauri_log("INFO", "tauri.daemon_already_running", "Daemon already reachable", None);
        return;
    }

    let node_bin = resolve_node_binary();
    let cli_script = locate_cli_script(resource_dir);
    if cli_script.is_none() {
        tauri_log(
            "WARN",
            "tauri.cli_not_found",
            "Bundled dist/cli.js not found; falling back to 'asm-mcp' / 'spring-mcp' on PATH",
            None,
        );
    }
    let mut cmd = if let Some(cli) = cli_script.clone() {
        let mut c = Command::new(&node_bin);
        c.arg(cli).arg("daemon").arg("--port").arg(port.to_string());
        c
    } else {
        let bin = find_on_path("asm-mcp")
            .or_else(|| find_on_path("app-services-manager-mcp"))
            .or_else(|| find_on_path("spring-mcp"))
            .unwrap_or_else(|| PathBuf::from(if cfg!(target_os = "windows") { "asm-mcp.cmd" } else { "asm-mcp" }));
        let mut c = Command::new(bin);
        c.arg("daemon").arg("--port").arg(port.to_string());
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    // Linux/macOS: run the Daemon in its own process group so terminal signals
    // (Ctrl+C / SIGHUP delivered to the desktop shell's foreground group) do not
    // take the persistent Daemon down with the window.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    match cmd.spawn() {
        Ok(child) => {
            if let Ok(mut slot) = SPAWNED_DAEMON.lock() {
                *slot = Some(child);
            }
            let spawned_pid = SPAWNED_DAEMON
                .lock()
                .ok()
                .and_then(|slot| slot.as_ref().map(|c| c.id()))
                .unwrap_or(0);
            let meta = format!(
                "{{\"node\":\"{}\",\"cli\":\"{}\",\"pid\":{},\"port\":{}}}",
                json_escape(&node_bin.display().to_string()),
                json_escape(&cli_script.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "asm-mcp".to_string())),
                spawned_pid,
                port
            );
            tauri_log("INFO", "tauri.daemon_spawned", "Spawned background Node daemon", Some(&meta));
        }
        Err(err) => {
            let meta = format!(
                "{{\"node\":\"{}\",\"error\":\"{}\"}}",
                json_escape(&node_bin.display().to_string()),
                json_escape(&err.to_string())
            );
            tauri_log(
                "ERROR",
                "tauri.daemon_spawn_failed",
                &format!("Failed to spawn Node daemon (is Node.js installed and on PATH?): {}", err),
                Some(&meta),
            );
            return;
        }
    }

    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if is_daemon_reachable(port) {
            let line = tauri_log("INFO", "tauri.daemon_ready", "Daemon became reachable after spawn", None);
            // Forward the ready marker to the Daemon as well (already persisted on disk above).
            let _ = line;
            return;
        }
        thread::sleep(Duration::from_millis(120));
    }
    tauri_log(
        "ERROR",
        "tauri.daemon_unreachable",
        &format!("Daemon did not become reachable on port {} within 6s", port),
        None,
    );
}

fn main() {
    let port = daemon_port();
    DAEMON_PORT_FOR_LOG.store(port, std::sync::atomic::Ordering::Relaxed);

    let app = tauri::Builder::default()
        .setup(move |app| {
            let res_dir = app.path().resource_dir().ok();
            tauri_log(
                "INFO",
                "tauri.start",
                "Tauri desktop shell starting",
                Some(&format!(
                    "{{\"os\":\"{}\",\"arch\":\"{}\",\"port\":{}}}",
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    port
                )),
            );
            ensure_daemon_running(port, res_dir);
            Ok(())
        })
        .build(tauri::generate_context!());

    match app {
        Ok(app) => {
            app.run(move |_app_handle, event| {
                if let tauri::RunEvent::Exit = event {
                    handle_ui_close(port);
                }
            });
        }
        Err(err) => {
            tauri_log(
                "ERROR",
                "tauri.run_failed",
                &format!("Tauri application failed: {}", err),
                None,
            );
        }
    }
}
