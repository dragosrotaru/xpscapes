#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod security;

use std::io::{BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent};

struct DaemonState(Mutex<Option<Child>>);

impl DaemonState {
    fn shutdown(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut proc) = guard.take() {
                terminate_child(&mut proc);
            }
        }
    }
}

impl Drop for DaemonState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadinessLine {
    xpscapes_desktop_ready: bool,
    port: u16,
    launch_proof: String,
}

/// Gracefully shuts down the private desktop daemon so Vault, embedded Studio, and the
/// built-in Local Node tear down cleanly with zero orphaned processes.
fn terminate_child(child: &mut Child) {
    #[cfg(unix)]
    {
        const SIGTERM: i32 = 15;
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        if let Ok(pid) = i32::try_from(child.id()) {
            if pid > 0 {
                // SAFETY: `pid` is the positive process ID of our direct child process.
                unsafe {
                    kill(pid, SIGTERM);
                }
                let deadline = Instant::now() + Duration::from_secs(2);
                while Instant::now() < deadline {
                    match child.try_wait() {
                        Ok(Some(_)) => return,
                        Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                        Err(_) => break,
                    }
                }
            }
        }
    }

    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(target_os = "macos")]
fn discover_nvm_node_bins(home: &Path) -> Vec<PathBuf> {
    let versions_dir = home.join(".nvm").join("versions").join("node");
    let Ok(entries) = std::fs::read_dir(versions_dir) else {
        return Vec::new();
    };
    let mut parsed: Vec<((u32, u32, u32), PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let stripped = name_str.strip_prefix('v').unwrap_or(name_str);
        let mut parts = stripped.split('.');
        let major = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let minor = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let patch = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let bin = entry.path().join("bin");
        if bin.join("node").is_file() {
            parsed.push(((major, minor, patch), bin));
        }
    }
    parsed.sort_by(|a, b| b.0.cmp(&a.0));
    parsed.into_iter().map(|(_, p)| p).collect()
}

/// Builds a Finder-safe `PATH` that includes Homebrew and standard Node runtime locations
/// alongside the inherited environment `PATH`.
fn finder_safe_path() -> String {
    let inherited = std::env::var("PATH").unwrap_or_default();
    #[cfg(target_os = "macos")]
    {
        let mut segments: Vec<String> = vec![
            "/opt/homebrew/bin".to_string(),
            "/opt/homebrew/sbin".to_string(),
            "/usr/local/bin".to_string(),
        ];
        if let Ok(home) = std::env::var("HOME") {
            let home_path = PathBuf::from(home);
            for bin in discover_nvm_node_bins(&home_path) {
                if let Some(s) = bin.to_str() {
                    segments.push(s.to_string());
                }
            }
            for rel in [".volta/bin", ".fnm/current/bin", ".local/share/mise/shims"] {
                let candidate = home_path.join(rel);
                if candidate.is_dir() {
                    if let Some(s) = candidate.to_str() {
                        segments.push(s.to_string());
                    }
                }
            }
        }
        if inherited.is_empty() {
            segments.push("/usr/bin".to_string());
            segments.push("/bin".to_string());
        } else {
            segments.push(inherited);
        }
        return segments.join(":");
    }
    #[cfg(not(target_os = "macos"))]
    {
        inherited
    }
}

fn resolve_node_binary(path_env: &str) -> PathBuf {
    if let Ok(explicit) = std::env::var("XPS_DESKTOP_NODE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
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
    #[cfg(not(target_os = "windows"))]
    {
        for dir in std::env::split_paths(path_env) {
            let candidate = dir.join("node");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    let _ = path_env;
    PathBuf::from("node")
}

fn find_repo_root_from(start: &Path) -> Option<PathBuf> {
    let mut cur = if start.is_file() {
        start.parent()
    } else {
        Some(start)
    };
    for _ in 0..12 {
        let Some(dir) = cur else {
            break;
        };
        if dir.join("apps").join("desktop").join("package.json").is_file()
            || dir.join("pnpm-workspace.yaml").is_file()
        {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

fn resolve_repo_root(script: &Path) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("XPS_DESKTOP_REPO_ROOT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    if let Some(root) = find_repo_root_from(script) {
        return Some(root);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(root) = find_repo_root_from(&exe) {
            return Some(root);
        }
    }
    find_repo_root_from(Path::new(env!("CARGO_MANIFEST_DIR")))
}

fn resolve_entrypoint(resource_dir: Option<&Path>) -> (PathBuf, Option<PathBuf>) {
    if let Ok(explicit) = std::env::var("XPS_DESKTOP_SERVER") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return (PathBuf::from(trimmed), None);
        }
    }
    if let Some(res_dir) = resource_dir {
        let bundled = res_dir.join("resources").join("desktop-daemon.mjs");
        if bundled.is_file() {
            let ui_dir = res_dir.join("resources").join("ui");
            return (bundled, ui_dir.is_dir().then_some(ui_dir));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(root) = find_repo_root_from(&exe) {
            let dev_from_exe = root
                .join("apps")
                .join("desktop")
                .join("src")
                .join("server.ts");
            if dev_from_exe.is_file() {
                return (dev_from_exe, None);
            }
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("src")
        .join("server.ts");
    (dev, None)
}

fn verify_desktop_health(port: u16, expected_proof: &str) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(600)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1000)));
    let req = format!(
        "GET /api/desktop/health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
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
    security::verify_desktop_health_response(&buf, expected_proof)
}

/// Always spawn a private Unified Desktop sidecar on an OS-assigned ephemeral loopback port
/// with a fresh 256-bit launch secret, independently compute the expected HMAC-SHA256 proof
/// in Rust from the launch secret and bound port, verify the sidecar's stdout readiness proof
/// in constant time, and confirm `GET /api/desktop/health` presents `ok: true`,
/// `app: "xpscapes-desktop@1"`, and the exact matching proof. Never attach to an existing listener.
fn spawn_private_sidecar(resource_dir: Option<&Path>) -> Result<(Child, u16), String> {
    let secret = security::generate_launch_secret()?;
    let path_env = finder_safe_path();
    let node_bin = resolve_node_binary(&path_env);
    let (script, ui_dir) = resolve_entrypoint(resource_dir);
    let repo_root = resolve_repo_root(&script);

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script)
        .env("PATH", &path_env)
        .env("XPS_DESKTOP_HOST", "127.0.0.1")
        .env("XPS_DESKTOP_PORT", "0")
        .env("XPS_DESKTOP_LAUNCH_SECRET", &secret)
        .stdout(Stdio::piped());
    if let Some(ui) = ui_dir {
        cmd.env("XPS_DESKTOP_UI_DIR", ui);
    }
    if let Some(root) = repo_root {
        cmd.current_dir(&root);
        cmd.env("XPS_DESKTOP_REPO_ROOT", &root);
    }

    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "Failed to spawn XP Scapes desktop daemon ({} {}): {e}",
            node_bin.display(),
            script.display()
        )
    })?;

    let Some(stdout) = child.stdout.take() else {
        terminate_child(&mut child);
        return Err("Desktop sidecar stdout pipe unavailable.".to_string());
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
        format!("Invalid desktop sidecar readiness JSON: {e}")
    })?;
    if !ready.xpscapes_desktop_ready || ready.port == 0 {
        terminate_child(&mut child);
        return Err("Desktop sidecar readiness payload failed validation.".to_string());
    }

    let expected_proof = security::compute_desktop_launch_proof(&secret, ready.port);
    if !security::ct_eq(ready.launch_proof.as_bytes(), expected_proof.as_bytes()) {
        terminate_child(&mut child);
        return Err(
            "Desktop sidecar readiness HMAC proof did not match launch secret.".to_string(),
        );
    }

    // Drain remaining sidecar stdout on a background thread so subsequent log lines never trigger EPIPE/SIGPIPE.
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    });

    if !verify_desktop_health(ready.port, &expected_proof) {
        terminate_child(&mut child);
        return Err(
            "Desktop sidecar /api/desktop/health did not match per-launch HMAC proof.".to_string(),
        );
    }

    Ok((child, ready.port))
}

fn main() {
    let app = tauri::Builder::default()
        .manage(DaemonState(Mutex::new(None)))
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let (child, port) = spawn_private_sidecar(resource_dir.as_deref())
                .map_err(|msg| std::io::Error::new(std::io::ErrorKind::Other, msg))?;

            if let Some(state) = app.try_state::<DaemonState>() {
                if let Ok(mut guard) = state.0.lock() {
                    *guard = Some(child);
                }
            }
            if let Some(window) = app.get_webview_window("main") {
                let target = format!("http://127.0.0.1:{port}/");
                if let Ok(url) = target.parse() {
                    let _ = window.navigate(url);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build XP Scapes native desktop shell");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<DaemonState>() {
                state.shutdown();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_line_parses_expected_camel_case_payload() {
        let raw = r#"{"xpscapesDesktopReady":true,"port":51234,"launchProof":"abcdef0123456789"}"#;
        let parsed: ReadinessLine = serde_json::from_str(raw).expect("valid readiness JSON");
        assert_eq!(
            parsed,
            ReadinessLine {
                xpscapes_desktop_ready: true,
                port: 51234,
                launch_proof: "abcdef0123456789".to_string(),
            }
        );
    }

    #[test]
    fn readiness_line_rejects_vault_payload() {
        let raw = r#"{"xpscapesVaultReady":true,"port":4191,"launchProof":"abc"}"#;
        assert!(serde_json::from_str::<ReadinessLine>(raw).is_err());
    }

    #[test]
    fn finder_safe_path_contains_homebrew_on_macos() {
        let p = finder_safe_path();
        #[cfg(target_os = "macos")]
        {
            assert!(p.contains("/opt/homebrew/bin"));
            assert!(p.contains("/usr/local/bin"));
        }
        let _ = p;
    }

    #[test]
    fn resolve_repo_root_finds_workspace_from_manifest_dir() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let root = find_repo_root_from(manifest).expect("should find repo root");
        assert!(root.join("apps").join("desktop").join("package.json").is_file());
    }

    #[test]
    fn resolve_entrypoint_defaults_to_desktop_server_ts() {
        if std::env::var_os("XPS_DESKTOP_SERVER").is_none() {
            let (script, ui) = resolve_entrypoint(None);
            assert!(script.ends_with(Path::new("src").join("server.ts")));
            assert!(ui.is_none());
        }
    }
}
