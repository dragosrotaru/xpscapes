#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod security;

use std::io::{BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::{Color, NewWindowResponse};
use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

const STARTUP_READINESS_TIMEOUT: Duration = Duration::from_secs(20);
const SHUTDOWN_GRACE_PERIOD: Duration = Duration::from_secs(7);

static POPOUT_COUNTER: AtomicU64 = AtomicU64::new(1);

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

#[derive(Debug, PartialEq, Eq)]
struct ResolvedEntrypoint {
    script: PathBuf,
    ui_dir: Option<PathBuf>,
    is_bundled: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum NewWindowAction {
    LoopbackWebview(u16),
    ExternalBrowser,
    Deny,
}

/// Gracefully shuts down the private desktop daemon so Vault, embedded Studio, and the
/// built-in Local Node tear down cleanly with zero orphaned processes.
///
/// On Unix, the daemon runs in its own process group (`process_group(0)`). We send `SIGTERM`
/// first and wait up to `SHUTDOWN_GRACE_PERIOD` (7s) for `app.stop()` to finish; on timeout we
/// escalate with `SIGKILL` to the entire process group (`kill(-pid, SIGKILL)`) before reaping.
fn terminate_child(child: &mut Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }

    #[cfg(unix)]
    {
        const SIGTERM: i32 = 15;
        const SIGKILL: i32 = 9;
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        if let Ok(pid) = i32::try_from(child.id()) {
            if pid > 0 {
                // SAFETY: `pid` is the positive process ID of our direct un-reaped child process.
                unsafe {
                    kill(pid, SIGTERM);
                }
                let deadline = Instant::now() + SHUTDOWN_GRACE_PERIOD;
                while Instant::now() < deadline {
                    match child.try_wait() {
                        Ok(Some(_)) => return,
                        Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                        Err(_) => break,
                    }
                }
                // SAFETY: `pid` is still un-reaped and is the leader of its own process group
                // (`process_group(0)`), so `-pid` targets only the daemon and its descendants.
                unsafe {
                    kill(-pid, SIGKILL);
                }
            }
        }
    }

    let _ = child.kill();
    let _ = child.wait();
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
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
        if is_executable_file(&bin.join("node")) {
            parsed.push(((major, minor, patch), bin));
        }
    }
    parsed.sort_by(|a, b| b.0.cmp(&a.0));
    parsed.into_iter().map(|(_, p)| p).collect()
}

/// Builds a Finder-safe `PATH` keeping any non-empty inherited `PATH` first, followed by
/// standard Node version managers (nvm, volta, fnm, mise, asdf) and Homebrew / `/usr/local/bin`.
fn build_finder_safe_path(inherited: &str, home: Option<&Path>) -> String {
    #[cfg(target_os = "macos")]
    {
        let mut segments: Vec<String> = Vec::new();
        if !inherited.is_empty() {
            segments.push(inherited.to_string());
        }
        if let Some(home_path) = home {
            for bin in discover_nvm_node_bins(home_path) {
                if let Some(s) = bin.to_str() {
                    segments.push(s.to_string());
                }
            }
            for rel in [
                ".volta/bin",
                ".fnm/current/bin",
                "Library/Application Support/fnm/aliases/default/bin",
                ".local/share/fnm/aliases/default/bin",
                ".local/share/mise/shims",
                ".asdf/shims",
            ] {
                let candidate = home_path.join(rel);
                if candidate.is_dir() {
                    if let Some(s) = candidate.to_str() {
                        segments.push(s.to_string());
                    }
                }
            }
        }
        segments.push("/opt/homebrew/bin".to_string());
        segments.push("/opt/homebrew/sbin".to_string());
        segments.push("/usr/local/bin".to_string());
        if inherited.is_empty() {
            segments.push("/usr/bin".to_string());
            segments.push("/bin".to_string());
        }
        return segments.join(":");
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = home;
        inherited.to_string()
    }
}

fn finder_safe_path() -> String {
    let inherited = std::env::var("PATH").unwrap_or_default();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    build_finder_safe_path(&inherited, home.as_deref())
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
            if is_executable_file(&bundled) {
                return bundled;
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        for dir in std::env::split_paths(path_env) {
            let candidate = dir.join("node");
            if is_executable_file(&candidate) {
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
        if dir.join("apps").join("desktop").join("package.json").is_file() {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

fn resolve_repo_root(entry: &ResolvedEntrypoint) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("XPS_DESKTOP_REPO_ROOT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    if let Some(root) = find_repo_root_from(&entry.script) {
        return Some(root);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(root) = find_repo_root_from(&exe) {
            return Some(root);
        }
    }
    if entry.is_bundled {
        return None;
    }
    find_repo_root_from(Path::new(env!("CARGO_MANIFEST_DIR")))
}

fn resolve_entrypoint(resource_dir: Option<&Path>) -> ResolvedEntrypoint {
    if let Ok(explicit) = std::env::var("XPS_DESKTOP_SERVER") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return ResolvedEntrypoint {
                script: PathBuf::from(trimmed),
                ui_dir: None,
                is_bundled: false,
            };
        }
    }
    if let Some(res_dir) = resource_dir {
        let bundled = res_dir.join("resources").join("desktop-daemon.mjs");
        if bundled.is_file() {
            let ui_dir = res_dir.join("resources").join("ui");
            return ResolvedEntrypoint {
                script: bundled,
                ui_dir: ui_dir.is_dir().then_some(ui_dir),
                is_bundled: true,
            };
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
                return ResolvedEntrypoint {
                    script: dev_from_exe,
                    ui_dir: None,
                    is_bundled: false,
                };
            }
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("src")
        .join("server.ts");
    ResolvedEntrypoint {
        script: dev,
        ui_dir: None,
        is_bundled: false,
    }
}

fn read_readiness_line_with_timeout<R: Read + Send + 'static>(
    stream: R,
    timeout: Duration,
) -> Result<(String, BufReader<R>), String> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        let outcome = security::read_bounded_line(&mut reader, security::MAX_READINESS_LINE_BYTES)
            .map(|line| (line, reader));
        let _ = tx.send(outcome);
    });

    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err(format!(
            "Timed out waiting {}s for XP Scapes desktop sidecar readiness.",
            timeout.as_secs()
        )),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("Desktop sidecar readiness reader terminated unexpectedly.".to_string())
        }
    }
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

/// Returns `true` only for the embedded Tauri boot splash (`tauri://localhost`) or the verified
/// per-launch loopback daemon origin (`http://127.0.0.1:<port>`).
fn is_allowed_main_navigation(url: &Url, daemon_port: u16) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none() {
        return true;
    }
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(daemon_port)
}

/// Confines popout windows (Display Output, Phone Remote, Pop Out Studio) to `about:blank`
/// during initial handoff and their exact `http://127.0.0.1:<port>` origin.
fn is_allowed_popout_navigation(url: &Url, allowed_port: u16) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(allowed_port)
}

fn classify_new_window_url(url: &Url) -> NewWindowAction {
    if !url.username().is_empty() || url.password().is_some() {
        return NewWindowAction::Deny;
    }
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
        if let Some(port) = url.port() {
            if port > 0 {
                return NewWindowAction::LoopbackWebview(port);
            }
        }
        return NewWindowAction::Deny;
    }
    if url.scheme() == "https" && url.host_str().is_some() {
        return NewWindowAction::ExternalBrowser;
    }
    NewWindowAction::Deny
}

fn open_in_os_browser(url: &Url) {
    if url.scheme() != "https" || url.host_str().is_none() {
        return;
    }
    let raw = url.as_str();
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/usr/bin/open")
            .arg(raw)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("cmd")
            .args(["/C", "start", "", raw])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open")
            .arg(raw)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

/// Always spawn a private XP Scapes App sidecar on an OS-assigned ephemeral loopback port
/// with a fresh 256-bit launch secret, independently compute the expected HMAC-SHA256 proof
/// in Rust from the launch secret and bound port, verify the sidecar's stdout readiness proof
/// in constant time within a bounded startup deadline, and confirm `GET /api/desktop/health`
/// presents `ok: true`, `app: "xpscapes-desktop@1"`, and the exact matching proof.
/// Never attach to an existing listener.
fn spawn_private_sidecar(resource_dir: Option<&Path>) -> Result<(Child, u16), String> {
    let secret = security::generate_launch_secret()?;
    let path_env = finder_safe_path();
    let node_bin = resolve_node_binary(&path_env);
    let entry = resolve_entrypoint(resource_dir);
    if !entry.script.is_file() {
        return Err(format!(
            "XP Scapes desktop daemon entrypoint not found: {}",
            entry.script.display()
        ));
    }
    let repo_root = resolve_repo_root(&entry);

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&entry.script)
        .env("PATH", &path_env)
        .env("XPS_DESKTOP_HOST", "127.0.0.1")
        .env("XPS_DESKTOP_PORT", "0")
        .env("XPS_DESKTOP_LAUNCH_SECRET", &secret)
        .stdin(Stdio::null())
        .stdout(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    if let Some(ui) = &entry.ui_dir {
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
            entry.script.display()
        )
    })?;

    let Some(stdout) = child.stdout.take() else {
        terminate_child(&mut child);
        return Err("Desktop sidecar stdout pipe unavailable.".to_string());
    };
    let (line, mut reader) =
        match read_readiness_line_with_timeout(stdout, STARTUP_READINESS_TIMEOUT) {
            Ok(pair) => pair,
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

            let app_handle = app.handle().clone();
            let mut builder = if let Some(win_cfg) = app.config().app.windows.first() {
                WebviewWindowBuilder::from_config(app, win_cfg)?
            } else {
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("XP Scapes")
                    .inner_size(1440.0, 920.0)
                    .min_inner_size(1024.0, 680.0)
                    .background_color(Color(0x0c, 0x0c, 0x10, 0xff))
                    .resizable(true)
                    .center()
            };

            builder = builder
                .on_navigation(move |url| is_allowed_main_navigation(url, port))
                .on_new_window(move |url, features| match classify_new_window_url(&url) {
                    NewWindowAction::LoopbackWebview(target_port) => {
                        let id = POPOUT_COUNTER.fetch_add(1, Ordering::Relaxed);
                        let label = format!("xpscapes-popout-{id}");
                        let Ok(blank) = "about:blank".parse::<Url>() else {
                            return NewWindowResponse::Deny;
                        };
                        let popout = WebviewWindowBuilder::new(
                            &app_handle,
                            label,
                            WebviewUrl::External(blank),
                        )
                        .window_features(features)
                        .title("XP Scapes")
                        .background_color(Color(0x0c, 0x0c, 0x10, 0xff))
                        .on_navigation(move |nav| is_allowed_popout_navigation(nav, target_port))
                        .on_document_title_changed(|win, title| {
                            let _ = win.set_title(&title);
                        })
                        .build();
                        match popout {
                            Ok(window) => NewWindowResponse::Create { window },
                            Err(_) => NewWindowResponse::Deny,
                        }
                    }
                    NewWindowAction::ExternalBrowser => {
                        open_in_os_browser(&url);
                        NewWindowResponse::Deny
                    }
                    NewWindowAction::Deny => NewWindowResponse::Deny,
                });

            let window = builder.build()?;
            let target: Url = format!("http://127.0.0.1:{port}/").parse().map_err(|e| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("Invalid daemon URL: {e}"),
                )
            })?;
            window.navigate(target)?;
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
    use std::io::Cursor;

    #[derive(Debug)]
    struct BlockingReader;
    impl Read for BlockingReader {
        fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
            std::thread::sleep(Duration::from_secs(5));
            Ok(0)
        }
    }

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
    fn finder_safe_path_preserves_inherited_first_then_homebrew() {
        let p = build_finder_safe_path("/custom/node24/bin:/usr/bin", None);
        #[cfg(target_os = "macos")]
        {
            assert!(p.starts_with("/custom/node24/bin:/usr/bin:"));
            assert!(p.contains("/opt/homebrew/bin"));
            assert!(p.contains("/usr/local/bin"));
            let custom_idx = p.find("/custom/node24/bin").unwrap();
            let brew_idx = p.find("/opt/homebrew/bin").unwrap();
            assert!(custom_idx < brew_idx);
        }
        let _ = p;
    }

    #[test]
    fn read_readiness_line_with_timeout_reads_fast_and_times_out_when_stalled() {
        let fast = Cursor::new(b"{\"xpscapesDesktopReady\":true}\nrest\n".to_vec());
        let (line, mut reader) =
            read_readiness_line_with_timeout(fast, Duration::from_secs(2)).expect("fast read");
        assert_eq!(line, "{\"xpscapesDesktopReady\":true}\n");
        let mut rest = String::new();
        reader.read_to_string(&mut rest).expect("remaining bytes");
        assert_eq!(rest, "rest\n");

        let err = read_readiness_line_with_timeout(BlockingReader, Duration::from_millis(80))
            .expect_err("stalled sidecar should time out");
        assert!(err.contains("Timed out"));
    }

    #[test]
    fn resolve_repo_root_finds_workspace_and_skips_manifest_when_bundled() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let root = find_repo_root_from(manifest).expect("should find repo root");
        assert!(root.join("apps").join("desktop").join("package.json").is_file());

        if std::env::var_os("XPS_DESKTOP_REPO_ROOT").is_none() {
            let bundled = ResolvedEntrypoint {
                script: PathBuf::from("/nonexistent-bundle/Contents/Resources/resources/desktop-daemon.mjs"),
                ui_dir: None,
                is_bundled: true,
            };
            // Inside the worktree, `current_exe()` lives under `apps/desktop/src-tauri/target/...`,
            // so verify `find_repo_root_from` rejects arbitrary dirs without `apps/desktop/package.json`.
            assert!(find_repo_root_from(&bundled.script).is_none());
            assert!(find_repo_root_from(Path::new("/tmp")).is_none());
        }
    }

    #[test]
    fn resolve_entrypoint_defaults_to_desktop_server_ts() {
        if std::env::var_os("XPS_DESKTOP_SERVER").is_none() {
            let entry = resolve_entrypoint(None);
            assert!(entry.script.ends_with(Path::new("src").join("server.ts")));
            assert!(entry.ui_dir.is_none());
            assert!(!entry.is_bundled);
        }
    }

    #[test]
    fn main_navigation_confinement_allows_only_splash_and_bound_daemon() {
        let port = 54321;
        assert!(is_allowed_main_navigation(
            &Url::parse("tauri://localhost/index.html").unwrap(),
            port
        ));
        assert!(is_allowed_main_navigation(
            &Url::parse("http://127.0.0.1:54321/").unwrap(),
            port
        ));
        assert!(is_allowed_main_navigation(
            &Url::parse("http://127.0.0.1:54321/#studio").unwrap(),
            port
        ));

        for blocked in [
            "http://127.0.0.1:54322/",
            "http://localhost:54321/",
            "https://example.com/",
            "file:///etc/passwd",
            "http://user:pass@127.0.0.1:54321/",
            "tauri://evil.example/index.html",
            "javascript:alert(1)",
        ] {
            assert!(
                !is_allowed_main_navigation(&Url::parse(blocked).unwrap(), port),
                "expected main navigation block for {blocked}"
            );
        }
    }

    #[test]
    fn new_window_classification_handles_loopback_popouts_and_external_https() {
        assert_eq!(
            classify_new_window_url(&Url::parse("http://127.0.0.1:4199/output").unwrap()),
            NewWindowAction::LoopbackWebview(4199)
        );
        assert_eq!(
            classify_new_window_url(&Url::parse("https://xpscapes.com/docs").unwrap()),
            NewWindowAction::ExternalBrowser
        );
        for denied in [
            "http://example.com/",
            "http://127.0.0.1/",
            "http://user@127.0.0.1:4199/",
            "https://user:pass@example.com/",
            "file:///tmp/test.html",
            "javascript:void(0)",
        ] {
            assert_eq!(
                classify_new_window_url(&Url::parse(denied).unwrap()),
                NewWindowAction::Deny,
                "expected deny for {denied}"
            );
        }
    }

    #[test]
    fn popout_navigation_confinement_locks_to_target_port() {
        assert!(is_allowed_popout_navigation(
            &Url::parse("about:blank").unwrap(),
            4199
        ));
        assert!(is_allowed_popout_navigation(
            &Url::parse("http://127.0.0.1:4199/remote").unwrap(),
            4199
        ));
        assert!(!is_allowed_popout_navigation(
            &Url::parse("http://127.0.0.1:4200/").unwrap(),
            4199
        ));
        assert!(!is_allowed_popout_navigation(
            &Url::parse("https://example.com/").unwrap(),
            4199
        ));
    }
}
