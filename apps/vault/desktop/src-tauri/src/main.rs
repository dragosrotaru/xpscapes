#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod security;

use std::io::{BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent};

struct DaemonState(Mutex<Option<Child>>);

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadinessLine {
    xpscapes_vault_ready: bool,
    port: u16,
    launch_proof: String,
}

fn terminate_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn finder_safe_path() -> String {
    let inherited = std::env::var("PATH").unwrap_or_default();
    #[cfg(target_os = "macos")]
    {
        let prefix = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin";
        if inherited.is_empty() {
            return format!("{prefix}:/usr/bin:/bin");
        }
        return format!("{prefix}:{inherited}");
    }
    #[cfg(not(target_os = "macos"))]
    {
        inherited
    }
}

fn resolve_node_binary() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            #[cfg(target_os = "windows")]
            let bundled = dir.join("xpscapes-node.exe");
            #[cfg(not(target_os = "windows"))]
            let bundled = dir.join("xpscapes-node");
            if bundled.is_file() {
                return bundled;
            }
        }
    }
    PathBuf::from("node")
}

fn resolve_entrypoint(resource_dir: Option<&PathBuf>) -> (PathBuf, Option<PathBuf>) {
    if let Ok(explicit) = std::env::var("XPS_VAULT_SERVER") {
        return (PathBuf::from(explicit), None);
    }
    if let Some(res_dir) = resource_dir {
        let bundled = res_dir.join("resources").join("vault-daemon.mjs");
        if bundled.is_file() {
            let ui_dir = res_dir.join("resources").join("ui");
            return (bundled, ui_dir.is_dir().then_some(ui_dir));
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("src")
        .join("server.ts");
    (dev, None)
}

fn verify_vault_health(port: u16, expected_proof: &str) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let req =
        format!("GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = Vec::new();
    let cap = (security::MAX_HEALTH_RESPONSE_BYTES + 1) as u64;
    if stream.take(cap).read_to_end(&mut buf).is_err() {
        return false;
    }
    if buf.len() > security::MAX_HEALTH_RESPONSE_BYTES {
        return false;
    }
    let Some(parsed) = security::parse_health_http_response(&buf) else {
        return false;
    };
    parsed.ok
        && parsed.app == "xpscapes-vault@1"
        && parsed
            .launch_proof
            .as_deref()
            .is_some_and(|proof| security::ct_eq(proof.as_bytes(), expected_proof.as_bytes()))
}

/// UX-11: Always spawn a private sidecar on an OS-assigned ephemeral loopback port with a fresh
/// 256-bit launch secret, independently compute the expected HMAC-SHA256 proof in Rust from the
/// launch secret and bound port, verify the sidecar's stdout proof in constant time, and confirm
/// `/api/health` presents the exact matching proof. Never attach to an existing listener.
fn spawn_private_sidecar(resource_dir: Option<&PathBuf>) -> Result<(Child, u16), String> {
    let secret = security::generate_launch_secret()?;
    let node_bin = resolve_node_binary();
    let (script, ui_dir) = resolve_entrypoint(resource_dir);

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script)
        .env("PATH", finder_safe_path())
        .env("XPS_VAULT_HOST", "127.0.0.1")
        .env("XPS_VAULT_PORT", "0")
        .env("XPS_VAULT_LAUNCH_SECRET", &secret)
        .stdout(Stdio::piped());
    if let Some(ui) = ui_dir {
        cmd.env("XPS_VAULT_UI_DIR", ui);
    }

    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "Failed to spawn vault sidecar ({}): {e}",
            node_bin.display()
        )
    })?;

    let Some(stdout) = child.stdout.take() else {
        terminate_child(&mut child);
        return Err("Vault sidecar stdout pipe unavailable.".to_string());
    };
    let mut reader = BufReader::new(stdout);
    let line = match security::read_bounded_line(&mut reader, security::MAX_READINESS_LINE_BYTES) {
        Ok(line) => line,
        Err(err) => {
            terminate_child(&mut child);
            return Err(err);
        }
    };

    let ready: ReadinessLine = serde_json::from_str(line.trim()).map_err(|e| {
        terminate_child(&mut child);
        format!("Invalid sidecar readiness JSON: {e}")
    })?;
    if !ready.xpscapes_vault_ready || ready.port == 0 {
        terminate_child(&mut child);
        return Err("Sidecar readiness payload failed validation.".to_string());
    }

    let expected_proof =
        security::hmac_sha256_hex(&secret, &format!("xpscapes-vault-ready@{}", ready.port));
    if !security::ct_eq(ready.launch_proof.as_bytes(), expected_proof.as_bytes()) {
        terminate_child(&mut child);
        return Err("Sidecar readiness HMAC proof did not match launch secret.".to_string());
    }

    // Keep draining sidecar stdout on a background thread so subsequent log lines never trigger EPIPE/SIGPIPE.
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    });
    if !verify_vault_health(ready.port, &expected_proof) {
        terminate_child(&mut child);
        return Err("Sidecar /api/health did not match per-launch HMAC proof.".to_string());
    }

    Ok((child, ready.port))
}

fn main() {
    let app = tauri::Builder::default()
        .manage(DaemonState(Mutex::new(None)))
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let (child, port) = spawn_private_sidecar(resource_dir.as_ref())
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::Other, msg))?;

            if let Some(state) = app.try_state::<DaemonState>() {
                if let Ok(mut guard) = state.0.lock() {
                    *guard = Some(child);
                }
            }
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
                        terminate_child(&mut proc);
                    }
                }
            }
        }
    });
}
