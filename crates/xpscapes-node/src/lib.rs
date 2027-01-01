//! Pillar 5 — Real embeddable & standalone pure-Rust `xpscapes-node@1` HTTP/1.1 server.
//!
//! Built directly on `std::net::TcpListener` with zero external dependencies, strict request size
//! caps, read/write header timeouts, safe path canonicalization, and graceful shutdown.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use xpscapes_protocol::codec::{decode_base64, parse_json, JsonValue};
use xpscapes_protocol::keylog::{verify_log, LogState, SignedKeylogEntry};
use xpscapes_protocol::sha256::{is_valid_sha256_id, sha256, to_hex};
use xpscapes_protocol::vault_envelope::{is_cipher_id, is_envelope_id};
use xpscapes_protocol::venue::{
    is_venue_id, verify_signed_venue_statement, PreviousVenue, SignedVenueStatement, VenueSigner,
    VerifiedVenueStatement,
};

pub const NODE_PROTOCOL: &str = "xpscapes-node@1";
pub const NODE_ENGINE: &str = "xpscapes-node-rs";
pub const DEFAULT_MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
pub const DEFAULT_MAX_VAULT_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_HEADER_TIMEOUT_MS: u64 = 5_000;
const MAX_HEADER_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone)]
pub struct NodeConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub max_body_bytes: usize,
    pub max_vault_bytes: usize,
    pub header_timeout_ms: u64,
    pub require_hardware: bool,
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
            require_hardware: true,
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

struct NodeState {
    config: NodeConfig,
    origin: String,
    node_key: String,
    started_at: Instant,
    identities: BTreeMap<String, LogState>,
    venues: BTreeMap<String, StoredVenue>,
    repos: BTreeMap<String, CatalogRepo>,
    vault_count: usize,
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
        fs::create_dir_all(safe_data_join(&config.data_dir, &["vault"])?)
            .map_err(|e| NodeError(format!("Cannot create vault dir: {e}")))?;
        fs::create_dir_all(safe_data_join(&config.data_dir, &["venues"])?)
            .map_err(|e| NodeError(format!("Cannot create venues dir: {e}")))?;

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

        // Deterministic node key derived from persisted seed or data_dir path.
        let seed_path = safe_data_join(&config.data_dir, &["node-key.hex"])?;
        let node_key = if seed_path.exists() {
            fs::read_to_string(&seed_path)
                .map(|s| s.trim().to_owned())
                .unwrap_or_else(|_| derive_node_key(&url, &config.data_dir))
        } else {
            let nk = derive_node_key(&url, &config.data_dir);
            let _ = fs::write(&seed_path, format!("{nk}\n"));
            nk
        };

        let existing_vault_count = count_files(&safe_data_join(&config.data_dir, &["vault"])?);

        let state = Arc::new(RwLock::new(NodeState {
            config,
            origin: url.clone(),
            node_key,
            started_at: Instant::now(),
            identities: BTreeMap::new(),
            venues: BTreeMap::new(),
            repos: BTreeMap::new(),
            vault_count: existing_vault_count,
        }));

        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_bg = Arc::clone(&shutdown);
        let state_bg = Arc::clone(&state);

        let accept_handle = thread::spawn(move || {
            while !shutdown_bg.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _peer)) => {
                        let st = Arc::clone(&state_bg);
                        thread::spawn(move || {
                            let _ = handle_connection(stream, st);
                        });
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
        });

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
        // Nudge listener if needed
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
                Component::Normal(p) => out.push(p),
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

fn parse_vault_digest(id: &str) -> Result<(&str, &str), (u16, String)> {
    if is_cipher_id(id) {
        Ok(("cipher1", &id["cipher1:".len()..]))
    } else if is_envelope_id(id) {
        Ok(("env1", &id["env1:".len()..]))
    } else if is_valid_sha256_id(id) {
        Ok(("sha256", &id["sha256:".len()..]))
    } else {
        Err((
            400,
            "Vault digest must be cipher1:<64 hex>, env1:<64 hex>, or sha256:<64 hex>.".into(),
        ))
    }
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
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
        409 => "Conflict",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    }
}

fn handle_connection(stream: TcpStream, state: Arc<RwLock<NodeState>>) -> std::io::Result<()> {
    let (timeout, max_body, max_vault) = {
        let st = state.read().unwrap();
        (
            Duration::from_millis(st.config.header_timeout_ms),
            st.config.max_body_bytes,
            st.config.max_vault_bytes,
        )
    };
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;

    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);

    let resp = match read_http_request(&mut reader, max_body, max_vault) {
        Ok(Some(req)) => route_request(&req, &state),
        Ok(None) => return Ok(()),
        Err((status, msg)) => HttpResponse::error(status, &msg),
    };

    write_http_response(&mut writer, &resp)
}

fn read_http_request(
    reader: &mut BufReader<TcpStream>,
    max_body: usize,
    max_vault: usize,
) -> Result<Option<HttpRequest>, (u16, String)> {
    let mut request_line = String::new();
    let n = reader
        .read_line(&mut request_line)
        .map_err(|_| (400, "Failed to read HTTP request line.".into()))?;
    if n == 0 {
        return Ok(None);
    }
    if request_line.len() > 4096 {
        return Err((413, "Request line too long.".into()));
    }
    let parts: Vec<&str> = request_line.trim_end_matches(['\r', '\n']).split(' ').collect();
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
    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .map_err(|_| (400, "Failed to read HTTP headers.".into()))?;
        if read == 0 {
            return Err((400, "Unexpected EOF while reading headers.".into()));
        }
        total_hdr += read;
        if total_hdr > MAX_HEADER_BYTES {
            return Err((413, "HTTP headers exceed limit.".into()));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| (400, "Invalid Content-Length header.".into()))?;
            }
        }
    }

    let limit = if method == "PUT" && path.starts_with("/api/v1/vault/") {
        max_vault
    } else {
        max_body
    };
    if content_length > limit {
        return Err((413, format!("Request body exceeds {limit} bytes.")));
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader
            .read_exact(&mut body)
            .map_err(|_| (400, "Incomplete HTTP request body.".into()))?;
    }

    Ok(Some(HttpRequest {
        method,
        path,
        query,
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
        _ => {
            if let Some(rest) = req.path.strip_prefix("/api/v1/venues/") {
                if let Some(raw_id) = rest.strip_suffix("/history") {
                    if req.method == "GET" {
                        return match decode_percent(raw_id) {
                            Ok(id) => handle_venue_history(&id, state),
                            Err((s, m)) => HttpResponse::error(s, &m),
                        };
                    }
                }
            }
            if let Some(raw_digest) = req.path.strip_prefix("/api/v1/vault/") {
                let digest = match decode_percent(raw_digest) {
                    Ok(d) => d,
                    Err((s, m)) => return HttpResponse::error(s, &m),
                };
                return match req.method.as_str() {
                    "GET" => handle_vault_get(&digest, state),
                    "PUT" => handle_vault_put(&digest, &req.body, state),
                    _ => HttpResponse::error(405, "Method not allowed for vault object."),
                };
            }
            let _ = &req.query;
            HttpResponse::error(404, "Not found.")
        }
    }
}

fn capabilities_json() -> &'static str {
    "[\"catalog\",\"curated-venues\",\"vault-cas\",\"identities-keylog2\",\"offline-verify\"]"
}

fn handle_health(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let st = state.read().unwrap();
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
    let st = state.read().unwrap();
    let uptime = st.started_at.elapsed().as_secs();
    HttpResponse::json(
        200,
        format!(
            "{{\"protocol\":\"{NODE_PROTOCOL}\",\"engine\":\"{NODE_ENGINE}\",\"version\":\"{}\",\"origin\":\"{}\",\"nodeKey\":\"{}\",\"uptimeSeconds\":{uptime},\"capabilities\":{},\"limits\":{{\"maxBodyBytes\":{},\"maxVaultBytes\":{}}}}}",
            env!("CARGO_PKG_VERSION"),
            escape_json(&st.origin),
            escape_json(&st.node_key),
            capabilities_json(),
            st.config.max_body_bytes,
            st.config.max_vault_bytes,
        ),
    )
}

fn handle_catalog(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let st = state.read().unwrap();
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
            "{{\"protocol\":\"{NODE_PROTOCOL}\",\"engine\":\"rust\",\"origin\":\"{}\",\"repos\":{repos_json},\"counts\":{{\"repos\":{},\"identities\":{},\"venues\":{},\"vaultObjects\":{}}}}}",
            escape_json(&st.origin),
            st.repos.len(),
            st.identities.len(),
            st.venues.len(),
            st.vault_count,
        ),
    )
}

fn handle_identities_list(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let st = state.read().unwrap();
    let mut arr = String::from("[");
    for (i, log) in st.identities.values().enumerate() {
        if i > 0 {
            arr.push(',');
        }
        arr.push_str(&format!(
            "{{\"person\":\"{}\",\"head\":\"{}\",\"entries\":{}}}",
            escape_json(&log.person),
            escape_json(&log.head),
            log.entries.len()
        ));
    }
    arr.push(']');
    HttpResponse::json(200, format!("{{\"identities\":{arr}}}"))
}

fn handle_identity_register(body: &[u8], state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let Ok(text) = std::str::from_utf8(body) else {
        return HttpResponse::error(400, "Identity payload must be UTF-8 JSON.");
    };
    let val = match parse_json(text) {
        Ok(v) => v,
        Err(e) => return HttpResponse::error(400, &format!("Invalid JSON: {e}")),
    };
    let raw_log = match val.get("log").or(Some(&val)).and_then(JsonValue::as_array) {
        Some(a) if !a.is_empty() => a,
        _ => return HttpResponse::error(400, "Expected non-empty key log array."),
    };
    let mut entries = Vec::with_capacity(raw_log.len());
    for item in raw_log {
        let Some(b64) = item.get("bytes").and_then(JsonValue::as_str) else {
            return HttpResponse::error(400, "Key log entry missing bytes.");
        };
        let Some(sigs) = item.get("signatures").and_then(JsonValue::as_array) else {
            return HttpResponse::error(400, "Key log entry missing signatures.");
        };
        let Ok(bytes) = decode_base64(b64) else {
            return HttpResponse::error(400, "Invalid base64 in key log entry.");
        };
        let mut signatures = Vec::with_capacity(sigs.len());
        for s in sigs {
            let Some(ss) = s.as_str() else {
                return HttpResponse::error(400, "Signature must be a string.");
            };
            signatures.push(ss.to_owned());
        }
        entries.push(SignedKeylogEntry { bytes, signatures });
    }
    let verified = match verify_log(&entries) {
        Ok(v) => v,
        Err(reason) => return HttpResponse::error(403, &format!("Invalid key log: {reason}")),
    };
    let person = verified.person.clone();
    let head = verified.head.clone();
    let count = verified.entries.len();
    state.write().unwrap().identities.insert(person.clone(), verified);
    HttpResponse::json(
        201,
        format!(
            "{{\"person\":\"{}\",\"head\":\"{}\",\"entries\":{count}}}",
            escape_json(&person),
            escape_json(&head)
        ),
    )
}

fn handle_venues_list(state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let st = state.read().unwrap();
    let mut arr = String::from("[");
    for (i, stored) in st.venues.values().enumerate() {
        if i > 0 {
            arr.push(',');
        }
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

    let now_ms = now_unix_ms();
    let mut st = state.write().unwrap();
    let require_hw = st.config.require_hardware;

    // First run verify-before-parse with no previous hint to verify signature & extract venue ID.
    let pre = verify_signed_venue_statement(&stmt, None, now_ms, require_hw, |curator| {
        st.identities.get(curator).cloned()
    });
    let verified = match pre {
        Ok(v) => {
            if let Some(existing) = st.venues.get(&v.record.venue) {
                let prev = PreviousVenue {
                    id: existing.tip.id.clone(),
                    sequence: existing.tip.record.body.sequence,
                    curator: existing.tip.record.body.curator.clone(),
                };
                match verify_signed_venue_statement(
                    &stmt,
                    Some(&prev),
                    now_ms,
                    require_hw,
                    |curator| st.identities.get(curator).cloned(),
                ) {
                    Ok(v2) => v2,
                    Err(e) => return HttpResponse::error(e.http_status(), e.message()),
                }
            } else {
                v
            }
        }
        Err(e) if e.http_status() == 409 => {
            // Sequence > 0: check against existing venue tip after signature was already verified.
            let Ok(raw_bytes) = decode_base64(&stmt.record_bytes_base64) else {
                return HttpResponse::error(400, "Invalid base64.");
            };
            let Ok(rec) = xpscapes_protocol::venue::decode_venue_record(&raw_bytes, now_ms) else {
                return HttpResponse::error(400, "Invalid venue record.");
            };
            let Some(existing) = st.venues.get(&rec.venue) else {
                return HttpResponse::error(e.http_status(), e.message());
            };
            let prev = PreviousVenue {
                id: existing.tip.id.clone(),
                sequence: existing.tip.record.body.sequence,
                curator: existing.tip.record.body.curator.clone(),
            };
            match verify_signed_venue_statement(
                &stmt,
                Some(&prev),
                now_ms,
                require_hw,
                |curator| st.identities.get(curator).cloned(),
            ) {
                Ok(v2) => v2,
                Err(e2) => return HttpResponse::error(e2.http_status(), e2.message()),
            }
        }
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
    let history_count = entry.history.len();

    HttpResponse::json(
        201,
        format!(
            "{{\"id\":\"{}\",\"venue\":\"{}\",\"historyCount\":{history_count}}}",
            escape_json(&stmt_id),
            escape_json(&venue_id)
        ),
    )
}

fn handle_venue_history(venue_id: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    if !is_venue_id(venue_id) {
        return HttpResponse::error(400, "Invalid venue ID (expected venue1:<64 hex>).");
    }
    let st = state.read().unwrap();
    let Some(stored) = st.venues.get(venue_id) else {
        return HttpResponse::error(404, "Venue history is not available.");
    };
    let mut arr = String::from("[");
    for (i, issue) in stored.history.iter().enumerate() {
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

fn vault_file_path(data_dir: &Path, prefix: &str, hex: &str) -> Result<PathBuf, (u16, String)> {
    let fname = format!("{prefix}_{hex}.bin");
    safe_data_join(data_dir, &["vault", &fname]).map_err(|e| (400, e.0))
}

fn handle_vault_get(digest: &str, state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let (prefix, hex) = match parse_vault_digest(digest) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let path = {
        let st = state.read().unwrap();
        match vault_file_path(&st.config.data_dir, prefix, hex) {
            Ok(p) => p,
            Err((s, m)) => return HttpResponse::error(s, &m),
        }
    };
    match fs::read(&path) {
        Ok(bytes) => {
            // Defense in depth: re-verify stored bytes match requested SHA-256 digest.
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

fn handle_vault_put(digest: &str, body: &[u8], state: &Arc<RwLock<NodeState>>) -> HttpResponse {
    let (prefix, expected_hex) = match parse_vault_digest(digest) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let actual_hex = to_hex(&sha256(body));
    if actual_hex != expected_hex {
        return HttpResponse::error(
            400,
            &format!(
                "Vault object digest mismatch: expected {expected_hex}, got {actual_hex}."
            ),
        );
    }

    let mut st = state.write().unwrap();
    if body.len() > st.config.max_vault_bytes {
        return HttpResponse::error(413, "Vault object exceeds maximum size.");
    }
    let path = match vault_file_path(&st.config.data_dir, prefix, expected_hex) {
        Ok(p) => p,
        Err((s, m)) => return HttpResponse::error(s, &m),
    };
    let existed = path.exists();
    if !existed {
        if let Err(e) = fs::write(&path, body) {
            return HttpResponse::error(500, &format!("Failed to write vault object: {e}"));
        }
        st.vault_count += 1;
    }
    let status = if existed { 200 } else { 201 };
    HttpResponse::json(
        status,
        format!(
            "{{\"status\":{status},\"id\":\"{}\",\"bytes\":{}}}",
            escape_json(digest),
            body.len()
        ),
    )
}

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use xpscapes_protocol::codec::encode_base64;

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

    fn http_call(addr: SocketAddr, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
        let mut stream = TcpStream::connect(addr).unwrap();
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(req.as_bytes()).unwrap();
        if !body.is_empty() {
            stream.write_all(body).unwrap();
        }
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

    #[test]
    fn boots_ephemeral_server_and_serves_all_core_endpoints() {
        let dir = temp_node_dir("full");
        let mut cfg = NodeConfig::local(&dir);
        cfg.max_vault_bytes = 4096;
        let server = NodeServer::bind(cfg).unwrap();
        let addr = server.addr();

        // 1. Health & Info & Catalog
        let (st, body) = http_call(addr, "GET", "/api/v1/health", &[]);
        assert_eq!(st, 200);
        let h_str = std::str::from_utf8(&body).unwrap();
        assert!(h_str.contains("\"protocol\":\"xpscapes-node@1\""));
        assert!(h_str.contains("\"engine\":\"rust\""));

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

        // 2. Ciphertext CAS PUT & GET + tampered-digest rejection + size cap
        let cipher_bytes = b"XPV1_opaque_ciphertext_payload_test_bytes";
        let digest = format!("cipher1:{}", to_hex(&sha256(cipher_bytes)));
        let (st, _) = http_call(addr, "PUT", &format!("/api/v1/vault/{digest}"), cipher_bytes);
        assert_eq!(st, 201);

        let (st, fetched) = http_call(addr, "GET", &format!("/api/v1/vault/{digest}"), &[]);
        assert_eq!(st, 200);
        assert_eq!(fetched.as_slice(), cipher_bytes);

        // Tampered digest MUST be rejected with 400!
        let (st, _) = http_call(
            addr,
            "PUT",
            &format!("/api/v1/vault/{digest}"),
            b"TAMPERED_BYTES",
        );
        assert_eq!(st, 400);

        // Oversized vault PUT MUST be rejected with 413!
        let big = vec![0x41u8; 5000];
        let big_digest = format!("cipher1:{}", to_hex(&sha256(&big)));
        let (st, _) = http_call(addr, "PUT", &format!("/api/v1/vault/{big_digest}"), &big);
        assert_eq!(st, 413);

        // 3. Venue endpoint: invalid/forged signature MUST be rejected with 403 (verify-before-parse)!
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

        let (st, body) = http_call(addr, "GET", "/api/v1/venues", &[]);
        assert_eq!(st, 200);
        assert!(std::str::from_utf8(&body).unwrap().contains("\"venues\":[]"));

        let missing_venue = format!("venue1:{}", "9".repeat(64));
        let (st, _) = http_call(
            addr,
            "GET",
            &format!("/api/v1/venues/{missing_venue}/history"),
            &[],
        );
        assert_eq!(st, 404);

        server.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }
}
