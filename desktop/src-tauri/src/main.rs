#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::{SocketAddr, TcpStream};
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

fn daemon_port() -> u16 {
    std::env::var("SPRING_MCP_DAEMON_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT)
}

fn is_daemon_reachable(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

/// Resolve the Node.js executable across platforms.
/// On macOS GUI apps (launched from Finder / Applications), PATH often excludes
/// Homebrew (/opt/homebrew/bin), /usr/local/bin, nvm, fnm, or volta.
fn resolve_node_binary() -> PathBuf {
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

    PathBuf::from("node")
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
    if let Ok(exe) = std::env::current_exe() {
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

fn ensure_daemon_running(port: u16, resource_dir: Option<PathBuf>) {
    if is_daemon_reachable(port) {
        return;
    }

    let node_bin = resolve_node_binary();
    let mut cmd = if let Some(cli) = locate_cli_script(resource_dir) {
        let mut c = Command::new(&node_bin);
        c.arg(cli).arg("daemon").arg("--port").arg(port.to_string());
        c
    } else {
        let mut c = Command::new("spring-mcp");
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

    let _ = cmd.spawn();

    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if is_daemon_reachable(port) {
            break;
        }
        thread::sleep(Duration::from_millis(120));
    }
}

fn main() {
    let port = daemon_port();

    tauri::Builder::default()
        .setup(move |app| {
            let res_dir = app.path().resource_dir().ok();
            ensure_daemon_running(port, res_dir);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Spring Boot MCP desktop application");
}
