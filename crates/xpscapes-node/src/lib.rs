//! Pillar 5 — Real embeddable & standalone pure-Rust `xpscapes-node@1` HTTP/1.1 server.
//!
//! Built directly on `std::net::TcpListener` with zero external dependencies:
//! - Bounded connection concurrency (`max_connections`, fail-closed with 503 — never panics)
//! - Bounded header line reads (`.take()`), absolute Slowloris deadline, incremental body reads
//! - Rejects duplicate `Content-Length` (400) and `Transfer-Encoding` (501)
//! - KeyLog v2 rollback & fork protection (`compare_logs` -> 409) + `require_hardware` enforcement
//! - Signed `X-XP-Auth` (`xpscapes-vault-put@1`) enforcement, strict `cipher1:`/`env1:` CAS layout
//!   (`vault/<prefix>/<hex>.bin`), and atomic `0600` writes outside the state lock
//! - Verify-before-parse venue verification outside the write lock + atomic disk persistence

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use xpscapes_protocol::codec::{decode_base64, encode_base64, parse_json, JsonValue};
use xpscapes_protocol::csexp1::{
    decode_canonical, encode_canonical, read_canonical_record, CanonicalValue,
};
use xpscapes_protocol::keylog::{verify_log, LogState, SignedKeylogEntry};
use xpscapes_protocol::pkg::{
    is_package_id, read_package_record, validate_verified_pkg_bytes, verify_pkg_signature_only,
    PackageKind, PackageSigner, PreviousPackage, SignedPackageStatement, VerifiedPackageStatement,
    MAX_PKG_STATEMENT_JSON_BYTES,
};
use xpscapes_protocol::prompt::{
    is_prompt_id, read_prompt_body, validate_verified_prompt_bytes, verify_prompt_signature_only,
    PromptSigner, PromptVisibility, SignedPromptStatement, VerifiedPromptStatement,
    MAX_PROMPT_STATEMENT_JSON_BYTES,
};
use xpscapes_protocol::release_policy::{compare_logs, signer_at, LogRelation, SignerCheck};
use xpscapes_protocol::sha256::{is_valid_keylog_id, sha256, statement_id, to_hex};
use xpscapes_protocol::sshsig::{
    key_line, read_public_key, verify_signature, SshSigPolicy, SshSigResult, XPSCAPES_APPLICATION,
};
use xpscapes_protocol::suites::{has_hardware, meets_human_custody, suite_info, Suite};
use xpscapes_protocol::vault_envelope::{is_cipher_id, is_envelope_id};
use xpscapes_protocol::venue::{
    decode_venue_record, is_venue_id, parse_iso_ms, validate_verified_venue_bytes,
    venue_record_status, verify_venue_signature_only, PreviousVenue, SignedVenueStatement,
    VenueSigner, VenueStatus, VerifiedVenueStatement,
};

pub const NODE_PROTOCOL: &str = "xpscapes-node@1";
pub const NODE_ENGINE: &str = "xpscapes-node-rs";
pub const VAULT_PUT_NAMESPACE: &str = "xpscapes-vault-put@1";
pub const DEFAULT_MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
pub const DEFAULT_MAX_VAULT_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_HEADER_TIMEOUT_MS: u64 = 5_000;
pub const DEFAULT_BODY_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_MAX_CONNECTIONS: usize = 128;
pub const DEFAULT_MAX_CLOCK_SKEW_MS: i64 = 15 * 60 * 1000;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_REQUEST_LINE_BYTES: usize = 4096;
const MAX_VAULT_AUTH_HEADER_BYTES: usize = 128 * 1024;
const MAX_VAULT_PUT_RECORD_BYTES: usize = 64 * 1024;
const MAX_VAULT_BATCH_IDS: usize = 128;
const MAX_VAULT_LEASE_MS: i64 = 60 * 60 * 1000;
const MAX_STORED_PACKAGES: usize = 1024;
const MAX_STORED_PROMPTS: usize = 4096;
const DEFAULT_LIST_LIMIT: usize = 256;
const MAX_LIST_LIMIT: usize = 256;
const MAX_PERSISTED_PKG_FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_PERSISTED_PROMPT_FILE_BYTES: usize = 128 * 1024;
const MAX_PERSISTED_IDENTITY_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_PERSISTED_VENUE_FILE_BYTES: usize = 16 * 1024 * 1024;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
pub struct NodeConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub max_body_bytes: usize,
    pub max_vault_bytes: usize,
    pub header_timeout_ms: u64,
    pub body_timeout_ms: u64,
    pub max_connections: usize,
    pub max_clock_skew_ms: i64,
    pub require_hardware: bool,
    /// Must remain `false` in production; only tests or explicit local-only harnesses may opt in.
    pub allow_unauthenticated_local_vault: bool,
}

impl NodeConfig {
    pub fn local(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: data_dir.into(),
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
            max_vault_bytes: DEFAULT_MAX_VAULT_BYTES,
            header_timeout_ms: DEFAULT_HEADER_TIMEOUT_MS,
            body_timeout_ms: DEFAULT_BODY_TIMEOUT_MS,
            max_connections: DEFAULT_MAX_CONNECTIONS,
            max_clock_skew_ms: DEFAULT_MAX_CLOCK_SKEW_MS,
            require_hardware: true,
            allow_unauthenticated_local_vault: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeError(pub String);

impl fmt::Display for NodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NodeError {}

#[derive(Debug, Clone)]
pub struct CatalogRepo {
    pub name: String,
    pub title: String,
    pub latest_manifest: Option<String>,
    pub release_count: usize,
}

#[derive(Debug, Clone)]
struct StoredVenue {
    tip: VerifiedVenueStatement,
    history: Vec<VerifiedVenueStatement>,
}

#[derive(Debug, Clone)]
struct StoredPackage {
    tip: VerifiedPackageStatement,
    history: Vec<VerifiedPackageStatement>,
    saved_at: String,
}

#[derive(Debug, Clone)]
struct StoredPrompt {
    verified: VerifiedPromptStatement,
    saved_at: String,
}

struct NodeState {
    config: NodeConfig,
    origin: String,
    node_key: String,
    started_at: Instant,
    identities: BTreeMap<String, LogState>,
    venues: BTreeMap<String, StoredVenue>,
    packages: BTreeMap<String, StoredPackage>,
    prompts: BTreeMap<String, StoredPrompt>,
    repos: BTreeMap<String, CatalogRepo>,
    vault_count: usize,
}

/// RAII guard decrementing active connection counter on drop.
struct ConnectionGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Running embeddable or standalone `xpscapes-node@1` server handle.
pub struct NodeServer {
    addr: SocketAddr,
    url: String,
    shutdown: Arc<AtomicBool>,
    accept_handle: Option<JoinHandle<()>>,
    state: Arc<RwLock<NodeState>>,
}

impl NodeServer {
    /// Binds and starts the multi-threaded `xpscapes-node@1` HTTP/1.1 server.
    pub fn bind(config: NodeConfig) -> Result<Self, NodeError> {
        fs::create_dir_all(&config.data_dir).map_err(|e| {
            NodeError(format!(
                "Cannot create node data dir {}: {e}",
                config.data_dir.display()
            ))
        })?;
        for sub in [
            &["vault", "cipher1"][..],
            &["vault", "env1"][..],
            &["venues"][..],
            &["packages"][..],
            &["prompts"][..],
            &["identities"][..],
        ] {
            fs::create_dir_all(safe_data_join(&config.data_dir, sub)?)
                .map_err(|e| NodeError(format!("Cannot create data subdirectory: {e}")))?;
        }

        let bind_addr = format!("{}:{}", config.host, config.port);
        let listener = TcpListener::bind(&bind_addr)
            .map_err(|e| NodeError(format!("Cannot bind {bind_addr}: {e}")))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| NodeError(format!("Cannot configure listener: {e}")))?;
        let addr = listener
            .local_addr()
            .map_err(|e| NodeError(format!("Cannot read local addr: {e}")))?;
        let host_display = if addr.ip().is_ipv6() {
            format!("[{}]", addr.ip())
        } else {
            addr.ip().to_string()
        };
        let url = format!("http://{host_display}:{}", addr.port());

        let seed_path = safe_data_join(&config.data_dir, &["node-key.hex"])?;
        let node_key = if seed_path.exists() {
            fs::read_to_string(&seed_path)
                .map(|s| s.trim().to_owned())
                .unwrap_or_else(|_| derive_node_key(&url, &config.data_dir))
        } else {
            let nk = derive_node_key(&url, &config.data_dir);
            let _ = write_atomic_0600(&seed_path, format!("{nk}\n").as_bytes());
            nk
        };

        let identities = load_persisted_identities(&config.data_dir)?;
        let venues = load_persisted_venues(&config.data_dir, &identities, config.require_hardware);
        let packages =
            load_persisted_packages(&config.data_dir, &identities, config.require_hardware);
        let prompts =
            load_persisted_prompts(&config.data_dir, &identities, config.require_hardware);
        let existing_vault_count =
            count_files(&safe_data_join(&config.data_dir, &["vault", "cipher1"])?)
                + count_files(&safe_data_join(&config.data_dir, &["vault", "env1"])?);

        let max_conns = config.max_connections.max(1);
        let state = Arc::new(RwLock::new(NodeState {
            config,
            origin: url.clone(),
            node_key,
            started_at: Instant::now(),
            identities,
            venues,
            packages,
            prompts,
            repos: BTreeMap::new(),
            vault_count: existing_vault_count,
        }));

        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_bg = Arc::clone(&shutdown);
        let state_bg = Arc::clone(&state);
        let active_conns = Arc::new(AtomicUsize::new(0));

        let accept_handle = thread::Builder::new()
            .name("xps-node-accept".into())
            .spawn(move || {
                while !shutdown_bg.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _peer)) => {
                            let prev = active_conns.fetch_add(1, Ordering::AcqRel);
                            if prev >= max_conns {
                                active_conns.fetch_sub(1, Ordering::AcqRel);
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                                let _ = write_http_response(
                                    &mut stream,
                                    &HttpResponse::error(
                                        503,
                                        "Server busy: connection limit reached.",
                                    ),
                                );
                                continue;
                            }
                            let guard = ConnectionGuard {
                                counter: Arc::clone(&active_conns),
                            };
                            let st = Arc::clone(&state_bg);
                            let spawn_res = thread::Builder::new()
                                .name("xps-node-conn".into())
                                .spawn(move || {
                                    let _guard = guard;
                                    let _ = handle_connection(stream, st);
                                });
                            if spawn_res.is_err() {
                                // `guard` was moved into closure only on Ok; if spawn fails before running,
                                // Rust drops the closure (and thus `guard`), decrementing `active_conns`.
                                continue;
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => {
                            if shutdown_bg.load(Ordering::Acquire) {
                                break;
                            }
                            thread::sleep(Duration::from_millis(20));
                        }
                    }
                }
            })
            .map_err(|e| NodeError(format!("Cannot spawn accept thread: {e}")))?;

        Ok(Self {
            addr,
            url,
            shutdown,
            accept_handle: Some(accept_handle),
            state,
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn register_catalog_repo(&self, repo: CatalogRepo) {
        if let Ok(mut st) = self.state.write() {
            st.repos.insert(repo.name.clone(), repo);
        }
    }

    /// Gracefully stops the accept loop and joins the listener thread.
    pub fn shutdown(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.addr);
        if let Some(handle) = self.accept_handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for NodeServer {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

fn derive_node_key(url: &str, dir: &Path) -> String {
    let mut input = Vec::new();
    input.extend_from_slice(b"xpscapes:nodekey1\0");
    input.extend_from_slice(url.as_bytes());
    input.push(0);
    input.extend_from_slice(dir.to_string_lossy().as_bytes());
    format!("nodekey1:{}", to_hex(&sha256(&input)))
}

fn count_files(dir: &Path) -> usize {
    fs::read_dir(dir)
        .map(|rd| rd.filter_map(Result::ok).count())
        .unwrap_or(0)
}

pub fn safe_data_join(root: &Path, segments: &[&str]) -> Result<PathBuf, NodeError> {
    let mut out = root.to_path_buf();
    for seg in segments {
        if seg.is_empty() || seg.contains('\0') || seg.contains('\\') {
            return Err(NodeError("Invalid data path segment.".into()));
        }
        for comp in Path::new(seg).components() {
            match comp {
                Component::Normal(p) => {
                    out.push(p);
                    if let Ok(meta) = fs::symlink_metadata(&out) {
                        if meta.file_type().is_symlink() {
                            return Err(NodeError(
                                "Refusing symlink inside node data directory.".into(),
                            ));
                        }
                    }
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(NodeError("Path escapes node data directory.".into()));
                }
            }
        }
    }
    if !out.starts_with(root) {
        return Err(NodeError("Path escapes node data directory.".into()));
    }
    Ok(out)
}

/// Atomically writes bytes via unique temp file (`0600` on Unix) + `sync_all` + `fs::rename`.
fn write_atomic_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create parent dir: {e}"))?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid file path.".to_owned())?;
    let tmp = path.with_file_name(format!(".{fname}.tmp.{pid}.{seq}"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("Cannot create temp file: {e}"))?;
        if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Cannot write temp file: {e}"));
        }
        if let Err(e) = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Cannot chmod temp file: {e}"));
        }
    }
    #[cfg(not(unix))]
    {
        if let Err(e) = fs::write(&tmp, bytes) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Cannot write temp file: {e}"));
        }
    }

    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Cannot rename temp file: {e}"));
    }
    Ok(())
}

/// Strict `apps/node` parity: ONLY `cipher1:<64 hex>` or `env1:<64 hex>` (`sha256:` is rejected).
fn parse_vault_digest(id: &str) -> Result<(&'static str, &str), (u16, String)> {
    if is_cipher_id(id) {
        Ok(("cipher1", &id["cipher1:".len()..]))
    } else if is_envelope_id(id) {
        Ok(("env1", &id["env1:".len()..]))
    } else {
        Err((
            400,
            "Vault object ID must be formatted as cipher1:<64 hex> or env1:<64 hex>.".into(),
        ))
    }
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Formats a Unix millisecond timestamp as canonical UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`).
fn format_utc_iso(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;

    // Howard Hinnant's civil-from-days algorithm (exact Gregorian proleptic calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn decode_percent(input: &str) -> Result<String, (u16, String)> {
    let b = input.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return Err((400, "Malformed percent-encoding in URL path.".into()));
            }
            let hex = std::str::from_utf8(&b[i + 1..i + 3])
                .map_err(|_| (400, "Malformed percent-encoding in URL path.".into()))?;
            let val = u8::from_str_radix(hex, 16)
                .map_err(|_| (400, "Malformed percent-encoding in URL path.".into()))?;
            out.push(val);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| (400, "Invalid UTF-8 in URL path.".into()))
}

struct HttpRequest {
    method: String,
    path: String,
    query: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

struct HttpResponse {
    status: u16,
    content_type: &'static str,
    cache_control: &'static str,
    body: Vec<u8>,
}

impl HttpResponse {
    fn json(status: u16, body: String) -> Self {
        Self {
            status,
            content_type: "application/json; charset=utf-8",
            cache_control: "no-store",
            body: format!("{body}\n").into_bytes(),
        }
    }

    fn error(status: u16, message: &str) -> Self {
        Self::json(
            status,
            format!("{{\"error\":\"{}\"}}", escape_json(message)),
        )
    }

    fn bytes(status: u16, data: Vec<u8>) -> Self {
        Self {
            status,
            content_type: "application/octet-stream",
            cache_control: "public, max-age=31536000, immutable",
            body: data,
        }
    }
}

fn status_reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}

fn handle_connection(stream: TcpStream, state: Arc<RwLock<NodeState>>) -> std::io::Result<()> {
    let (hdr_timeout, body_timeout, max_body, max_vault) = match state.read() {
        Ok(st) => (
            Duration::from_millis(st.config.header_timeout_ms),
            Duration::from_millis(st.config.body_timeout_ms),
            st.config.max_body_bytes,
            st.config.max_vault_bytes,
        ),
        Err(_) => {
            let mut s = stream;
            let _ = s.set_nonblocking(false);
            return write_http_response(&mut s, &HttpResponse::error(500, "Internal server error."));
        }
    };
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(hdr_timeout))?;
    stream.set_write_timeout(Some(hdr_timeout))?;

    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);

    let resp = match read_http_request(&mut reader, hdr_timeout, body_timeout, max_body, max_vault)
    {
        Ok(Some(req)) => route_request(&req, &state),
        Ok(None) => return Ok(()),
        Err((status, msg)) => HttpResponse::error(status, &msg),
    };

    write_http_response(&mut writer, &resp)
}

/// Bounded line read using `.take(cap + 1)` — prevents OOM if client omits `\n`.
fn read_line_bounded(
    reader: &mut BufReader<TcpStream>,
    cap: usize,
    deadline: Instant,
) -> Result<Option<String>, (u16, String)> {
    let now = Instant::now();
    if now >= deadline {
        return Err((408, "Request header timeout.".into()));
    }
    let _ = reader
        .get_ref()
        .set_read_timeout(Some(deadline.saturating_duration_since(now)));

    let mut buf = Vec::new();
    let mut limited = reader.by_ref().take((cap + 1) as u64);
    let n = limited.read_until(b'\n', &mut buf).map_err(|e| {
        if matches!(
            e.kind(),
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
        ) {
            (408, "Request header timeout.".into())
        } else {
            (400, "Failed to read HTTP header line.".into())
        }
    })?;
    if n == 0 {
        return Ok(None);
    }
    if n > cap || (n == cap && !buf.ends_with(b"\n")) {
        return Err((413, "HTTP headers exceed limit.".into()));
    }
    let line = String::from_utf8(buf).map_err(|_| (400, "Invalid UTF-8 in HTTP headers.".into()))?;
    Ok(Some(line))
}

fn read_http_request(
    reader: &mut BufReader<TcpStream>,
    hdr_timeout: Duration,
    body_timeout: Duration,
    max_body: usize,
    max_vault: usize,
) -> Result<Option<HttpRequest>, (u16, String)> {
    let hdr_deadline = Instant::now() + hdr_timeout;
    let Some(request_line) =
        read_line_bounded(reader, MAX_REQUEST_LINE_BYTES, hdr_deadline)?
    else {
        return Ok(None);
    };
    let parts: Vec<&str> = request_line
        .trim_end_matches(['\r', '\n'])
        .split(' ')
        .collect();
    if parts.len() != 3 || !parts[2].starts_with("HTTP/1.") {
        return Err((400, "Malformed HTTP/1.1 request line.".into()));
    }
    let method = parts[0].to_owned();
    let target = parts[1];
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_owned(), q.to_owned()),
        None => (target.to_owned(), String::new()),
    };

    let mut total_hdr = request_line.len();
    let mut content_length: Option<usize> = None;
    let mut headers = BTreeMap::new();

    // Allow larger header budget specifically for `X-XP-Auth` on vault PUTs while still strictly bounded.
    let hdr_budget = if method == "PUT" && path.starts_with("/api/v1/vault/") {
        MAX_HEADER_BYTES + MAX_VAULT_AUTH_HEADER_BYTES
    } else {
        MAX_HEADER_BYTES
    };

    loop {
        let remaining = hdr_budget.saturating_sub(total_hdr);
        if remaining == 0 {
            return Err((413, "HTTP headers exceed limit.".into()));
        }
        let Some(line) = read_line_bounded(reader, remaining, hdr_deadline)? else {
            return Err((400, "Unexpected EOF while reading headers.".into()));
        };
        total_hdr += line.len();
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        let Some((k, v)) = trimmed.split_once(':') else {
            return Err((400, "Malformed HTTP header.".into()));
        };
        let key_lower = k.trim().to_ascii_lowercase();
        let val_trim = v.trim();
        if key_lower == "transfer-encoding" {
            return Err((501, "Transfer-Encoding is not supported.".into()));
        }
        if key_lower == "content-length" {
            if content_length.is_some() {
                return Err((400, "Duplicate Content-Length header.".into()));
            }
            let parsed = val_trim
                .parse::<usize>()
                .map_err(|_| (400, "Invalid Content-Length header.".into()))?;
            content_length = Some(parsed);
        }
        headers.insert(key_lower, val_trim.to_owned());
    }

    let declared_len = content_length.unwrap_or(0);
    let limit = if method == "PUT" && path.starts_with("/api/v1/vault/") {
        max_vault
    } else {
        max_body
    };
    if declared_len > limit {
        return Err((413, format!("Request body exceeds {limit} bytes.")));
    }

    // Incremental body read with small initial allocation + absolute body deadline.
    let mut body = Vec::with_capacity(declared_len.min(8192));
    if declared_len > 0 {
        let body_deadline = Instant::now() + body_timeout;
        let mut remaining = declared_len;
        let mut chunk = [0u8; 8192];
        while remaining > 0 {
            let now = Instant::now();
            if now >= body_deadline {
                return Err((408, "Request body timeout.".into()));
            }
            let _ = reader
                .get_ref()
                .set_read_timeout(Some(body_deadline.saturating_duration_since(now)));
            let to_read = remaining.min(chunk.len());
            let n = reader.read(&mut chunk[..to_read]).map_err(|e| {
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) {
                    (408, "Request body timeout.".into())
                } else {
                    (400, "Incomplete HTTP request body.".into())
                }
            })?;
            if n == 0 {
                return Err((400, "Incomplete HTTP request body.".into()));
            }
            body.extend_from_slice(&chunk[..n]);
            remaining -= n;
        }
    }

    Ok(Some(HttpRequest {
        method,
        path,
        query,
        headers,
        body,
    }))
}

fn write_http_response(writer: &mut TcpStream, resp: &HttpResponse) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: {}\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        resp.status,
        status_reason(resp.status),
        resp.content_type,
        resp.body.len(),
        resp.cache_control,
    );
    writer.write_all(header.as_bytes())?;
    writer.write_all(&resp.body)?;
    writer.flush()
}

fn route_request(req: &HttpRequest, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if req.method == "OPTIONS" {
        return HttpResponse {
            status: 204,
            content_type: "text/plain",
            cache_control: "no-store",
            body: Vec::new(),
        };
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/v1/health") => handle_health(state),
        ("GET", "/api/v1/info") => handle_info(state),
        ("GET", "/api/v1/catalog") => handle_catalog(state),
        ("GET", "/api/v1/identities") => handle_identities_list(state),
        ("POST", "/api/v1/identities") => handle_identity_register(&req.body, state),
        ("GET", "/api/v1/venues") => handle_venues_list(state),
        ("POST", "/api/v1/venues") => handle_venue_publish(&req.body, state),
        ("GET", "/api/v1/packages") => handle_packages_list(&req.query, state),
        ("POST", "/api/v1/packages") => handle_package_publish(&req.body, state),
        ("GET", "/api/v1/prompts") => handle_prompts_list(&req.query, state),
        ("POST", "/api/v1/prompts") => handle_prompt_publish(&req.body, state),
        _ => {
            if let Some(rest) = req.path.strip_prefix("/api/v1/packages/") {
                if let Some(raw_id) = rest.strip_suffix("/history") {
                    if req.method == "GET" {
                        return match decode_percent(raw_id) {
                            Ok(id) => handle_package_history(&id, &req.query, state),
                            Err((s, m)) => HttpResponse::error(s, &m),
                        };
                    }
                } else if !rest.contains('/') && req.method == "GET" {
                    return match decode_percent(rest) {
                        Ok(id) => handle_package_get(&id, state),
                        Err((s, m)) => HttpResponse::error(s, &m),
                    };
                }
            }
            if let Some(rest) = req.path.strip_prefix("/api/v1/prompts/") {
                if !rest.contains('/') && req.method == "GET" {
                    return match decode_percent(rest) {
                        Ok(id) => handle_prompt_get(&id, state),
                        Err((s, m)) => HttpResponse::error(s, &m),
                    };
                }
            }
            if let Some(rest) = req.path.strip_prefix("/api/v1/venues/") {
                if let Some(raw_id) = rest.strip_suffix("/history") {
                    if req.method == "GET" {
                        return match decode_percent(raw_id) {
                            Ok(id) => handle_venue_history(&id, state),
                            Err((s, m)) => HttpResponse::error(s, &m),
                        };
                    }
                } else if !rest.contains('/') && req.method == "GET" {
                    return match decode_percent(rest) {
                        Ok(id) => handle_venue_get(&id, state),
                        Err((s, m)) => HttpResponse::error(s, &m),
                    };
                }
            }
            if let Some(raw_digest) = req.path.strip_prefix("/api/v1/vault/") {
                let digest = match decode_percent(raw_digest) {
                    Ok(d) => d,
                    Err((s, m)) => return HttpResponse::error(s, &m),
                };
                return match req.method.as_str() {
                    "GET" => handle_vault_get(&digest, state),
                    "PUT" => handle_vault_put(&digest, req, state),
                    _ => HttpResponse::error(405, "Method not allowed for vault object."),
                };
            }
            let _ = &req.query;
            HttpResponse::error(404, "Not found.")
        }
    }
}

fn capabilities_json() -> &'static str {
    "[\"catalog\",\"curated-venues\",\"packages\",\"prompts\",\"vault-cas\",\"identities-keylog2\",\"offline-verify\"]"
}

fn handle_health(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let uptime = st.started_at.elapsed().as_secs();
    HttpResponse::json(
        200,
        format!(
            "{{\"ok\":true,\"protocol\":\"{NODE_PROTOCOL}\",\"engine\":\"rust\",\"origin\":\"{}\",\"nodeKey\":\"{}\",\"uptimeSeconds\":{uptime},\"capabilities\":{}}}",
            escape_json(&st.origin),
            escape_json(&st.node_key),
            capabilities_json(),
        ),
    )
}

fn handle_info(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let uptime = st.started_at.elapsed().as_secs();
    HttpResponse::json(
        200,
        format!(
            "{{\"protocol\":\"{NODE_PROTOCOL}\",\"engine\":\"{NODE_ENGINE}\",\"version\":\"{}\",\"origin\":\"{}\",\"nodeKey\":\"{}\",\"uptimeSeconds\":{uptime},\"capabilities\":{},\"limits\":{{\"maxBodyBytes\":{},\"maxVaultBytes\":{},\"maxConnections\":{}}}}}",
            env!("CARGO_PKG_VERSION"),
            escape_json(&st.origin),
            escape_json(&st.node_key),
            capabilities_json(),
            st.config.max_body_bytes,
            st.config.max_vault_bytes,
            st.config.max_connections,
        ),
    )
}

fn handle_catalog(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let mut repos_json = String::from("[");
    for (i, repo) in st.repos.values().enumerate() {
        if i > 0 {
            repos_json.push(',');
        }
        let latest = match &repo.latest_manifest {
            Some(m) => format!("\"{}\"", escape_json(m)),
            None => "null".into(),
        };
        repos_json.push_str(&format!(
            "{{\"name\":\"{}\",\"title\":\"{}\",\"latestManifest\":{},\"releaseCount\":{}}}",
            escape_json(&repo.name),
            escape_json(&repo.title),
            latest,
            repo.release_count,
        ));
    }
    repos_json.push(']');
    HttpResponse::json(
        200,
        format!(
            "{{\"protocol\":\"{NODE_PROTOCOL}\",\"engine\":\"rust\",\"origin\":\"{}\",\"repos\":{repos_json},\"counts\":{{\"repos\":{},\"identities\":{},\"venues\":{},\"packages\":{},\"prompts\":{},\"vaultObjects\":{}}}}}",
            escape_json(&st.origin),
            st.repos.len(),
            st.identities.len(),
            st.venues.len(),
            st.packages.len(),
            st.prompts.len(),
            st.vault_count,
        ),
    )
}

fn handle_identities_list(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let mut arr = String::from("[");
    for (i, id) in st.identities.values().enumerate() {
        if i > 0 {
            arr.push(',');
        }
        arr.push_str(&format!(
            "{{\"person\":\"{}\",\"head\":\"{}\",\"entries\":{}}}",
            escape_json(&id.person),
            escape_json(&id.head),
            id.entries.len()
        ));
    }
    arr.push(']');
    HttpResponse::json(200, format!("{{\"identities\":{arr}}}"))
}

fn parse_keylog_entries_from_json(val: &JsonValue) -> Result<Vec<SignedKeylogEntry>, String> {
    let raw_log = val
        .get("log")
        .or(Some(val))
        .and_then(JsonValue::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| "Expected non-empty key log array.".to_owned())?;
    let mut entries = Vec::with_capacity(raw_log.len());
    for item in raw_log {
        let b64 = item
            .get("bytes")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Key log entry missing bytes.".to_owned())?;
        let sigs = item
            .get("signatures")
            .and_then(JsonValue::as_array)
            .ok_or_else(|| "Key log entry missing signatures.".to_owned())?;
        let bytes = decode_base64(b64).map_err(|_| "Invalid base64 in key log entry.".to_owned())?;
        let mut signatures = Vec::with_capacity(sigs.len());
        for s in sigs {
            let ss = s
                .as_str()
                .ok_or_else(|| "Signature must be a string.".to_owned())?;
            signatures.push(ss.to_owned());
        }
        entries.push(SignedKeylogEntry { bytes, signatures });
    }
    Ok(entries)
}

fn serialize_keylog_entries_json(entries: &[SignedKeylogEntry]) -> String {
    let mut out = String::from("[");
    for (i, e) in entries.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"bytes\":\"");
        out.push_str(&encode_base64(&e.bytes));
        out.push_str("\",\"signatures\":[");
        for (j, sig) in e.signatures.iter().enumerate() {
            if j > 0 {
                out.push(',');
            }
            out.push('"');
            out.push_str(&escape_json(sig));
            out.push('"');
        }
        out.push_str("]}");
    }
    out.push(']');
    out
}

fn handle_identity_register(body: &[u8], state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(text) = std::str::from_utf8(body) else {
        return HttpResponse::error(400, "Identity payload must be UTF-8 JSON.");
    };
    let val = match parse_json(text) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(400, &format!("Invalid JSON: {e}")),
    };
    let entries = match parse_keylog_entries_from_json(&val) {
        Ok(e) => e,
        Err(m) => return HttpResponse::error(400, &m),
    };

    // Verify full keylog cryptographically OUTSIDE the write lock.
    let verified = match verify_log(&entries) {
        Ok(v) => v,
        Err(reason) => return HttpResponse::error(403, &format!("Invalid key log: {reason}")),
    };

    let (require_hw, data_dir) = match state.read() {
        Ok(st) => (st.config.require_hardware, st.config.data_dir.clone()),
        Err(_) => return HttpResponse::error(500, "Internal server error."),
    };
    if require_hw {
        let head_devices = verified
            .entries
            .last()
            .map(|e| e.entry.devices.as_slice())
            .unwrap_or(&[]);
        if !has_hardware(head_devices) {
            return HttpResponse::error(
                400,
                "Identity head must contain at least one hardware-backed key on this node.",
            );
        }
    }

    let person = verified.person.clone();
    let head = verified.head.clone();
    let count = verified.entries.len();

    let status = {
        let Ok(mut st) = state.write() else {
            return HttpResponse::error(500, "Internal server error.");
        };
        if let Some(existing) = st.identities.get(&person) {
            match compare_logs(&verified, existing) {
                LogRelation::Same => return HttpResponse::json(
                    200,
                    format!(
                        "{{\"person\":\"{}\",\"head\":\"{}\",\"entries\":{count}}}",
                        escape_json(&person),
                        escape_json(&head)
                    ),
                ),
                LogRelation::Behind => {
                    return HttpResponse::error(409, "Key log rollback refused.");
                }
                LogRelation::Conflict | LogRelation::OtherPerson => {
                    return HttpResponse::error(409, "Key log conflict refused.");
                }
                LogRelation::Ahead => {
                    st.identities.insert(person.clone(), verified);
                    200u16
                }
            }
        } else {
            st.identities.insert(person.clone(), verified);
            201u16
        }
    };

    // Persist verified keylog atomically outside the write lock.
    if let Some(hex) = person.strip_prefix("keylog1:") {
        if let Ok(path) = safe_data_join(&data_dir, &["identities", &format!("{hex}.json")]) {
            let payload = serialize_keylog_entries_json(&entries);
            let _ = write_atomic_0600(&path, payload.as_bytes());
        }
    }

    HttpResponse::json(
        status,
        format!(
            "{{\"person\":\"{}\",\"head\":\"{}\",\"entries\":{count}}}",
            escape_json(&person),
            escape_json(&head)
        ),
    )
}

fn handle_venues_list(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let now_ms = now_unix_ms();
    let mut arr = String::from("[");
    let mut first = true;
    for stored in st.venues.values() {
        if venue_record_status(&stored.tip.record.body, now_ms) != VenueStatus::Active {
            continue;
        }
        if !first {
            arr.push(',');
        }
        first = false;
        arr.push_str(&format!(
            "{{\"id\":\"{}\",\"venue\":\"{}\",\"historyCount\":{}}}",
            escape_json(&stored.tip.id),
            escape_json(&stored.tip.record.venue),
            stored.history.len(),
        ));
    }
    arr.push(']');
    HttpResponse::json(200, format!("{{\"venues\":{arr},\"nextCursor\":null}}"))
}

fn handle_venue_get(venue_id: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if !is_venue_id(venue_id) {
        return HttpResponse::error(400, "Invalid venue ID (expected venue1:<64 hex>).");
    }
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let Some(stored) = st.venues.get(venue_id) else {
        return HttpResponse::error(404, "Curated venue not found.");
    };
    let status = venue_record_status(&stored.tip.record.body, now_unix_ms());
    if status == VenueStatus::Scheduled {
        return HttpResponse::error(404, "Curated venue not found.");
    }
    let status_str = match status {
        VenueStatus::Active => "active",
        VenueStatus::Expired => "expired",
        VenueStatus::Scheduled => "scheduled",
    };
    HttpResponse::json(
        200,
        format!(
            "{{\"id\":\"{}\",\"venue\":\"{}\",\"status\":\"{status_str}\",\"title\":\"{}\",\"curator\":\"{}\",\"sequence\":{},\"historyCount\":{},\"statement\":{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"{}\",\"keylog\":\"{}\",\"signature\":\"{}\"}}}}}}",
            escape_json(&stored.tip.id),
            escape_json(&stored.tip.record.venue),
            escape_json(&stored.tip.record.body.title),
            escape_json(&stored.tip.record.body.curator),
            stored.tip.record.body.sequence,
            stored.history.len(),
            escape_json(&stored.tip.statement.record_bytes_base64),
            escape_json(&stored.tip.statement.signer.key),
            escape_json(&stored.tip.statement.signer.keylog),
            escape_json(&stored.tip.statement.signer.signature),
        ),
    )
}

fn serialize_venue_history_json(history: &[VerifiedVenueStatement]) -> String {
    let mut arr = String::from("[");
    for (i, issue) in history.iter().enumerate() {
        if i > 0 {
            arr.push(',');
        }
        arr.push_str(&format!(
            "{{\"id\":\"{}\",\"statement\":{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"{}\",\"keylog\":\"{}\",\"signature\":\"{}\"}}}}}}",
            escape_json(&issue.id),
            escape_json(&issue.statement.record_bytes_base64),
            escape_json(&issue.statement.signer.key),
            escape_json(&issue.statement.signer.keylog),
            escape_json(&issue.statement.signer.signature),
        ));
    }
    arr.push(']');
    arr
}

fn handle_venue_publish(body: &[u8], state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(text) = std::str::from_utf8(body) else {
        return HttpResponse::error(400, "Venue statement must be UTF-8 JSON.");
    };
    let val = match parse_json(text) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(400, &format!("Invalid JSON: {e}")),
    };
    let Some(record_bytes_base64) = val.get("recordBytesBase64").and_then(JsonValue::as_str) else {
        return HttpResponse::error(
            400,
            "Expected venue statement object with recordBytesBase64 and signer.",
        );
    };
    let Some(signer_val) = val.get("signer") else {
        return HttpResponse::error(400, "Malformed venue statement payload.");
    };
    let (Some(key), Some(keylog), Some(signature)) = (
        signer_val.get("key").and_then(JsonValue::as_str),
        signer_val.get("keylog").and_then(JsonValue::as_str),
        signer_val.get("signature").and_then(JsonValue::as_str),
    ) else {
        return HttpResponse::error(400, "Malformed signer in venue statement.");
    };

    let stmt = SignedVenueStatement {
        record_bytes_base64: record_bytes_base64.to_owned(),
        signer: VenueSigner {
            key: key.to_owned(),
            keylog: keylog.to_owned(),
            signature: signature.to_owned(),
        },
    };

    // P1-2: Verify SSHSIG ONCE outside the write lock!
    let pre = match verify_venue_signature_only(&stmt) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(e.http_status(), e.message()),
    };
    let now_ms = now_unix_ms();
    let decoded_preview = match decode_venue_record(&pre.record_bytes, now_ms) {
        Ok(r) => r,
        Err(e) => return HttpResponse::error(e.http_status(), e.message()),
    };

    let (venue_id, stmt_id, history_snapshot, data_dir) = {
        let Ok(mut st) = state.write() else {
            return HttpResponse::error(500, "Internal server error.");
        };
        let require_hw = st.config.require_hardware;
        let prev = st.venues.get(&decoded_preview.venue).map(|existing| PreviousVenue {
            id: existing.tip.id.clone(),
            sequence: existing.tip.record.body.sequence,
            curator: existing.tip.record.body.curator.clone(),
        });
        let verified = match validate_verified_venue_bytes(
            &stmt,
            &pre,
            prev.as_ref(),
            now_ms,
            require_hw,
            |curator| st.identities.get(curator).cloned(),
        ) {
            Ok(v) => v,
            Err(e) => return HttpResponse::error(e.http_status(), e.message()),
        };

        let venue_id = verified.record.venue.clone();
        let stmt_id = verified.id.clone();
        let entry = st.venues.entry(venue_id.clone()).or_insert_with(|| StoredVenue {
            tip: verified.clone(),
            history: Vec::new(),
        });
        entry.tip = verified.clone();
        entry.history.push(verified);
        (
            venue_id,
            stmt_id,
            entry.history.clone(),
            st.config.data_dir.clone(),
        )
    };

    // Persist venue history atomically outside the write lock.
    if let Some(hex) = venue_id.strip_prefix("venue1:") {
        if let Ok(path) = safe_data_join(&data_dir, &["venues", &format!("{hex}.json")]) {
            let payload = serialize_venue_history_json(&history_snapshot);
            let _ = write_atomic_0600(&path, payload.as_bytes());
        }
    }

    HttpResponse::json(
        201,
        format!(
            "{{\"id\":\"{}\",\"venue\":\"{}\",\"historyCount\":{}}}",
            escape_json(&stmt_id),
            escape_json(&venue_id),
            history_snapshot.len(),
        ),
    )
}

fn handle_venue_history(venue_id: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if !is_venue_id(venue_id) {
        return HttpResponse::error(400, "Invalid venue ID (expected venue1:<64 hex>).");
    }
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let Some(stored) = st.venues.get(venue_id) else {
        return HttpResponse::error(404, "Venue history is not available.");
    };
    if venue_record_status(&stored.tip.record.body, now_unix_ms()) == VenueStatus::Scheduled {
        return HttpResponse::error(404, "Venue history is not available.");
    }
    let arr = serialize_venue_history_json(&stored.history);
    HttpResponse::json(
        200,
        format!(
            "{{\"venue\":\"{}\",\"tip\":\"{}\",\"historyCount\":{},\"history\":{arr},\"nextCursor\":null}}",
            escape_json(venue_id),
            escape_json(&stored.tip.id),
            stored.history.len(),
        ),
    )
}

fn parse_query_params(query: &str) -> Result<BTreeMap<String, String>, (u16, String)> {
    let mut out = BTreeMap::new();
    if query.is_empty() {
        return Ok(out);
    }
    for (idx, part) in query.split('&').enumerate() {
        if idx >= 32 {
            return Err((400, "Too many query parameters.".into()));
        }
        if part.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = match part.split_once('=') {
            Some((k, v)) => (k, v),
            None => (part, ""),
        };
        let k = decode_percent(&raw_k.replace('+', " "))?;
        let v = decode_percent(&raw_v.replace('+', " "))?;
        out.insert(k, v);
    }
    Ok(out)
}

fn serialize_string_array_json(items: &[String]) -> String {
    let mut out = String::from("[");
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('"');
        out.push_str(&escape_json(s));
        out.push('"');
    }
    out.push(']');
    out
}

fn parse_list_limit(params: &BTreeMap<String, String>) -> Result<usize, (u16, String)> {
    match params.get("limit").filter(|s| !s.is_empty()) {
        Some(raw) => {
            let n = raw
                .parse::<usize>()
                .map_err(|_| (400, "Invalid limit query parameter.".to_owned()))?;
            if !(1..=MAX_LIST_LIMIT).contains(&n) {
                return Err((
                    400,
                    format!("limit must be between 1 and {MAX_LIST_LIMIT}."),
                ));
            }
            Ok(n)
        }
        None => Ok(DEFAULT_LIST_LIMIT),
    }
}

fn parse_list_cursor(params: &BTreeMap<String, String>) -> Result<usize, (u16, String)> {
    match params.get("cursor").filter(|s| !s.is_empty()) {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| (400, "Invalid cursor query parameter (expected non-negative integer).".to_owned())),
        None => Ok(0),
    }
}

fn serialize_package_manifest_json(m: &xpscapes_protocol::pkg::PackageManifest) -> String {
    let mut fields = vec![
        format!("\"format\":\"{}\"", escape_json(&m.format)),
        format!("\"name\":\"{}\"", escape_json(&m.name)),
        format!("\"kind\":\"{}\"", escape_json(m.kind.as_str())),
        format!("\"version\":\"{}\"", escape_json(&m.version)),
        format!("\"title\":\"{}\"", escape_json(&m.title)),
        format!("\"description\":\"{}\"", escape_json(&m.description)),
        format!("\"runtime\":\"{}\"", escape_json(m.runtime.as_str())),
        format!("\"license\":\"{}\"", escape_json(&m.license)),
    ];

    let mut attr_fields = vec![format!(
        "\"author\":\"{}\"",
        escape_json(&m.attribution.author)
    )];
    if let Some(p) = &m.attribution.person {
        attr_fields.push(format!("\"person\":\"{}\"", escape_json(p)));
    }
    if let Some(sources) = &m.attribution.sources {
        let srcs: Vec<String> = sources
            .iter()
            .map(|s| {
                let mut sf = vec![format!("\"label\":\"{}\"", escape_json(&s.label))];
                if let Some(a) = &s.author {
                    sf.push(format!("\"author\":\"{}\"", escape_json(a)));
                }
                if let Some(u) = &s.url {
                    sf.push(format!("\"url\":\"{}\"", escape_json(u)));
                }
                sf.push(format!("\"license\":\"{}\"", escape_json(&s.license)));
                format!("{{{}}}", sf.join(","))
            })
            .collect();
        attr_fields.push(format!("\"sources\":[{}]", srcs.join(",")));
    }
    fields.push(format!("\"attribution\":{{{}}}", attr_fields.join(",")));

    if let Some(tags) = &m.tags {
        fields.push(format!("\"tags\":{}", serialize_string_array_json(tags)));
    }
    if let Some(caps) = &m.capabilities {
        fields.push(format!(
            "\"capabilities\":{}",
            serialize_string_array_json(caps)
        ));
    }
    if let Some(refs) = &m.references {
        let rjson: Vec<String> = refs
            .iter()
            .map(|r| {
                let mut rf = vec![
                    format!("\"kind\":\"{}\"", escape_json(r.kind.as_str())),
                    format!("\"title\":\"{}\"", escape_json(&r.title)),
                ];
                if let Some(u) = &r.url {
                    rf.push(format!("\"url\":\"{}\"", escape_json(u)));
                }
                if let Some(rid) = &r.ref_id {
                    rf.push(format!("\"ref\":\"{}\"", escape_json(rid)));
                }
                if let Some(p) = &r.publisher {
                    rf.push(format!("\"publisher\":\"{}\"", escape_json(p)));
                }
                if let Some(n) = &r.notes {
                    rf.push(format!("\"notes\":\"{}\"", escape_json(n)));
                }
                format!("{{{}}}", rf.join(","))
            })
            .collect();
        fields.push(format!("\"references\":[{}]", rjson.join(",")));
    }
    if let Some(deps) = &m.dependencies {
        let djson: Vec<String> = deps
            .iter()
            .map(|(k, v)| format!("\"{}\":\"{}\"", escape_json(k), escape_json(v)))
            .collect();
        fields.push(format!("\"dependencies\":{{{}}}", djson.join(",")));
    }
    if let Some(eps) = &m.entrypoints {
        let ejson: Vec<String> = eps
            .iter()
            .map(|(k, v)| format!("\"{}\":\"{}\"", escape_json(k), escape_json(v)))
            .collect();
        fields.push(format!("\"entrypoints\":{{{}}}", ejson.join(",")));
    }
    if let Some(req) = &m.requires {
        let mut qf = Vec::new();
        if let Some(sc) = &req.scape_core {
            qf.push(format!("\"scapeCore\":\"{}\"", escape_json(sc)));
        }
        fields.push(format!("\"requires\":{{{}}}", qf.join(",")));
    }
    format!("{{{}}}", fields.join(","))
}

fn serialize_package_record_json(rec: &xpscapes_protocol::pkg::PackageRecord) -> String {
    let b = &rec.body;
    let prev_json = b
        .previous
        .as_deref()
        .map(|p| format!("\"{}\"", escape_json(p)))
        .unwrap_or_else(|| "null".into());
    let mut fields = vec![
        format!("\"v\":{}", b.v),
        format!("\"kind\":\"{}\"", escape_json(&b.kind)),
        format!("\"package\":\"{}\"", escape_json(&rec.package)),
        format!("\"sequence\":{}", b.sequence),
        format!("\"previous\":{prev_json}"),
        format!("\"author\":\"{}\"", escape_json(&b.author)),
        format!("\"manifest\":{}", serialize_package_manifest_json(&b.manifest)),
        format!("\"tree\":\"{}\"", escape_json(&b.tree)),
    ];
    if let Some(ad) = &b.archive_digest {
        fields.push(format!("\"archiveDigest\":\"{}\"", escape_json(ad)));
    }
    fields.push(format!("\"issued\":\"{}\"", escape_json(&b.issued)));
    if let Some(exp) = &b.expires {
        fields.push(format!("\"expires\":\"{}\"", escape_json(exp)));
    }
    format!("{{{}}}", fields.join(","))
}

/// Canonical package view matching TS `apps/node`: `{ id, package, record, statement, savedAt, historyCount }`.
fn serialize_package_view_json(stored: &StoredPackage) -> String {
    let tip = &stored.tip;
    format!(
        "{{\"id\":\"{}\",\"package\":\"{}\",\"record\":{},\"statement\":{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"{}\",\"keylog\":\"{}\",\"signature\":\"{}\"}}}},\"savedAt\":\"{}\",\"historyCount\":{}}}",
        escape_json(&tip.id),
        escape_json(&tip.record.package),
        serialize_package_record_json(&tip.record),
        escape_json(&tip.statement.record_bytes_base64),
        escape_json(&tip.statement.signer.key),
        escape_json(&tip.statement.signer.keylog),
        escape_json(&tip.statement.signer.signature),
        escape_json(&stored.saved_at),
        stored.history.len(),
    )
}

fn serialize_package_history_json(history: &[VerifiedPackageStatement]) -> String {
    let mut arr = String::from("[");
    for (i, item) in history.iter().enumerate() {
        if i > 0 {
            arr.push(',');
        }
        arr.push_str(&format!(
            "{{\"id\":\"{}\",\"statement\":{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"{}\",\"keylog\":\"{}\",\"signature\":\"{}\"}}}}}}",
            escape_json(&item.id),
            escape_json(&item.statement.record_bytes_base64),
            escape_json(&item.statement.signer.key),
            escape_json(&item.statement.signer.keylog),
            escape_json(&item.statement.signer.signature),
        ));
    }
    arr.push(']');
    arr
}

fn handle_packages_list(query: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let params = match parse_query_params(query) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let limit = match parse_list_limit(&params) {
        Ok(n) => n,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let cursor = match parse_list_cursor(&params) {
        Ok(c) => c,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let kind_filter = match params.get("kind").filter(|s| !s.is_empty()) {
        Some(raw) => match PackageKind::parse(raw) {
            Some(k) => Some(k),
            None => {
                return HttpResponse::error(400, &format!("Invalid package kind filter: {raw}"));
            }
        },
        None => None,
    };
    let author_filter = match params.get("author").filter(|s| !s.is_empty()) {
        Some(a) => {
            if !is_valid_keylog_id(a) {
                return HttpResponse::error(
                    400,
                    "Invalid author filter (expected keylog1:<64 hex>).",
                );
            }
            Some(a.as_str())
        }
        None => None,
    };
    let tag_filter = params
        .get("tag")
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let q_filter = params
        .get("q")
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };

    let matched: Vec<&StoredPackage> = st
        .packages
        .values()
        .filter(|stored| {
            let b = &stored.tip.record.body;
            let m = &b.manifest;
            if let Some(k) = kind_filter {
                if m.kind != k {
                    return false;
                }
            }
            if let Some(a) = author_filter {
                if b.author != a {
                    return false;
                }
            }
            if let Some(ref tag) = tag_filter {
                let has_tag = m.tags.as_deref().unwrap_or(&[]).iter().any(|t| t == tag);
                if !has_tag {
                    return false;
                }
            }
            if let Some(ref q) = q_filter {
                let in_meta = m.name.to_ascii_lowercase().contains(q)
                    || m.title.to_ascii_lowercase().contains(q)
                    || m.description.to_ascii_lowercase().contains(q)
                    || m.attribution.author.to_ascii_lowercase().contains(q)
                    || m.tags
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .any(|t| t.to_ascii_lowercase().contains(q));
                if !in_meta {
                    return false;
                }
            }
            true
        })
        .collect();

    let total = matched.len();
    let start = cursor.min(total);
    let end = start.saturating_add(limit).min(total);
    let next_cursor_json = if end < total {
        format!("\"{end}\"")
    } else {
        "null".into()
    };

    let mut arr = String::from("[");
    for (i, stored) in matched[start..end].iter().enumerate() {
        if i > 0 {
            arr.push(',');
        }
        arr.push_str(&serialize_package_view_json(stored));
    }
    arr.push(']');
    HttpResponse::json(
        200,
        format!("{{\"packages\":{arr},\"total\":{total},\"nextCursor\":{next_cursor_json}}}"),
    )
}

fn handle_package_get(pkg_id: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if !is_package_id(pkg_id) {
        return HttpResponse::error(400, "Invalid package ID (expected pkg1:<64 hex>).");
    }
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let Some(stored) = st.packages.get(pkg_id) else {
        return HttpResponse::error(404, "Package not found.");
    };
    HttpResponse::json(200, serialize_package_view_json(stored))
}

fn handle_package_history(
    pkg_id: &str,
    query: &str,
    state: &Arc<RwLock<NodeState>>,
) -> HttpResponse {
    if !is_package_id(pkg_id) {
        return HttpResponse::error(400, "Invalid package ID (expected pkg1:<64 hex>).");
    }
    let params = match parse_query_params(query) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let limit = match parse_list_limit(&params) {
        Ok(n) => n,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let cursor = match parse_list_cursor(&params) {
        Ok(c) => c,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let Some(stored) = st.packages.get(pkg_id) else {
        return HttpResponse::error(404, "Package history is not available.");
    };
    let total = stored.history.len();
    let start = cursor.min(total);
    let end = start.saturating_add(limit).min(total);
    let next_cursor_json = if end < total {
        format!("\"{end}\"")
    } else {
        "null".into()
    };
    let arr = serialize_package_history_json(&stored.history[start..end]);
    HttpResponse::json(
        200,
        format!(
            "{{\"package\":\"{}\",\"tip\":\"{}\",\"historyCount\":{total},\"history\":{arr},\"nextCursor\":{next_cursor_json}}}",
            escape_json(pkg_id),
            escape_json(&stored.tip.id),
        ),
    )
}

fn handle_package_publish(body: &[u8], state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if body.len() > MAX_PKG_STATEMENT_JSON_BYTES {
        return HttpResponse::error(413, "Package statement payload exceeds limit.");
    }
    let Ok(text) = std::str::from_utf8(body) else {
        return HttpResponse::error(400, "Package statement must be UTF-8 JSON.");
    };
    let val = match parse_json(text) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(400, &format!("Invalid JSON: {e}")),
    };
    let Some(record_bytes_base64) = val.get("recordBytesBase64").and_then(JsonValue::as_str) else {
        return HttpResponse::error(
            400,
            "Expected package statement object with recordBytesBase64 and signer.",
        );
    };
    let Some(signer_val) = val.get("signer") else {
        return HttpResponse::error(400, "Malformed package statement payload.");
    };
    let (Some(key), Some(keylog), Some(signature)) = (
        signer_val.get("key").and_then(JsonValue::as_str),
        signer_val.get("keylog").and_then(JsonValue::as_str),
        signer_val.get("signature").and_then(JsonValue::as_str),
    ) else {
        return HttpResponse::error(400, "Malformed signer in package statement.");
    };

    let stmt = SignedPackageStatement {
        record_bytes_base64: record_bytes_base64.to_owned(),
        signer: PackageSigner {
            key: key.to_owned(),
            keylog: keylog.to_owned(),
            signature: signature.to_owned(),
        },
    };

    // STRICT VERIFY-BEFORE-PARSE outside the write lock!
    let pre = match verify_pkg_signature_only(&stmt) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(e.http_status(), e.message()),
    };
    let decoded_preview = match read_package_record(&pre.record_bytes) {
        Ok(r) => r,
        Err(e) => return HttpResponse::error(e.http_status(), e.message()),
    };
    let now_ms = now_unix_ms();
    let saved_at = format_utc_iso(now_ms);

    let stored_view = {
        let Ok(mut st) = state.write() else {
            return HttpResponse::error(500, "Internal server error.");
        };
        if !st.packages.contains_key(&decoded_preview.package)
            && st.packages.len() >= MAX_STORED_PACKAGES
        {
            return HttpResponse::error(503, "Node package capacity reached.");
        }
        let require_hw = st.config.require_hardware;
        let prev = st.packages.get(&decoded_preview.package).map(|existing| PreviousPackage {
            id: existing.tip.id.clone(),
            package: existing.tip.record.package.clone(),
            name: existing.tip.record.body.manifest.name.clone(),
            sequence: existing.tip.record.body.sequence,
            author: existing.tip.record.body.author.clone(),
        });
        let verified = match validate_verified_pkg_bytes(
            &stmt,
            &pre,
            prev.as_ref(),
            now_ms,
            require_hw,
            |author| st.identities.get(author).cloned(),
        ) {
            Ok(v) => v,
            Err(e) => return HttpResponse::error(e.http_status(), e.message()),
        };

        let pkg_id = verified.record.package.clone();
        let mut next_history = st
            .packages
            .get(&pkg_id)
            .map(|e| e.history.clone())
            .unwrap_or_default();
        next_history.push(verified.clone());

        // Persist atomically (`0600`) BEFORE committing in-memory mutation (linearizable, zero lost errors!).
        let Some(hex) = pkg_id.strip_prefix("pkg1:") else {
            return HttpResponse::error(500, "Internal server error.");
        };
        let path = match safe_data_join(&st.config.data_dir, &["packages", &format!("{hex}.json")])
        {
            Ok(p) => p,
            Err(_) => return HttpResponse::error(500, "Failed to resolve package storage path."),
        };
        let payload = serialize_package_history_json(&next_history);
        if let Err(e) = write_atomic_0600(&path, payload.as_bytes()) {
            return HttpResponse::error(500, &format!("Failed to persist package: {e}"));
        }

        let stored = StoredPackage {
            tip: verified,
            history: next_history,
            saved_at,
        };
        let json = serialize_package_view_json(&stored);
        st.packages.insert(pkg_id, stored);
        json
    };

    HttpResponse::json(201, stored_view)
}

fn serialize_prompt_record_json(r: &xpscapes_protocol::prompt::PromptRecord) -> String {
    let mut fields = vec![
        format!("\"v\":{}", r.v),
        format!("\"kind\":\"{}\"", escape_json(&r.kind)),
        format!("\"author\":\"{}\"", escape_json(&r.author)),
    ];
    if let Some(t) = &r.title {
        fields.push(format!("\"title\":\"{}\"", escape_json(t)));
    }
    fields.push(format!("\"text\":\"{}\"", escape_json(&r.text)));
    if let Some(tags) = &r.tags {
        fields.push(format!("\"tags\":{}", serialize_string_array_json(tags)));
    }
    if let Some(skills) = &r.skills {
        fields.push(format!("\"skills\":{}", serialize_string_array_json(skills)));
    }
    if let Some(pkgs) = &r.packages {
        fields.push(format!(
            "\"packages\":{}",
            serialize_string_array_json(pkgs)
        ));
    }
    if let Some(att) = &r.attachment {
        let mut af = vec![
            format!("\"release\":\"{}\"", escape_json(&att.release)),
            format!("\"manifest\":\"{}\"", escape_json(&att.manifest)),
            format!("\"project\":\"{}\"", escape_json(&att.project)),
            format!("\"branch\":\"{}\"", escape_json(&att.branch)),
        ];
        if let Some(t) = &att.title {
            af.push(format!("\"title\":\"{}\"", escape_json(t)));
        }
        if let Some(s) = &att.slug {
            af.push(format!("\"slug\":\"{}\"", escape_json(s)));
        }
        fields.push(format!("\"attachment\":{{{}}}", af.join(",")));
    }
    fields.push(format!(
        "\"visibility\":\"{}\"",
        escape_json(r.visibility.as_str())
    ));
    fields.push(format!("\"issued\":\"{}\"", escape_json(&r.issued)));
    format!("{{{}}}", fields.join(","))
}

/// Canonical prompt view matching TS `apps/node`: `{ id, prompt, record, statement, savedAt }`.
fn serialize_prompt_view_json(stored: &StoredPrompt) -> String {
    let v = &stored.verified;
    format!(
        "{{\"id\":\"{}\",\"prompt\":\"{}\",\"record\":{},\"statement\":{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"{}\",\"keylog\":\"{}\",\"signature\":\"{}\"}}}},\"savedAt\":\"{}\"}}",
        escape_json(&v.id),
        escape_json(&v.prompt_id),
        serialize_prompt_record_json(&v.record),
        escape_json(&v.statement.record_bytes_base64),
        escape_json(&v.statement.signer.key),
        escape_json(&v.statement.signer.keylog),
        escape_json(&v.statement.signer.signature),
        escape_json(&stored.saved_at),
    )
}

fn handle_prompt_get(prompt_id: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if !is_prompt_id(prompt_id) {
        return HttpResponse::error(400, "Invalid prompt ID (expected prompt1:<64 hex>).");
    }
    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };
    let Some(stored) = st.prompts.get(prompt_id) else {
        return HttpResponse::error(404, "Prompt not found.");
    };
    if stored.verified.record.visibility != PromptVisibility::Venue {
        return HttpResponse::error(404, "Prompt not found.");
    }
    HttpResponse::json(200, serialize_prompt_view_json(stored))
}

fn handle_prompts_list(query: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let params = match parse_query_params(query) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let limit = match parse_list_limit(&params) {
        Ok(n) => n,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let cursor = match parse_list_cursor(&params) {
        Ok(c) => c,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let tag_filter = params
        .get("tag")
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let q_filter = params
        .get("q")
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let author_filter = match params.get("author").filter(|s| !s.is_empty()) {
        Some(a) => {
            if !is_valid_keylog_id(a) {
                return HttpResponse::error(
                    400,
                    "Invalid author filter (expected keylog1:<64 hex>).",
                );
            }
            Some(a.as_str())
        }
        None => None,
    };

    let Ok(st) = state.read() else {
        return HttpResponse::error(500, "Internal server error.");
    };

    let matched: Vec<&StoredPrompt> = st
        .prompts
        .values()
        .filter(|stored| {
            let r = &stored.verified.record;
            // Strict public privacy gate: ONLY `venue` prompts may ever appear on public endpoints.
            if r.visibility != PromptVisibility::Venue {
                return false;
            }
            if let Some(a) = author_filter {
                if r.author != a {
                    return false;
                }
            }
            if let Some(ref tag) = tag_filter {
                let has_tag = r.tags.as_deref().unwrap_or(&[]).iter().any(|t| t == tag);
                if !has_tag {
                    return false;
                }
            }
            if let Some(ref q) = q_filter {
                let in_meta = r
                    .title
                    .as_deref()
                    .is_some_and(|t| t.to_ascii_lowercase().contains(q))
                    || r.text.to_ascii_lowercase().contains(q)
                    || r.tags
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .any(|t| t.to_ascii_lowercase().contains(q))
                    || r.skills
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .any(|s| s.to_ascii_lowercase().contains(q))
                    || r.packages
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .any(|p| p.to_ascii_lowercase().contains(q))
                    || r.attachment.as_ref().is_some_and(|att| {
                        att.project.to_ascii_lowercase().contains(q)
                            || att
                                .title
                                .as_deref()
                                .is_some_and(|t| t.to_ascii_lowercase().contains(q))
                            || att
                                .slug
                                .as_deref()
                                .is_some_and(|s| s.to_ascii_lowercase().contains(q))
                    });
                if !in_meta {
                    return false;
                }
            }
            true
        })
        .collect();

    let total = matched.len();
    let start = cursor.min(total);
    let end = start.saturating_add(limit).min(total);
    let next_cursor_json = if end < total {
        format!("\"{end}\"")
    } else {
        "null".into()
    };

    let mut arr = String::from("[");
    for (i, stored) in matched[start..end].iter().enumerate() {
        if i > 0 {
            arr.push(',');
        }
        arr.push_str(&serialize_prompt_view_json(stored));
    }
    arr.push(']');
    HttpResponse::json(
        200,
        format!("{{\"prompts\":{arr},\"total\":{total},\"nextCursor\":{next_cursor_json}}}"),
    )
}

fn handle_prompt_publish(body: &[u8], state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if body.len() > MAX_PROMPT_STATEMENT_JSON_BYTES {
        return HttpResponse::error(413, "Prompt statement payload exceeds limit.");
    }
    let Ok(text) = std::str::from_utf8(body) else {
        return HttpResponse::error(400, "Prompt statement must be UTF-8 JSON.");
    };
    let val = match parse_json(text) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(400, &format!("Invalid JSON: {e}")),
    };
    let Some(record_bytes_base64) = val.get("recordBytesBase64").and_then(JsonValue::as_str) else {
        return HttpResponse::error(
            400,
            "Expected prompt statement object with recordBytesBase64 and signer.",
        );
    };
    let Some(signer_val) = val.get("signer") else {
        return HttpResponse::error(400, "Malformed prompt statement payload.");
    };
    let (Some(key), Some(keylog), Some(signature)) = (
        signer_val.get("key").and_then(JsonValue::as_str),
        signer_val.get("keylog").and_then(JsonValue::as_str),
        signer_val.get("signature").and_then(JsonValue::as_str),
    ) else {
        return HttpResponse::error(400, "Malformed signer in prompt statement.");
    };

    let stmt = SignedPromptStatement {
        record_bytes_base64: record_bytes_base64.to_owned(),
        signer: PromptSigner {
            key: key.to_owned(),
            keylog: keylog.to_owned(),
            signature: signature.to_owned(),
        },
    };

    // STRICT VERIFY-BEFORE-PARSE outside the write lock!
    let pre = match verify_prompt_signature_only(&stmt) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(e.http_status(), e.message()),
    };
    let decoded_preview = match read_prompt_body(&pre.record_bytes) {
        Ok(r) => r,
        Err(e) => return HttpResponse::error(e.http_status(), e.message()),
    };
    // Strict privacy gate: ONLY `venue` prompts are allowed on public node endpoints!
    if decoded_preview.visibility != PromptVisibility::Venue {
        return HttpResponse::error(
            400,
            "Only venue-visibility prompts may be published to a public node endpoint (private and circle prompts stay in the vault).",
        );
    }

    let now_ms = now_unix_ms();
    let saved_at = format_utc_iso(now_ms);
    let (status, view_json) = {
        let Ok(mut st) = state.write() else {
            return HttpResponse::error(500, "Internal server error.");
        };
        let require_hw = st.config.require_hardware;
        let verified = match validate_verified_prompt_bytes(
            &stmt,
            &pre,
            now_ms,
            require_hw,
            |author| st.identities.get(author).cloned(),
        ) {
            Ok(v) => v,
            Err(e) => return HttpResponse::error(e.http_status(), e.message()),
        };
        if let Some(existing) = st.prompts.get(&verified.prompt_id) {
            (200u16, serialize_prompt_view_json(existing))
        } else {
            if st.prompts.len() >= MAX_STORED_PROMPTS {
                return HttpResponse::error(503, "Node prompt capacity reached.");
            }
            let Some(hex) = verified.prompt_id.strip_prefix("prompt1:") else {
                return HttpResponse::error(500, "Internal server error.");
            };
            let path =
                match safe_data_join(&st.config.data_dir, &["prompts", &format!("{hex}.json")]) {
                    Ok(p) => p,
                    Err(_) => {
                        return HttpResponse::error(500, "Failed to resolve prompt storage path.");
                    }
                };
            let payload = format!(
                "{{\"id\":\"{}\",\"savedAt\":\"{}\",\"statement\":{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"{}\",\"keylog\":\"{}\",\"signature\":\"{}\"}}}}}}",
                escape_json(&verified.id),
                escape_json(&saved_at),
                escape_json(&verified.statement.record_bytes_base64),
                escape_json(&verified.statement.signer.key),
                escape_json(&verified.statement.signer.keylog),
                escape_json(&verified.statement.signer.signature),
            );
            if let Err(e) = write_atomic_0600(&path, payload.as_bytes()) {
                return HttpResponse::error(500, &format!("Failed to persist prompt: {e}"));
            }
            let pid = verified.prompt_id.clone();
            let stored = StoredPrompt { verified, saved_at };
            let json = serialize_prompt_view_json(&stored);
            st.prompts.insert(pid, stored);
            (201u16, json)
        }
    };

    HttpResponse::json(status, view_json)
}

/// CAS layout matching `apps/node`: `vault/<prefix>/<hex>.bin`.
fn vault_file_path(data_dir: &Path, prefix: &str, hex: &str) -> Result<PathBuf, (u16, String)> {
    safe_data_join(data_dir, &["vault", prefix, &format!("{hex}.bin")]).map_err(|e| (400, e.0))
}

fn handle_vault_get(digest: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let (prefix, hex) = match parse_vault_digest(digest) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let path = {
        let Ok(st) = state.read() else {
            return HttpResponse::error(500, "Internal server error.");
        };
        match vault_file_path(&st.config.data_dir, prefix, hex) {
            Ok(p) => p,
            Err((s, m)) => return HttpResponse::error(s, &m),
        }
    };
    match fs::read(&path) {
        Ok(bytes) => {
            if to_hex(&sha256(&bytes)) != hex {
                return HttpResponse::error(500, "Stored vault object failed integrity check.");
            }
            HttpResponse::bytes(200, bytes)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            HttpResponse::error(404, "Vault object not found.")
        }
        Err(_) => HttpResponse::error(500, "Failed to read vault object."),
    }
}

/// Verifies `X-XP-Auth` (`xpscapes-vault-put@1`) matching `apps/node/src/modules/vault/_services/vault-service.ts`.
fn verify_vault_put_auth(
    target_id: &str,
    auth_header: Option<&str>,
    expected_origin: &str,
    max_clock_skew_ms: i64,
    require_hardware: bool,
    state: &Arc<RwLock<NodeState>>,
) -> Result<(), (u16, String)> {
    let raw_header = auth_header
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                401,
                "Missing X-XP-Auth header (base64 JSON { recordBytesBase64, signer }).".to_owned(),
            )
        })?;
    if raw_header.len() > MAX_VAULT_AUTH_HEADER_BYTES {
        return Err((413, "X-XP-Auth header too large.".into()));
    }
    let decoded = decode_base64(raw_header)
        .map_err(|_| (400, "Malformed X-XP-Auth header.".to_owned()))?;
    let text = std::str::from_utf8(&decoded)
        .map_err(|_| (400, "Malformed X-XP-Auth header.".to_owned()))?;
    let parsed = parse_json(text).map_err(|_| (400, "Malformed X-XP-Auth header.".to_owned()))?;

    let record_b64 = parsed
        .get("recordBytesBase64")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| (400, "Missing recordBytesBase64 in X-XP-Auth.".to_owned()))?;
    let record_bytes = decode_base64(record_b64)
        .map_err(|_| (400, "Invalid base64 in X-XP-Auth recordBytesBase64.".to_owned()))?;
    if record_bytes.len() > MAX_VAULT_PUT_RECORD_BYTES {
        return Err((413, "vault-put record exceeds 64 KiB.".into()));
    }

    let signer = parsed
        .get("signer")
        .ok_or_else(|| (400, "Missing signer { key, keylog, signature } in X-XP-Auth.".to_owned()))?;
    let (Some(key_raw), Some(keylog_head), Some(sig_text)) = (
        signer.get("key").and_then(JsonValue::as_str),
        signer.get("keylog").and_then(JsonValue::as_str),
        signer.get("signature").and_then(JsonValue::as_str),
    ) else {
        return Err((
            400,
            "Missing signer { key, keylog, signature } in X-XP-Auth.".into(),
        ));
    };

    let normalized_key =
        key_line(key_raw).map_err(|_| (400, "Invalid signer public key format.".to_owned()))?;
    let pub_key = read_public_key(&normalized_key)
        .map_err(|_| (400, "Invalid signer public key format.".to_owned()))?;

    // STRICT VERIFY-BEFORE-PARSE over raw record bytes.
    let policy = SshSigPolicy {
        namespace: VAULT_PUT_NAMESPACE.to_owned(),
        key: pub_key.blob.clone(),
        application: XPSCAPES_APPLICATION.to_owned(),
        present: true,
        verified: true,
        counter_above: None,
    };
    match verify_signature(sig_text, &record_bytes, &policy) {
        SshSigResult::Valid { .. } => {}
        SshSigResult::Invalid(r) | SshSigResult::Unsupported(r) => {
            return Err((403, format!("vault-put signature invalid: {r}")));
        }
    }

    // Decode canonical `map@1` vault-put record.
    let root = decode_canonical(&record_bytes)
        .map_err(|e| (400, format!("Invalid vault-put canonical record: {e}")))?;
    let reencoded = encode_canonical(&root)
        .map_err(|e| (400, format!("Invalid vault-put canonical record: {e}")))?;
    if reencoded != record_bytes {
        return Err((400, "vault-put record is not canonical.".into()));
    }
    let rec = read_canonical_record(&root, Some("map@1"))
        .map_err(|_| (400, "vault-put record must be a canonical map.".to_owned()))?;
    const KEYS: [&str; 7] = ["v", "kind", "node", "owner", "ids", "issued", "expires"];
    if rec.fields.len() != KEYS.len() || !KEYS.iter().all(|k| rec.fields.contains_key(*k)) {
        return Err((400, "vault-put record must contain exact required fields.".into()));
    }
    let (CanonicalValue::Int(1), CanonicalValue::Str(kind)) =
        (rec.fields["v"], rec.fields["kind"])
    else {
        return Err((400, "Expected v:1 and kind:\"vault-put\".".into()));
    };
    if kind != "vault-put" {
        return Err((400, "Expected v:1 and kind:\"vault-put\".".into()));
    }
    let CanonicalValue::Str(node_origin) = rec.fields["node"] else {
        return Err((403, "vault-put record node mismatch.".into()));
    };
    if node_origin != expected_origin {
        return Err((
            403,
            format!("vault-put record is bound to another node (expected {expected_origin})."),
        ));
    }
    let CanonicalValue::Str(owner) = rec.fields["owner"] else {
        return Err((400, "Invalid owner person ID in vault-put record.".into()));
    };
    if !is_valid_keylog_id(owner) {
        return Err((400, "Invalid owner person ID in vault-put record.".into()));
    }
    let CanonicalValue::List(ids_list) = rec.fields["ids"] else {
        return Err((400, "vault-put ids must be a list.".into()));
    };
    if ids_list.is_empty() || ids_list.len() > MAX_VAULT_BATCH_IDS {
        return Err((
            400,
            format!("vault-put ids must contain 1..{MAX_VAULT_BATCH_IDS} cipher1:/env1: IDs."),
        ));
    }
    let mut authorized = false;
    for item in ids_list {
        let CanonicalValue::Str(id_str) = item else {
            return Err((400, "Every ID in vault-put.ids must be a string.".into()));
        };
        if !(is_cipher_id(id_str) || is_envelope_id(id_str)) {
            return Err((
                400,
                "Every ID in vault-put.ids must match cipher1:<64 hex> or env1:<64 hex>.".into(),
            ));
        }
        if id_str == target_id {
            authorized = true;
        }
    }
    if !authorized {
        return Err((
            403,
            format!("Signed vault-put record does not authorize object {target_id}."),
        ));
    }

    let (CanonicalValue::Str(issued), CanonicalValue::Str(expires)) =
        (rec.fields["issued"], rec.fields["expires"])
    else {
        return Err((400, "Invalid issued/expires in vault-put record.".into()));
    };
    let issued_ms = parse_iso_ms(issued, "vault-put.issued")
        .map_err(|e| (400, e.message().to_owned()))?;
    let expires_ms = parse_iso_ms(expires, "vault-put.expires")
        .map_err(|e| (400, e.message().to_owned()))?;
    let now_ms = now_unix_ms();
    if expires_ms <= issued_ms || expires_ms - issued_ms > MAX_VAULT_LEASE_MS {
        return Err((
            400,
            "vault-put expires must be after issued and at most 1 hour later.".into(),
        ));
    }
    if issued_ms > now_ms.saturating_add(max_clock_skew_ms) {
        return Err((400, "vault-put issued timestamp is in the future.".into()));
    }
    if now_ms >= expires_ms {
        return Err((403, "vault-put authorization record has expired.".into()));
    }

    // Check owner keylog & human custody.
    let owner_state = {
        let Ok(st) = state.read() else {
            return Err((500, "Internal server error.".into()));
        };
        st.identities
            .get(owner)
            .cloned()
            .ok_or_else(|| {
                (
                    403,
                    "Vault owner identity is not registered on this node.".to_owned(),
                )
            })?
    };

    let stmt_id = statement_id(&record_bytes);
    let idx = match signer_at(&owner_state, keylog_head, &normalized_key, &stmt_id, None) {
        SignerCheck::Valid(i) => i,
        SignerCheck::Invalid(r) | SignerCheck::CannotVerify(r) => {
            return Err((403, format!("Vault signer device rejected: {r}")));
        }
    };
    if !meets_human_custody(&owner_state.entries[idx].entry.devices, &normalized_key) {
        return Err((
            403,
            "Vault signer does not satisfy human custody policy.".into(),
        ));
    }
    if require_hardware && !suite_info(&pub_key.key_type).is_some_and(Suite::is_hardware) {
        return Err((
            403,
            "Vault uploads require a hardware-backed human signing key.".into(),
        ));
    }
    Ok(())
}

fn handle_vault_put(
    digest: &str,
    req: &HttpRequest,
    state: &Arc<RwLock<NodeState>>,
) -> HttpResponse {
    let (prefix, expected_hex) = match parse_vault_digest(digest) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };

    let (origin, data_dir, max_vault, skew, req_hw, allow_unauth) = match state.read() {
        Ok(st) => (
            st.origin.clone(),
            st.config.data_dir.clone(),
            st.config.max_vault_bytes,
            st.config.max_clock_skew_ms,
            st.config.require_hardware,
            st.config.allow_unauthenticated_local_vault,
        ),
        Err(_) => return HttpResponse::error(500, "Internal server error."),
    };

    if !allow_unauth {
        let auth_hdr = req.headers.get("x-xp-auth").map(String::as_str);
        if let Err((status, msg)) =
            verify_vault_put_auth(digest, auth_hdr, &origin, skew, req_hw, state)
        {
            return HttpResponse::error(status, &msg);
        }
    }

    if req.body.len() > max_vault {
        return HttpResponse::error(413, "Vault object exceeds maximum size.");
    }
    let actual_hex = to_hex(&sha256(&req.body));
    if actual_hex != expected_hex {
        return HttpResponse::error(
            400,
            &format!("Vault object digest mismatch: expected {expected_hex}, got {actual_hex}."),
        );
    }

    let path = match vault_file_path(&data_dir, prefix, expected_hex) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let existed = path.exists();
    if !existed {
        // Atomic write OUTSIDE the state lock!
        if let Err(e) = write_atomic_0600(&path, &req.body) {
            return HttpResponse::error(500, &format!("Failed to write vault object: {e}"));
        }
        if let Ok(mut st) = state.write() {
            st.vault_count += 1;
        }
    }

    let status = if existed { 200 } else { 201 };
    HttpResponse::json(
        status,
        format!(
            "{{\"status\":{status},\"id\":\"{}\",\"bytes\":{}}}",
            escape_json(digest),
            req.body.len()
        ),
    )
}

/// Bounded, symlink-rejecting file reader for startup persistence reload.
fn read_persisted_json_bounded(path: &Path, max_bytes: usize) -> Option<String> {
    let lmeta = fs::symlink_metadata(path).ok()?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() || lmeta.len() > max_bytes as u64 {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let fmeta = file.metadata().ok()?;
    if !fmeta.is_file() {
        return None;
    }
    let mut buf = Vec::with_capacity((fmeta.len() as usize).min(max_bytes).min(65_536));
    let mut limited = file.take((max_bytes as u64).saturating_add(1));
    limited.read_to_end(&mut buf).ok()?;
    if buf.len() > max_bytes {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn load_persisted_identities(data_dir: &Path) -> Result<BTreeMap<String, LogState>, NodeError> {
    let dir = safe_data_join(data_dir, &["identities"])?;
    let mut out = BTreeMap::new();
    let Ok(rd) = fs::read_dir(&dir) else {
        return Ok(out);
    };
    for ent in rd.flatten().take(4096) {
        let path = ent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Some(raw) = read_persisted_json_bounded(&path, MAX_PERSISTED_IDENTITY_FILE_BYTES) {
            if let Ok(val) = parse_json(&raw) {
                if let Ok(entries) = parse_keylog_entries_from_json(&val) {
                    if let Ok(state) = verify_log(&entries) {
                        out.insert(state.person.clone(), state);
                    }
                }
            }
        }
    }
    Ok(out)
}

fn load_persisted_venues(
    data_dir: &Path,
    identities: &BTreeMap<String, LogState>,
    require_hardware: bool,
) -> BTreeMap<String, StoredVenue> {
    let mut out = BTreeMap::new();
    let Ok(dir) = safe_data_join(data_dir, &["venues"]) else {
        return out;
    };
    let Ok(rd) = fs::read_dir(&dir) else {
        return out;
    };
    let now_ms = now_unix_ms();
    for ent in rd.flatten().take(1024) {
        let path = ent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(raw) = read_persisted_json_bounded(&path, MAX_PERSISTED_VENUE_FILE_BYTES) else {
            continue;
        };
        let Ok(JsonValue::Array(items)) = parse_json(&raw) else {
            continue;
        };
        let mut chain: Vec<VerifiedVenueStatement> = Vec::new();
        let mut ok = true;
        for item in items {
            let Some(stmt_val) = item.get("statement") else {
                ok = false;
                break;
            };
            let (Some(b64), Some(sv)) = (
                stmt_val.get("recordBytesBase64").and_then(JsonValue::as_str),
                stmt_val.get("signer"),
            ) else {
                ok = false;
                break;
            };
            let (Some(k), Some(kl), Some(sig)) = (
                sv.get("key").and_then(JsonValue::as_str),
                sv.get("keylog").and_then(JsonValue::as_str),
                sv.get("signature").and_then(JsonValue::as_str),
            ) else {
                ok = false;
                break;
            };
            let stmt = SignedVenueStatement {
                record_bytes_base64: b64.to_owned(),
                signer: VenueSigner {
                    key: k.to_owned(),
                    keylog: kl.to_owned(),
                    signature: sig.to_owned(),
                },
            };
            let prev = chain.last().map(|p| PreviousVenue {
                id: p.id.clone(),
                sequence: p.record.body.sequence,
                curator: p.record.body.curator.clone(),
            });
            match verify_venue_signature_only(&stmt).and_then(|pre| {
                validate_verified_venue_bytes(
                    &stmt,
                    &pre,
                    prev.as_ref(),
                    now_ms,
                    require_hardware,
                    |curator| identities.get(curator).cloned(),
                )
            }) {
                Ok(verified) => chain.push(verified),
                Err(_) => {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            if let Some(tip) = chain.last().cloned() {
                out.insert(
                    tip.record.venue.clone(),
                    StoredVenue {
                        tip,
                        history: chain,
                    },
                );
            }
        }
    }
    out
}

fn load_persisted_packages(
    data_dir: &Path,
    identities: &BTreeMap<String, LogState>,
    require_hardware: bool,
) -> BTreeMap<String, StoredPackage> {
    let mut out = BTreeMap::new();
    let Ok(dir) = safe_data_join(data_dir, &["packages"]) else {
        return out;
    };
    let Ok(rd) = fs::read_dir(&dir) else {
        return out;
    };
    let now_ms = now_unix_ms();
    for ent in rd.flatten().take(MAX_STORED_PACKAGES) {
        let path = ent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(raw) = read_persisted_json_bounded(&path, MAX_PERSISTED_PKG_FILE_BYTES) else {
            continue;
        };
        let Ok(JsonValue::Array(items)) = parse_json(&raw) else {
            continue;
        };
        let mut chain: Vec<VerifiedPackageStatement> = Vec::new();
        let mut ok = true;
        for item in items {
            let Some(stmt_val) = item.get("statement") else {
                ok = false;
                break;
            };
            let (Some(b64), Some(sv)) = (
                stmt_val.get("recordBytesBase64").and_then(JsonValue::as_str),
                stmt_val.get("signer"),
            ) else {
                ok = false;
                break;
            };
            let (Some(k), Some(kl), Some(sig)) = (
                sv.get("key").and_then(JsonValue::as_str),
                sv.get("keylog").and_then(JsonValue::as_str),
                sv.get("signature").and_then(JsonValue::as_str),
            ) else {
                ok = false;
                break;
            };
            let stmt = SignedPackageStatement {
                record_bytes_base64: b64.to_owned(),
                signer: PackageSigner {
                    key: k.to_owned(),
                    keylog: kl.to_owned(),
                    signature: sig.to_owned(),
                },
            };
            let prev = chain.last().map(|p| PreviousPackage {
                id: p.id.clone(),
                package: p.record.package.clone(),
                name: p.record.body.manifest.name.clone(),
                sequence: p.record.body.sequence,
                author: p.record.body.author.clone(),
            });
            match verify_pkg_signature_only(&stmt).and_then(|pre| {
                validate_verified_pkg_bytes(
                    &stmt,
                    &pre,
                    prev.as_ref(),
                    now_ms,
                    require_hardware,
                    |author| identities.get(author).cloned(),
                )
            }) {
                Ok(verified) => chain.push(verified),
                Err(_) => {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            if let Some(tip) = chain.last().cloned() {
                let saved_at = tip.record.body.issued.clone();
                out.insert(
                    tip.record.package.clone(),
                    StoredPackage {
                        tip,
                        history: chain,
                        saved_at,
                    },
                );
            }
        }
    }
    out
}

fn load_persisted_prompts(
    data_dir: &Path,
    identities: &BTreeMap<String, LogState>,
    require_hardware: bool,
) -> BTreeMap<String, StoredPrompt> {
    let mut out = BTreeMap::new();
    let Ok(dir) = safe_data_join(data_dir, &["prompts"]) else {
        return out;
    };
    let Ok(rd) = fs::read_dir(&dir) else {
        return out;
    };
    let now_ms = now_unix_ms();
    for ent in rd.flatten().take(MAX_STORED_PROMPTS) {
        let path = ent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(raw) = read_persisted_json_bounded(&path, MAX_PERSISTED_PROMPT_FILE_BYTES) else {
            continue;
        };
        let Ok(val) = parse_json(&raw) else {
            continue;
        };
        let Some(stmt_val) = val.get("statement") else {
            continue;
        };
        let (Some(b64), Some(sv)) = (
            stmt_val.get("recordBytesBase64").and_then(JsonValue::as_str),
            stmt_val.get("signer"),
        ) else {
            continue;
        };
        let (Some(k), Some(kl), Some(sig)) = (
            sv.get("key").and_then(JsonValue::as_str),
            sv.get("keylog").and_then(JsonValue::as_str),
            sv.get("signature").and_then(JsonValue::as_str),
        ) else {
            continue;
        };
        let stmt = SignedPromptStatement {
            record_bytes_base64: b64.to_owned(),
            signer: PromptSigner {
                key: k.to_owned(),
                keylog: kl.to_owned(),
                signature: sig.to_owned(),
            },
        };
        if let Ok(verified) = verify_prompt_signature_only(&stmt).and_then(|pre| {
            validate_verified_prompt_bytes(&stmt, &pre, now_ms, require_hardware, |author| {
                identities.get(author).cloned()
            })
        }) {
            if verified.record.visibility == PromptVisibility::Venue {
                let saved_at = val
                    .get("savedAt")
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| verified.record.issued.clone());
                out.insert(verified.prompt_id.clone(), StoredPrompt { verified, saved_at });
            }
        }
    }
    out
}

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use xpscapes_protocol::sha256::from_hex;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_node_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "xpscapes-node-test-{}-{}-{}",
            tag,
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn http_raw(addr: SocketAddr, raw_req: &[u8]) -> (u16, Vec<u8>) {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(raw_req).unwrap();
        stream.flush().unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let sep = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("HTTP header separator");
        let head = std::str::from_utf8(&raw[..sep]).unwrap();
        let status: u16 = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, raw[sep + 4..].to_vec())
    }

    fn http_call(addr: SocketAddr, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
        let mut req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        req.extend_from_slice(body);
        http_raw(addr, &req)
    }

    #[test]
    fn boots_ephemeral_server_enforces_auth_cas_and_http_hardening() {
        let dir = temp_node_dir("hardened");
        let mut cfg = NodeConfig::local(&dir);
        cfg.max_vault_bytes = 4096;
        // Default: allow_unauthenticated_local_vault == false!
        let server = NodeServer::bind(cfg).unwrap();
        let addr = server.addr();

        // 1. Health, Info, Catalog
        let (st, body) = http_call(addr, "GET", "/api/v1/health", &[]);
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&body)
            .unwrap()
            .contains("\"engine\":\"rust\""));

        let (st, body) = http_call(addr, "GET", "/api/v1/info", &[]);
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&body)
            .unwrap()
            .contains("\"engine\":\"xpscapes-node-rs\""));

        server.register_catalog_repo(CatalogRepo {
            name: "first-light".into(),
            title: "First Light".into(),
            latest_manifest: Some(format!("sha256:{}", "a".repeat(64))),
            release_count: 1,
        });
        let (st, body) = http_call(addr, "GET", "/api/v1/catalog", &[]);
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&body).unwrap().contains("first-light"));

        // 2. Unauthenticated Vault PUT MUST return 401 by default!
        let cipher_bytes = b"XPV1_opaque_ciphertext_payload_test_bytes";
        let digest = format!("cipher1:{}", to_hex(&sha256(cipher_bytes)));
        let (st, _) = http_call(addr, "PUT", &format!("/api/v1/vault/{digest}"), cipher_bytes);
        assert_eq!(st, 401);

        // sha256: prefix MUST be rejected with 400 (only cipher1: / env1: permitted)
        let bad_prefix = format!("sha256:{}", to_hex(&sha256(cipher_bytes)));
        let (st, _) = http_call(
            addr,
            "PUT",
            &format!("/api/v1/vault/{bad_prefix}"),
            cipher_bytes,
        );
        assert_eq!(st, 400);

        // 3. HTTP/1.1 hardening: duplicate Content-Length -> 400; Transfer-Encoding -> 501; huge line -> 413
        let (st, _) = http_raw(
            addr,
            b"GET /api/v1/health HTTP/1.1\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n",
        );
        assert_eq!(st, 400);

        let (st, _) = http_raw(
            addr,
            b"POST /api/v1/venues HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
        );
        assert_eq!(st, 501);

        let huge_line = format!("GET /{} HTTP/1.1\r\n\r\n", "a".repeat(5000));
        let (st, _) = http_raw(addr, huge_line.as_bytes());
        assert_eq!(st, 413);

        // 4. Venue verify-before-parse rejection (403) + GET /api/v1/venues/<id> (404)
        let bad_venue = format!(
            "{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\",\"keylog\":\"keylog1:{}\",\"signature\":\"-----BEGIN SSH SIGNATURE-----\\nAAAA\\n-----END SSH SIGNATURE-----\"}}}}",
            encode_base64(b"tampered_venue_record"),
            "1".repeat(64)
        );
        let (st, body) = http_call(addr, "POST", "/api/v1/venues", bad_venue.as_bytes());
        assert_eq!(st, 403);
        assert!(std::str::from_utf8(&body)
            .unwrap()
            .contains("venue signature invalid"));

        let missing_venue = format!("venue1:{}", "9".repeat(64));
        let (st, _) = http_call(addr, "GET", &format!("/api/v1/venues/{missing_venue}"), &[]);
        assert_eq!(st, 404);
        let (st, _) = http_call(
            addr,
            "GET",
            &format!("/api/v1/venues/{missing_venue}/history"),
            &[],
        );
        assert_eq!(st, 404);

        server.shutdown();

        // 5. Explicit local unauthenticated vault CAS test (verifies vault/<prefix>/<hex>.bin + tamper + size cap)
        let mut local_cfg = NodeConfig::local(&dir);
        local_cfg.max_vault_bytes = 4096;
        local_cfg.allow_unauthenticated_local_vault = true;
        let server2 = NodeServer::bind(local_cfg).unwrap();
        let addr2 = server2.addr();

        let (st, _) = http_call(
            addr2,
            "PUT",
            &format!("/api/v1/vault/{digest}"),
            cipher_bytes,
        );
        assert_eq!(st, 201);
        let hex = &digest["cipher1:".len()..];
        assert!(dir.join("vault/cipher1").join(format!("{hex}.bin")).exists());

        let (st, fetched) = http_call(addr2, "GET", &format!("/api/v1/vault/{digest}"), &[]);
        assert_eq!(st, 200);
        assert_eq!(fetched.as_slice(), cipher_bytes);

        let (st, _) = http_call(
            addr2,
            "PUT",
            &format!("/api/v1/vault/{digest}"),
            b"TAMPERED_BYTES",
        );
        assert_eq!(st, 400);

        let big = vec![0x41u8; 5000];
        let big_digest = format!("cipher1:{}", to_hex(&sha256(&big)));
        let (st, _) = http_call(addr2, "PUT", &format!("/api/v1/vault/{big_digest}"), &big);
        assert_eq!(st, 413);

        server2.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn identity_register_prevents_keylog_rollback_and_persists_across_restart() {
        let vectors_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/test-vectors/release-signed-v1.json");
        let doc = parse_json(&fs::read_to_string(&vectors_path).unwrap()).unwrap();
        let y_two = doc
            .get("logs")
            .unwrap()
            .get("y with two suites")
            .unwrap()
            .get("entries")
            .unwrap()
            .as_array()
            .unwrap();
        assert_eq!(y_two.len(), 2);

        let to_wire = |slice: &[JsonValue]| -> Vec<SignedKeylogEntry> {
            slice
                .iter()
                .map(|e| SignedKeylogEntry {
                    bytes: from_hex(e.get("bytes").unwrap().as_str().unwrap()).unwrap(),
                    signatures: e
                        .get("signatures")
                        .unwrap()
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|s| s.as_str().unwrap().to_owned())
                        .collect(),
                })
                .collect()
        };

        let full_log = to_wire(y_two);
        let prefix_log = to_wire(&y_two[..1]);
        let software_only = to_wire(
            doc.get("logs")
                .unwrap()
                .get("plain")
                .unwrap()
                .get("entries")
                .unwrap()
                .as_array()
                .unwrap(),
        );

        let dir = temp_node_dir("keylog-rollback");
        let cfg = NodeConfig::local(&dir);
        let server = NodeServer::bind(cfg.clone()).unwrap();
        let addr = server.addr();

        // Software-only identity MUST be rejected (400) when require_hardware == true
        let (st, _) = http_call(
            addr,
            "POST",
            "/api/v1/identities",
            serialize_keylog_entries_json(&software_only).as_bytes(),
        );
        assert_eq!(st, 400);

        // Register 2-entry hardware keylog -> 201 Created
        let (st, _) = http_call(
            addr,
            "POST",
            "/api/v1/identities",
            serialize_keylog_entries_json(&full_log).as_bytes(),
        );
        assert_eq!(st, 201);

        // Re-register identical keylog -> 200 OK idempotent
        let (st, _) = http_call(
            addr,
            "POST",
            "/api/v1/identities",
            serialize_keylog_entries_json(&full_log).as_bytes(),
        );
        assert_eq!(st, 200);

        // Replaying older 1-entry prefix MUST return 409 Conflict ("Key log rollback refused.")!
        let (st, body) = http_call(
            addr,
            "POST",
            "/api/v1/identities",
            serialize_keylog_entries_json(&prefix_log).as_bytes(),
        );
        assert_eq!(st, 409);
        assert!(std::str::from_utf8(&body)
            .unwrap()
            .contains("Key log rollback refused"));

        server.shutdown();

        // Restart node from same data_dir — persisted identity still blocks rollback!
        let server2 = NodeServer::bind(cfg).unwrap();
        let (st, _) = http_call(
            server2.addr(),
            "POST",
            "/api/v1/identities",
            serialize_keylog_entries_json(&prefix_log).as_bytes(),
        );
        assert_eq!(st, 409);
        server2.shutdown();

        let _ = fs::remove_dir_all(&dir);
    }

    /// Pure-Rust `sk-ssh-ed25519@openssh.com` hardware test key + SSHSIG signer (UP + UV flags).
    struct TestHwKey {
        seed: [u8; 32],
        blob: Vec<u8>,
        pub_line: String,
    }

    impl TestHwKey {
        fn new(seed: [u8; 32]) -> Self {
            use xpscapes_protocol::ed25519::public_key_from_seed;
            use xpscapes_protocol::sshsig::SK_ED25519;

            let pk = public_key_from_seed(&seed);
            let mut blob = Vec::new();
            let push_str = |out: &mut Vec<u8>, s: &[u8]| {
                out.extend_from_slice(&(s.len() as u32).to_be_bytes());
                out.extend_from_slice(s);
            };
            push_str(&mut blob, SK_ED25519.as_bytes());
            push_str(&mut blob, &pk);
            push_str(&mut blob, XPSCAPES_APPLICATION.as_bytes());
            let pub_line = format!("{SK_ED25519} {}", encode_base64(&blob));
            Self {
                seed,
                blob,
                pub_line,
            }
        }

        fn sign_sshsig(&self, namespace: &str, message: &[u8], counter: u32) -> String {
            use xpscapes_protocol::ed25519;
            use xpscapes_protocol::sha512::sha512;
            use xpscapes_protocol::sshsig::{armor_signature, PRESENT, SK_ED25519, VERIFIED};

            let push_str = |out: &mut Vec<u8>, s: &[u8]| {
                out.extend_from_slice(&(s.len() as u32).to_be_bytes());
                out.extend_from_slice(s);
            };
            let hashed = sha512(message);
            let mut data = Vec::new();
            data.extend_from_slice(b"SSHSIG");
            push_str(&mut data, namespace.as_bytes());
            push_str(&mut data, b"");
            push_str(&mut data, b"sha512");
            push_str(&mut data, &hashed);

            let flags = PRESENT | VERIFIED;
            let mut signed = Vec::with_capacity(69);
            signed.extend_from_slice(&sha256(XPSCAPES_APPLICATION.as_bytes()));
            signed.push(flags);
            signed.extend_from_slice(&counter.to_be_bytes());
            signed.extend_from_slice(&sha256(&data));

            let raw_sig = ed25519::sign(&self.seed, &signed);

            let mut inner_sig = Vec::new();
            push_str(&mut inner_sig, SK_ED25519.as_bytes());
            push_str(&mut inner_sig, &raw_sig);
            inner_sig.push(flags);
            inner_sig.extend_from_slice(&counter.to_be_bytes());

            let mut env = Vec::new();
            env.extend_from_slice(b"SSHSIG");
            env.extend_from_slice(&1u32.to_be_bytes());
            push_str(&mut env, &self.blob);
            push_str(&mut env, namespace.as_bytes());
            push_str(&mut env, b"");
            push_str(&mut env, b"sha512");
            push_str(&mut env, &inner_sig);

            armor_signature(&env)
        }
    }

    fn build_hw_keylog_inception(hw: &TestHwKey) -> (String, Vec<SignedKeylogEntry>) {
        use xpscapes_protocol::csexp1::c_record;
        use xpscapes_protocol::release_policy::KEYLOG_NAMESPACE;
        use xpscapes_protocol::sha256::keylog_id;
        use xpscapes_protocol::sha512::sha384_id;
        use xpscapes_protocol::sshsig::SK_ED25519;

        let next_a = TestHwKey::new([0x21u8; 32]);
        let next_b = TestHwKey::new([0x22u8; 32]);

        let mut fields = BTreeMap::new();
        fields.insert(
            "devices".to_owned(),
            CanonicalValue::List(vec![CanonicalValue::Str(hw.pub_line.clone())]),
        );
        fields.insert("kind".to_owned(), CanonicalValue::Str("inception".into()));
        fields.insert(
            "next".to_owned(),
            CanonicalValue::List(vec![
                CanonicalValue::Str(sha384_id(&next_a.blob)),
                CanonicalValue::Str(sha384_id(&next_b.blob)),
            ]),
        );
        fields.insert("previous".to_owned(), CanonicalValue::Null);
        fields.insert("retain".to_owned(), CanonicalValue::List(vec![]));
        fields.insert("seq".to_owned(), CanonicalValue::Int(0));
        fields.insert(
            "suites".to_owned(),
            CanonicalValue::List(vec![CanonicalValue::Str(SK_ED25519.into())]),
        );
        fields.insert("v".to_owned(), CanonicalValue::Int(2));
        let root = c_record("map@1", fields).unwrap();
        let bytes = encode_canonical(&root).unwrap();
        let person = keylog_id(&bytes);
        let sig = hw.sign_sshsig(KEYLOG_NAMESPACE, &bytes, 1);
        (
            person,
            vec![SignedKeylogEntry {
                bytes,
                signatures: vec![sig],
            }],
        )
    }

    #[test]
    fn packages_and_prompts_publish_filter_refuse_private_and_persist_across_restart() {
        use xpscapes_protocol::pkg::{
            encode_package_record, PackageAttribution, PackageManifest, PackageRecordBody,
            PackageRuntime, PKG_FORMAT, PKG_NAMESPACE,
        };
        use xpscapes_protocol::prompt::{
            encode_prompt_body, PromptAttachment, PromptRecord, PROMPT_NAMESPACE,
        };

        let dir = temp_node_dir("pkg-prompt-e2e");
        let cfg = NodeConfig::local(&dir);
        let server = NodeServer::bind(cfg.clone()).unwrap();
        let addr = server.addr();

        // 0. GET /api/v1/info advertises "packages" and "prompts" capabilities
        let (st, info_body) = http_call(addr, "GET", "/api/v1/info", &[]);
        assert_eq!(st, 200);
        let info_str = std::str::from_utf8(&info_body).unwrap();
        assert!(info_str.contains("\"packages\""));
        assert!(info_str.contains("\"prompts\""));

        // 1. Register a real hardware-backed KeyLog v2 identity
        let hw = TestHwKey::new([0x11u8; 32]);
        let (person, keylog_entries) = build_hw_keylog_inception(&hw);
        let (st, _) = http_call(
            addr,
            "POST",
            "/api/v1/identities",
            serialize_keylog_entries_json(&keylog_entries).as_bytes(),
        );
        assert_eq!(st, 201);

        let stmt_json = |bytes: &[u8], sig: &str| -> Vec<u8> {
            format!(
                "{{\"recordBytesBase64\":\"{}\",\"signer\":{{\"key\":\"{}\",\"keylog\":\"{}\",\"signature\":\"{}\"}}}}",
                encode_base64(bytes),
                escape_json(&hw.pub_line),
                escape_json(&person),
                escape_json(sig),
            )
            .into_bytes()
        };

        // 2. Publish genesis package (seq 0) -> 201 Created
        let pkg0_body = PackageRecordBody {
            v: 1,
            kind: "package".into(),
            package: None,
            sequence: 0,
            previous: None,
            author: person.clone(),
            manifest: PackageManifest {
                format: PKG_FORMAT.into(),
                name: "ambient-lighting-skill".into(),
                kind: PackageKind::Skill,
                version: "1.0.0".into(),
                title: "Ambient Lighting Skill".into(),
                description: "Guide for smooth Pal LFO color swells.".into(),
                runtime: PackageRuntime::Markdown,
                license: "CC-BY-4.0".into(),
                attribution: PackageAttribution {
                    author: "Studio Author".into(),
                    person: Some(person.clone()),
                    sources: None,
                },
                tags: Some(vec!["ambient".into(), "lighting".into()]),
                capabilities: None,
                references: None,
                dependencies: None,
                entrypoints: Some(BTreeMap::from([("skill".into(), "SKILL.md".into())])),
                requires: None,
            },
            tree: format!("tree1:{}", "1".repeat(64)),
            archive_digest: Some(format!("sha256:{}", "2".repeat(64))),
            issued: "2026-06-01T00:00:00Z".into(),
            expires: None,
        };
        let pkg0_bytes = encode_package_record(&pkg0_body).unwrap();
        let pkg0_sig = hw.sign_sshsig(PKG_NAMESPACE, &pkg0_bytes, 2);
        let (st, resp0) =
            http_call(addr, "POST", "/api/v1/packages", &stmt_json(&pkg0_bytes, &pkg0_sig));
        assert_eq!(st, 201, "pkg0 publish failed: {}", String::from_utf8_lossy(&resp0));
        let resp0_val = parse_json(std::str::from_utf8(&resp0).unwrap()).unwrap();
        let pkg_id = resp0_val.get("package").unwrap().as_str().unwrap().to_owned();
        let stmt0_id = resp0_val.get("id").unwrap().as_str().unwrap().to_owned();
        // Canonical response includes `record.manifest`, `statement`, `savedAt`, `historyCount`!
        assert_eq!(
            resp0_val
                .get("record")
                .unwrap()
                .get("manifest")
                .unwrap()
                .get("name")
                .unwrap()
                .as_str()
                .unwrap(),
            "ambient-lighting-skill"
        );
        assert!(resp0_val.get("savedAt").and_then(JsonValue::as_str).is_some());
        assert!(resp0_val.get("statement").is_some());

        // Publish update (seq 1) -> 201 Created
        let mut pkg1_body = pkg0_body.clone();
        pkg1_body.package = Some(pkg_id.clone());
        pkg1_body.sequence = 1;
        pkg1_body.previous = Some(stmt0_id.clone());
        pkg1_body.manifest.version = "1.1.0".into();
        let pkg1_bytes = encode_package_record(&pkg1_body).unwrap();
        let pkg1_sig = hw.sign_sshsig(PKG_NAMESPACE, &pkg1_bytes, 3);
        let (st, _) =
            http_call(addr, "POST", "/api/v1/packages", &stmt_json(&pkg1_bytes, &pkg1_sig));
        assert_eq!(st, 201);

        // GET /api/v1/packages/<pkg1:...> returns canonical package view
        let (st, single_pkg) = http_call(addr, "GET", &format!("/api/v1/packages/{pkg_id}"), &[]);
        assert_eq!(st, 200);
        let single_val = parse_json(std::str::from_utf8(&single_pkg).unwrap()).unwrap();
        assert_eq!(single_val.get("historyCount").unwrap().as_f64().unwrap() as usize, 2);
        assert_eq!(
            single_val
                .get("record")
                .unwrap()
                .get("manifest")
                .unwrap()
                .get("version")
                .unwrap()
                .as_str()
                .unwrap(),
            "1.1.0"
        );

        // GET /api/v1/packages/<pkg1:...>/history supports ?limit= & ?cursor= pagination
        let (st, hist_p1) = http_call(
            addr,
            "GET",
            &format!("/api/v1/packages/{pkg_id}/history?limit=1&cursor=0"),
            &[],
        );
        assert_eq!(st, 200);
        let hist_p1_val = parse_json(std::str::from_utf8(&hist_p1).unwrap()).unwrap();
        assert_eq!(hist_p1_val.get("historyCount").unwrap().as_f64().unwrap() as usize, 2);
        assert_eq!(hist_p1_val.get("history").unwrap().as_array().unwrap().len(), 1);
        assert_eq!(hist_p1_val.get("nextCursor").unwrap().as_str().unwrap(), "1");

        let (st, hist_p2) = http_call(
            addr,
            "GET",
            &format!("/api/v1/packages/{pkg_id}/history?limit=1&cursor=1"),
            &[],
        );
        assert_eq!(st, 200);
        let hist_p2_val = parse_json(std::str::from_utf8(&hist_p2).unwrap()).unwrap();
        assert_eq!(hist_p2_val.get("history").unwrap().as_array().unwrap().len(), 1);
        assert_eq!(hist_p2_val.get("nextCursor").unwrap(), &JsonValue::Null);

        // Replaying seq 1 -> 409 Conflict (sequence continuity!)
        let (st, _) =
            http_call(addr, "POST", "/api/v1/packages", &stmt_json(&pkg1_bytes, &pkg1_sig));
        assert_eq!(st, 409);

        // Tampered package signature -> 403 Forbidden (verify-before-parse!)
        let (st, _) = http_call(
            addr,
            "POST",
            "/api/v1/packages",
            &stmt_json(b"NOT_CANONICAL", &pkg1_sig),
        );
        assert_eq!(st, 403);

        // Oversized statement JSON -> 413 Payload Too Large before parse_json!
        let huge_prompt = vec![b' '; MAX_PROMPT_STATEMENT_JSON_BYTES + 16];
        let (st, _) = http_call(addr, "POST", "/api/v1/prompts", &huge_prompt);
        assert_eq!(st, 413);

        // Publish second package of kind `expression`
        let expr_body = PackageRecordBody {
            v: 1,
            kind: "package".into(),
            package: None,
            sequence: 0,
            previous: None,
            author: person.clone(),
            manifest: PackageManifest {
                format: PKG_FORMAT.into(),
                name: "slow-swell".into(),
                kind: PackageKind::Expression,
                version: "0.5.0".into(),
                title: "Slow Swell".into(),
                description: "Pal envelope expression.".into(),
                runtime: PackageRuntime::Pal,
                license: "MIT".into(),
                attribution: PackageAttribution {
                    author: "Studio Author".into(),
                    person: Some(person.clone()),
                    sources: None,
                },
                tags: Some(vec!["envelope".into()]),
                capabilities: None,
                references: None,
                dependencies: None,
                entrypoints: None,
                requires: None,
            },
            tree: format!("tree1:{}", "3".repeat(64)),
            archive_digest: None,
            issued: "2026-06-01T00:00:00Z".into(),
            expires: None,
        };
        let expr_bytes = encode_package_record(&expr_body).unwrap();
        let expr_sig = hw.sign_sshsig(PKG_NAMESPACE, &expr_bytes, 4);
        let (st, _) =
            http_call(addr, "POST", "/api/v1/packages", &stmt_json(&expr_bytes, &expr_sig));
        assert_eq!(st, 201);

        // Filter GET /api/v1/packages?kind=skill&tag=lighting&author=<person>&q=ambient&limit=10
        let (st, body) = http_call(
            addr,
            "GET",
            &format!("/api/v1/packages?kind=skill&tag=lighting&author={person}&q=ambient&limit=10"),
            &[],
        );
        assert_eq!(st, 200);
        let body_str = std::str::from_utf8(&body).unwrap();
        assert!(body_str.contains("ambient-lighting-skill"));
        assert!(body_str.contains("\"version\":\"1.1.0\""));
        assert!(body_str.contains("\"total\":1"));
        assert!(!body_str.contains("slow-swell"));

        // Invalid kind filter -> 400
        let (st, _) = http_call(addr, "GET", "/api/v1/packages?kind=bogus", &[]);
        assert_eq!(st, 400);

        // 3. Prompts: publish `venue` prompt with structured PromptAttachment -> 201
        let pub_prompt = PromptRecord {
            v: 1,
            kind: "prompt".into(),
            author: person.clone(),
            title: Some("Sunrise Study".into()),
            text: "Create a calm sunrise Pal scene with warm amber washes.".into(),
            tags: Some(vec!["sunrise".into(), "ambient".into()]),
            skills: Some(vec!["@studio/ambient-lighting-skill".into()]),
            packages: Some(vec![pkg_id.clone()]),
            attachment: Some(PromptAttachment {
                release: stmt0_id.clone(),
                manifest: format!("sha256:{}", "2".repeat(64)),
                project: "first-light".into(),
                branch: "main".into(),
                title: Some("First Light".into()),
                slug: Some("first-light".into()),
            }),
            visibility: PromptVisibility::Venue,
            issued: "2026-06-01T00:00:00Z".into(),
        };
        let pub_prompt_bytes = encode_prompt_body(&pub_prompt).unwrap();
        let pub_prompt_sig = hw.sign_sshsig(PROMPT_NAMESPACE, &pub_prompt_bytes, 5);
        let (st, pcreate_body) = http_call(
            addr,
            "POST",
            "/api/v1/prompts",
            &stmt_json(&pub_prompt_bytes, &pub_prompt_sig),
        );
        assert_eq!(st, 201);
        let pcreate_val = parse_json(std::str::from_utf8(&pcreate_body).unwrap()).unwrap();
        let prompt_id = pcreate_val.get("prompt").unwrap().as_str().unwrap().to_owned();
        assert!(pcreate_val.get("record").is_some());
        assert!(pcreate_val.get("statement").is_some());
        assert!(pcreate_val.get("savedAt").and_then(JsonValue::as_str).is_some());

        // Idempotent duplicate publish -> 200 OK with full canonical prompt view
        let (st, pdup_body) = http_call(
            addr,
            "POST",
            "/api/v1/prompts",
            &stmt_json(&pub_prompt_bytes, &pub_prompt_sig),
        );
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&pdup_body).unwrap().contains(&prompt_id));

        // GET /api/v1/prompts/<prompt1:...> returns single prompt view
        let (st, pget_body) = http_call(addr, "GET", &format!("/api/v1/prompts/{prompt_id}"), &[]);
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&pget_body).unwrap().contains("Sunrise Study"));

        // BOTH `private` AND `circle` prompts MUST be refused on public node endpoint with 400!
        for forbidden_vis in [PromptVisibility::Private, PromptVisibility::Circle] {
            let mut non_public = pub_prompt.clone();
            non_public.visibility = forbidden_vis;
            let nb = encode_prompt_body(&non_public).unwrap();
            let ns = hw.sign_sshsig(PROMPT_NAMESPACE, &nb, 6);
            let (st, err_body) = http_call(addr, "POST", "/api/v1/prompts", &stmt_json(&nb, &ns));
            assert_eq!(st, 400, "expected 400 for visibility={forbidden_vis}");
            assert!(std::str::from_utf8(&err_body)
                .unwrap()
                .contains("venue-visibility"));
        }

        // Invalid prompt signature -> 403
        let (st, _) = http_call(
            addr,
            "POST",
            "/api/v1/prompts",
            &stmt_json(b"BAD_PROMPT", &pub_prompt_sig),
        );
        assert_eq!(st, 403);

        // Filter GET /api/v1/prompts?tag=sunrise&author=<person>&q=amber
        let (st, pbody) = http_call(
            addr,
            "GET",
            &format!("/api/v1/prompts?tag=sunrise&author={person}&q=amber"),
            &[],
        );
        assert_eq!(st, 200);
        let pbody_s = std::str::from_utf8(&pbody).unwrap();
        assert!(pbody_s.contains("Sunrise Study"));
        assert!(pbody_s.contains("\"project\":\"first-light\""));
        assert!(pbody_s.contains("\"total\":1"));

        let (st, pbody_none) = http_call(addr, "GET", "/api/v1/prompts?tag=nonexistent", &[]);
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&pbody_none)
            .unwrap()
            .contains("\"prompts\":[]"));

        server.shutdown();

        // 4. Restart NodeServer on same data_dir — packages + prompts MUST persist and re-verify!
        let server2 = NodeServer::bind(cfg).unwrap();
        let addr2 = server2.addr();

        let (st, pkgs_after) = http_call(addr2, "GET", "/api/v1/packages", &[]);
        assert_eq!(st, 200);
        let pkgs_after_s = std::str::from_utf8(&pkgs_after).unwrap();
        assert!(pkgs_after_s.contains("ambient-lighting-skill"));
        assert!(pkgs_after_s.contains("\"historyCount\":2"));
        assert!(pkgs_after_s.contains("slow-swell"));

        // Sequence continuity still enforced after restart!
        let (st, _) = http_call(
            addr2,
            "POST",
            "/api/v1/packages",
            &stmt_json(&pkg1_bytes, &pkg1_sig),
        );
        assert_eq!(st, 409);

        let (st, prompts_after) = http_call(addr2, "GET", "/api/v1/prompts", &[]);
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&prompts_after)
            .unwrap()
            .contains("Sunrise Study"));

        server2.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }
}
