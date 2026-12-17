#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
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

fn wait_for_loopback(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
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

    let child = if TcpStream::connect(("127.0.0.1", port)).is_ok() {
        None
    } else {
        let script = companion_entrypoint();
        let spawned = Command::new("node")
            .arg(script)
            .env("XPS_VAULT_HOST", "127.0.0.1")
            .env("XPS_VAULT_PORT", port.to_string())
            .spawn()
            .ok();
        let _ = wait_for_loopback(port, Duration::from_secs(5));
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
                    }
                }
            }
        }
    });
}
