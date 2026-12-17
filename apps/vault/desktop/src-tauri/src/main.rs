#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent};

struct DaemonState(Mutex<Option<Child>>);

fn companion_entrypoint() -> PathBuf {
    if let Ok(explicit) = std::env::var("XPS_VAULT_SERVER") {
        return PathBuf::from(explicit);
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("src")
        .join("server.ts")
}

fn is_xpscapes_vault_listening(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 512];
    let n = stream.read(&mut buf).unwrap_or(0);
    let reply = String::from_utf8_lossy(&buf[..n]);
    reply.contains("\"xpscapes-vault@1\"")
}

fn wait_for_vault(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if is_xpscapes_vault_listening(port) {
            return true;
        }
        thread::sleep(Duration::from_millis(80));
    }
    false
}

fn main() {
    let port: u16 = std::env::var("XPS_VAULT_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4190);

    let child = if is_xpscapes_vault_listening(port) {
        None
    } else {
        let script = companion_entrypoint();
        let spawned = Command::new("node")
            .arg(script)
            .env("XPS_VAULT_HOST", "127.0.0.1")
            .env("XPS_VAULT_PORT", port.to_string())
            .spawn()
            .ok();
        let _ = wait_for_vault(port, Duration::from_secs(5));
        spawned
    };

    let app = tauri::Builder::default()
        .manage(DaemonState(Mutex::new(child)))
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                let target = format!("http://127.0.0.1:{port}/#identity");
                if let Ok(url) = target.parse() {
                    let _ = window.navigate(url);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build XP SCAPES Vault desktop shell");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<DaemonState>() {
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut proc) = guard.take() {
                        let _ = proc.kill();
                        let _ = proc.wait();
                    }
                }
            }
        }
    });
}
