#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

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

fn locate_cli_script() -> Option<PathBuf> {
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

fn ensure_daemon_running(port: u16) {
    if is_daemon_reachable(port) {
        return;
    }

    let mut cmd = if let Some(cli) = locate_cli_script() {
        let mut c = Command::new("node");
        c.arg(cli).arg("daemon").arg("--port").arg(port.to_string());
        c
    } else {
        let mut c = Command::new("spring-mcp");
        c.arg("daemon").arg("--port").arg(port.to_string());
        c
    };

    let _ = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();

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
    ensure_daemon_running(port);

    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Spring Boot MCP desktop application");
}
