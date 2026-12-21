#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::{Read, Write};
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

/// Strip Windows extended-length verbatim path prefix (`\\?\`) before passing paths to Node.js.
/// Tauri's `resource_dir()` and `std::fs::canonicalize()` return `\\?\C:\...` on Windows,
/// which can break Node's ESM loader and relative `node_modules` resolution.
fn normalize_path_for_node(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", stripped));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

/// Look up an executable on PATH (used when GUI launchers provide a usable PATH).
fn find_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        #[cfg(target_os = "windows")]
        {
            for ext in ["exe", "cmd", "bat"] {
                let candidate = dir.join(format!("{}.{}", name, ext));
                if candidate.is_file() {
                    return Some(normalize_path_for_node(candidate));
                }
            }
        }
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(normalize_path_for_node(candidate));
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

    #[cfg(target_os = "windows")]
    {
        if let Some(found) = find_on_path("node") {
            return found;
        }
        // nvm-windows active symlink (e.g. C:\Program Files\nodejs or D:\nvm4w\nodejs)
        if let Ok(nvm_symlink) = std::env::var("NVM_SYMLINK") {
            let candidate = PathBuf::from(nvm_symlink).join("node.exe");
            if candidate.is_file() {
                return normalize_path_for_node(candidate);
            }
        }
        // nvm-windows installed versions (e.g. D:\nvm4w\v22.14.0\node.exe)
        if let Ok(nvm_home) = std::env::var("NVM_HOME") {
            if let Some(found) = newest_versioned_binary(PathBuf::from(nvm_home), "node.exe") {
                return normalize_path_for_node(found);
            }
        }
        // Managed Node runtime downloaded into <stateDir>\runtimes\node\<ver>\node.exe
        if let Some(found) = newest_versioned_binary(
            default_state_dir().join("runtimes").join("node"),
            "node.exe",
        ) {
            return normalize_path_for_node(found);
        }
        let mut direct_candidates: Vec<PathBuf> = Vec::new();
        for env_key in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(pf) = std::env::var(env_key) {
                direct_candidates.push(PathBuf::from(pf).join("nodejs").join("node.exe"));
            }
        }
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let la = PathBuf::from(local_app);
            direct_candidates.push(la.join("Programs").join("nodejs").join("node.exe"));
            direct_candidates.push(la.join("Volta").join("bin").join("node.exe"));
        }
        if let Some(home) = home_dir() {
            direct_candidates.push(home.join(".volta").join("bin").join("node.exe"));
            direct_candidates.push(home.join("scoop").join("apps").join("nodejs").join("current").join("node.exe"));
            direct_candidates.push(home.join("scoop").join("apps").join("nodejs-lts").join("current").join("node.exe"));
        }
        direct_candidates.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
        direct_candidates.push(PathBuf::from(r"C:\nvm4w\nodejs\node.exe"));
        direct_candidates.push(PathBuf::from(r"D:\nvm4w\nodejs\node.exe"));
        for candidate in direct_candidates {
            if candidate.is_file() {
                return normalize_path_for_node(candidate);
            }
        }
        if let Ok(appdata) = std::env::var("APPDATA") {
            let ad = PathBuf::from(appdata);
            if let Some(found) = newest_versioned_binary(ad.join("nvm"), "node.exe") {
                return normalize_path_for_node(found);
            }
            if let Some(found) = newest_versioned_binary(
                ad.join("fnm").join("node-versions"),
                "installation/node.exe",
            ) {
                return normalize_path_for_node(found);
            }
        }
        if let Some(home) = home_dir() {
            if let Some(found) = newest_versioned_binary(
                home.join(".fnm").join("node-versions"),
                "installation/node.exe",
            ) {
                return normalize_path_for_node(found);
            }
        }
        for nvm_root in [r"C:\nvm4w", r"D:\nvm4w"] {
            if let Some(found) = newest_versioned_binary(PathBuf::from(nvm_root), "node.exe") {
                return normalize_path_for_node(found);
            }
        }
        return PathBuf::from("node.exe");
    }

    #[cfg(not(target_os = "windows"))]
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
    fn join_segments(base: &PathBuf, segments: &[&str]) -> PathBuf {
        let mut p = base.clone();
        for seg in segments {
            p.push(seg);
        }
        p
    }
    const REL_CANDIDATES: &[&[&str]] = &[
        &["dist", "cli.js"],
        &["_up_", "_up_", "dist", "cli.js"],
        &["resources", "dist", "cli.js"],
        &["resources", "_up_", "_up_", "dist", "cli.js"],
        &["cli.js"],
    ];
    if let Some(res) = resource_dir {
        let res = normalize_path_for_node(res);
        for segs in REL_CANDIDATES {
            let candidate = join_segments(&res, segs);
            if candidate.is_file() {
                return Some(normalize_path_for_node(candidate));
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
        let exe = normalize_path_for_node(std::fs::canonicalize(&exe).unwrap_or(exe));
        for ancestor in exe.ancestors().take(6) {
            let base = ancestor.to_path_buf();
            for segs in REL_CANDIDATES.iter().take(4) {
                let candidate = join_segments(&base, segs);
                if candidate.is_file() {
                    return Some(normalize_path_for_node(candidate));
                }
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

/// Minimal JSON string lookup for a key (no external crates).
fn json_string_field(raw: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", key);
    let idx = raw.find(&needle)?;
    let rest = raw[idx + needle.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    if !rest.starts_with('"') {
        return None;
    }
    let mut out = String::new();
    let mut chars = rest[1..].chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(n) = chars.next() {
                    out.push(n);
                }
            }
            '"' => return Some(out),
            c => out.push(c),
        }
    }
    None
}

/// Minimal JSON unsigned integer lookup for a key (no external crates).
fn json_u32_field(raw: &str, key: &str) -> Option<u32> {
    let needle = format!("\"{}\"", key);
    let idx = raw.find(&needle)?;
    let rest = raw[idx + needle.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let num: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if num.is_empty() {
        return None;
    }
    num.parse().ok()
}

fn http_request_daemon(
    port: u16,
    method: &str,
    path: &str,
    body: &str,
    timeout: Duration,
) -> Option<(u16, String)> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));
    let req = if body.is_empty() && method.eq_ignore_ascii_case("GET") {
        format!(
            "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            method, path, port
        )
    } else {
        format!(
            "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            method, path, port, body.len(), body
        )
    };
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    if buf.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&buf);
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())?;
    let body = if let Some(idx) = text.find("\r\n\r\n") {
        text[idx + 4..].to_string()
    } else if let Some(idx) = text.find("\n\n") {
        text[idx + 2..].to_string()
    } else {
        String::new()
    };
    Some((status, body))
}

/// GET /api/health and return the Daemon `version` field when present.
fn get_daemon_health_version(port: u16) -> Option<String> {
    let (status, body) = http_request_daemon(
        port,
        "GET",
        "/api/health",
        "",
        Duration::from_millis(800),
    )?;
    if !(200..300).contains(&status) {
        return None;
    }
    let version = json_string_field(&body, "version")?.trim().to_string();
    if version.is_empty() {
        None
    } else {
        Some(version)
    }
}

/// Read Daemon PID from daemon.json (current) or state.json (legacy / task alias).
fn read_daemon_pid_from_state() -> Option<u32> {
    let dir = state_dir();
    let self_pid = std::process::id();
    for name in ["daemon.json", "state.json"] {
        let raw = match std::fs::read_to_string(dir.join(name)) {
            Ok(s) => s,
            Err(_) => continue,
        };
        if let Some(pid) = json_u32_field(&raw, "pid") {
            if pid > 0 && pid != self_pid {
                return Some(pid);
            }
        }
    }
    None
}

fn kill_pid(pid: u32) -> bool {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.creation_flags(CREATE_NO_WINDOW);
        return cmd.status().map(|s| s.success()).unwrap_or(false);
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .arg("-TERM")
            .arg(pid.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        thread::sleep(Duration::from_millis(200));
        let _ = Command::new("kill")
            .arg("-KILL")
            .arg(pid.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        true
    }
}

/// Ask the existing Daemon to exit so this shell can spawn the bundled CLI.
/// POST /api/shutdown, wait up to ~5s for the port to free, then kill PID from state files.
fn replace_outdated_daemon(port: u16) -> bool {
    let _ = post_to_daemon_checked(port, "/api/shutdown", "{}", Duration::from_secs(2));
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && is_daemon_reachable(port) {
        thread::sleep(Duration::from_millis(100));
    }
    if !is_daemon_reachable(port) {
        return true;
    }
    if let Some(pid) = read_daemon_pid_from_state() {
        let _ = kill_pid(pid);
        let extra = Instant::now() + Duration::from_secs(2);
        while Instant::now() < extra && is_daemon_reachable(port) {
            thread::sleep(Duration::from_millis(100));
        }
    }
    !is_daemon_reachable(port)
}

/// POST to the Daemon and return true when it answers with a 2xx status.
fn post_to_daemon_checked(port: u16, path: &str, body: &str, timeout: Duration) -> bool {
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

struct DaemonStartResult {
    ok: bool,
    node_bin: String,
    cli_script: String,
    bootstrap_log: PathBuf,
    error: Option<String>,
    stderr_tail: String,
}

fn read_log_tail(path: &PathBuf, max_lines: usize) -> String {
    let raw = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return String::new(),
    };
    let lines: Vec<&str> = raw.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].join("\n").trim().to_string()
}

fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn percent_encode_utf8(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn build_error_data_url(port: u16, res: &DaemonStartResult) -> String {
    let err_msg = res
        .error
        .as_deref()
        .unwrap_or("后台 Node.js 服务未能在预期时间内响应。");
    let tail_block = if res.stderr_tail.is_empty() {
        "（无启动输出，可能是未找到 Node.js 或进程被拦截）".to_string()
    } else {
        res.stderr_tail.clone()
    };
    let html = format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>App Services Manager MCP — 启动诊断</title>
<style>
  body {{ margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; background:#0f172a; color:#e2e8f0; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:24px; box-sizing:border-box; }}
  .card {{ max-width:760px; width:100%; background:#1e293b; border:1px solid #334155; border-radius:14px; padding:28px; box-shadow:0 20px 50px rgba(0,0,0,.45); }}
  h1 {{ margin:0 0 10px; font-size:20px; color:#f8fafc; }}
  p.lead {{ margin:0 0 18px; color:#cbd5e1; line-height:1.6; font-size:14px; }}
  .err {{ background:rgba(239,68,68,.12); border:1px solid rgba(239,68,68,.35); color:#fecaca; padding:12px 14px; border-radius:8px; font-size:13px; margin-bottom:16px; word-break:break-word; }}
  .kv {{ display:grid; grid-template-columns:130px 1fr; gap:8px 12px; font-size:13px; margin-bottom:16px; }}
  .k {{ color:#94a3b8; }}
  .v {{ color:#f1f5f9; font-family:Consolas,Menlo,monospace; word-break:break-all; }}
  pre {{ background:#020617; border:1px solid #334155; border-radius:8px; padding:12px; font-size:12px; color:#cbd5e1; overflow:auto; max-height:200px; white-space:pre-wrap; word-break:break-word; margin:0 0 18px; }}
  .actions {{ display:flex; gap:10px; align-items:center; flex-wrap:wrap; }}
  button {{ background:#3b82f6; color:#fff; border:none; border-radius:8px; padding:9px 18px; font-size:13px; cursor:pointer; font-weight:600; }}
  button:hover {{ background:#2563eb; }}
  .hint {{ font-size:12px; color:#94a3b8; }}
</style>
</head>
<body>
  <div class="card">
    <h1>后台服务（Daemon）未能启动</h1>
    <p class="lead">桌面端无法连接到本地服务 <code>127.0.0.1:{port}</code>。请检查系统是否已安装 <strong>Node.js &gt;= 20</strong>（若使用 nvm-windows，请先执行 <code>nvm use 20</code> 或更高版本），或根据下方诊断信息排查。</p>
    <div class="err">{err}</div>
    <div class="kv">
      <div class="k">Node.js 路径</div><div class="v">{node}</div>
      <div class="k">CLI 脚本路径</div><div class="v">{cli}</div>
      <div class="k">启动日志文件</div><div class="v">{log_path}</div>
    </div>
    <pre>{tail}</pre>
    <div class="actions">
      <button onclick="window.location.href='http://127.0.0.1:{port}'">重新连接 127.0.0.1:{port}</button>
      <span class="hint">也可在终端运行 <code>node &quot;{cli}&quot; daemon --port {port}</code> 查看完整报错</span>
    </div>
  </div>
</body>
</html>"#,
        port = port,
        err = html_escape(err_msg),
        node = html_escape(&res.node_bin),
        cli = html_escape(&res.cli_script),
        log_path = html_escape(&res.bootstrap_log.display().to_string()),
        tail = html_escape(&tail_block),
    );
    format!("data:text/html;charset=utf-8,{}", percent_encode_utf8(&html))
}

fn ensure_daemon_running(port: u16, resource_dir: Option<PathBuf>) -> DaemonStartResult {
    let log_dir = state_dir().join("system-logs");
    let _ = std::fs::create_dir_all(&log_dir);
    let bootstrap_log = log_dir.join("daemon-bootstrap.log");

    let expected_version = env!("CARGO_PKG_VERSION");
    let mut upgraded_from: Option<String> = None;
    if is_daemon_reachable(port) {
        match get_daemon_health_version(port) {
            Some(running) if running == expected_version => {
                tauri_log(
                    "INFO",
                    "tauri.daemon_already_running",
                    "Daemon already reachable",
                    Some(&format!(
                        "{{\"version\":\"{}\",\"port\":{}}}",
                        json_escape(&running),
                        port
                    )),
                );
                return DaemonStartResult {
                    ok: true,
                    node_bin: String::new(),
                    cli_script: String::new(),
                    bootstrap_log,
                    error: None,
                    stderr_tail: String::new(),
                };
            }
            running => {
                let from_version = running.unwrap_or_else(|| "unknown".to_string());
                tauri_log(
                    "INFO",
                    "tauri.daemon_version_mismatch",
                    "Reachable Daemon version differs from this desktop shell; replacing it",
                    Some(&format!(
                        "{{\"fromVersion\":\"{}\",\"toVersion\":\"{}\",\"port\":{}}}",
                        json_escape(&from_version),
                        json_escape(expected_version),
                        port
                    )),
                );
                let _ = replace_outdated_daemon(port);
                upgraded_from = Some(from_version);
            }
        }
    }

    let node_bin = normalize_path_for_node(resolve_node_binary());
    let cli_script = locate_cli_script(resource_dir).map(normalize_path_for_node);
    let node_str = node_bin.display().to_string();
    let cli_str = cli_script
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "asm-mcp (PATH fallback)".to_string());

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
        c.arg("--max-old-space-size=128");
        c.arg(&cli).arg("daemon").arg("--port").arg(port.to_string());
        if let Some(parent) = cli.parent() {
            c.current_dir(parent);
        }
        c
    } else {
        let bin = find_on_path("asm-mcp")
            .or_else(|| find_on_path("app-services-manager-mcp"))
            .or_else(|| find_on_path("spring-mcp"))
            .unwrap_or_else(|| PathBuf::from(if cfg!(target_os = "windows") { "asm-mcp.cmd" } else { "asm-mcp" }));
        let mut c = Command::new(bin);
        c.arg("daemon").arg("--port").arg(port.to_string());
        let mut node_options = std::env::var("NODE_OPTIONS").unwrap_or_default();
        if !node_options.contains("max-old-space-size") {
            if !node_options.is_empty() {
                node_options.push(' ');
            }
            node_options.push_str("--max-old-space-size=128");
            c.env("NODE_OPTIONS", node_options);
        }
        c
    };

    cmd.stdin(Stdio::null());
    match OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&bootstrap_log)
    {
        Ok(file) => {
            if let Ok(out_file) = file.try_clone() {
                cmd.stdout(Stdio::from(out_file));
            } else {
                cmd.stdout(Stdio::null());
            }
            cmd.stderr(Stdio::from(file));
        }
        Err(_) => {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }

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
            let spawned_pid = child.id();
            if let Ok(mut slot) = SPAWNED_DAEMON.lock() {
                *slot = Some(child);
            }
            let meta = format!(
                "{{\"node\":\"{}\",\"cli\":\"{}\",\"pid\":{},\"port\":{}}}",
                json_escape(&node_str),
                json_escape(&cli_str),
                spawned_pid,
                port
            );
            tauri_log("INFO", "tauri.daemon_spawned", "Spawned background Node daemon", Some(&meta));
        }
        Err(err) => {
            let err_msg = format!(
                "无法启动 Node.js 后台进程（请确认已安装 Node.js >= 20）：{}",
                err
            );
            let meta = format!(
                "{{\"node\":\"{}\",\"cli\":\"{}\",\"error\":\"{}\"}}",
                json_escape(&node_str),
                json_escape(&cli_str),
                json_escape(&err.to_string())
            );
            tauri_log("ERROR", "tauri.daemon_spawn_failed", &err_msg, Some(&meta));
            return DaemonStartResult {
                ok: false,
                node_bin: node_str,
                cli_script: cli_str,
                bootstrap_log,
                error: Some(err_msg),
                stderr_tail: String::new(),
            };
        }
    }

    let log_upgraded = || {
        if let Some(from_version) = upgraded_from.as_deref() {
            tauri_log(
                "INFO",
                "tauri.daemon_upgraded",
                "Replaced outdated Daemon with the bundled CLI",
                Some(&format!(
                    "{{\"fromVersion\":\"{}\",\"toVersion\":\"{}\",\"port\":{}}}",
                    json_escape(from_version),
                    json_escape(expected_version),
                    port
                )),
            );
        }
    };

    let deadline = Instant::now() + Duration::from_secs(12);
    while Instant::now() < deadline {
        if is_daemon_reachable(port) {
            tauri_log("INFO", "tauri.daemon_ready", "Daemon became reachable after spawn", None);
            log_upgraded();
            return DaemonStartResult {
                ok: true,
                node_bin: node_str,
                cli_script: cli_str,
                bootstrap_log,
                error: None,
                stderr_tail: String::new(),
            };
        }
        // Detect early exit so we don't wait 12s when Node crashes immediately.
        let exited = SPAWNED_DAEMON
            .lock()
            .ok()
            .and_then(|mut slot| slot.as_mut().and_then(|c| c.try_wait().ok().flatten()));
        if let Some(status) = exited {
            if is_daemon_reachable(port) {
                log_upgraded();
                return DaemonStartResult {
                    ok: true,
                    node_bin: node_str,
                    cli_script: cli_str,
                    bootstrap_log,
                    error: None,
                    stderr_tail: String::new(),
                };
            }
            let tail = read_log_tail(&bootstrap_log, 20);
            let err_msg = format!("后台 Node.js 进程启动后立即退出（exit status: {}）", status);
            let meta = format!(
                "{{\"node\":\"{}\",\"cli\":\"{}\",\"status\":\"{}\",\"tail\":\"{}\"}}",
                json_escape(&node_str),
                json_escape(&cli_str),
                json_escape(&status.to_string()),
                json_escape(&tail)
            );
            tauri_log("ERROR", "tauri.daemon_exited_early", &err_msg, Some(&meta));
            return DaemonStartResult {
                ok: false,
                node_bin: node_str,
                cli_script: cli_str,
                bootstrap_log,
                error: Some(err_msg),
                stderr_tail: tail,
            };
        }
        thread::sleep(Duration::from_millis(120));
    }

    let tail = read_log_tail(&bootstrap_log, 20);
    let err_msg = format!("后台服务在 12 秒内未能监听端口 {}", port);
    let meta = format!(
        "{{\"node\":\"{}\",\"cli\":\"{}\",\"port\":{},\"tail\":\"{}\"}}",
        json_escape(&node_str),
        json_escape(&cli_str),
        port,
        json_escape(&tail)
    );
    tauri_log("ERROR", "tauri.daemon_unreachable", &err_msg, Some(&meta));
    DaemonStartResult {
        ok: false,
        node_bin: node_str,
        cli_script: cli_str,
        bootstrap_log,
        error: Some(err_msg),
        stderr_tail: tail,
    }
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
            let start_result = ensure_daemon_running(port, res_dir);
            if let Some(win) = app.get_webview_window("main") {
                if start_result.ok {
                    if let Ok(url) = tauri::Url::parse(&format!("http://127.0.0.1:{}", port)) {
                        let _ = win.navigate(url);
                    }
                } else {
                    let err_url = build_error_data_url(port, &start_result);
                    if let Ok(url) = tauri::Url::parse(&err_url) {
                        let _ = win.navigate(url);
                    }
                }
                let _ = win.show();
                let _ = win.set_focus();
            }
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
