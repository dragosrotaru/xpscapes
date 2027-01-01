//! Pillar 4 — Local-first identity verification, contacts, curated venues, and encrypted Scape index.
//!
//! Reads and validates `~/.xpscapes` (`identity/config.json`, `identity/keylog.json`) using
//! `xpscapes-protocol` keylog verification (fail-closed on tampered keylogs, zero secret leakage),
//! and persists contacts, venue subscriptions, and ciphertext index records atomically with `0600`
//! permissions on Unix.

use std::env;
use std::fmt;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use xpscapes_protocol::codec::{decode_base64, parse_json, JsonValue};
use xpscapes_protocol::keylog::{verify_log, LogState, SignedKeylogEntry};
use xpscapes_protocol::sha256::{is_valid_keylog_id, is_valid_sha256_id};
use xpscapes_protocol::vault_envelope::{is_cipher_id, is_envelope_id};
use xpscapes_protocol::venue::is_venue_id;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultError(pub String);

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for VaultError {}

/// Resolves `$XPSCAPES_HOME` or `~/.xpscapes` (Contract 1).
pub fn resolve_xps_home(override_dir: Option<&Path>) -> Result<PathBuf, VaultError> {
    if let Some(p) = override_dir {
        return Ok(p.to_path_buf());
    }
    if let Ok(env_home) = env::var("XPSCAPES_HOME") {
        if !env_home.trim().is_empty() {
            return Ok(PathBuf::from(env_home));
        }
    }
    let home = env::var("HOME")
        .or_else(|_| env::var("USERPROFILE"))
        .map_err(|_| VaultError("Cannot determine home directory for ~/.xpscapes.".into()))?;
    Ok(PathBuf::from(home).join(".xpscapes"))
}

/// Rejects any symlink at `path` or any existing component below `root`.
fn reject_symlinks_under(root: &Path, target: &Path) -> Result<(), VaultError> {
    if let Ok(meta) = fs::symlink_metadata(root) {
        if meta.file_type().is_symlink() {
            return Err(VaultError("Vault home directory must not be a symlink.".into()));
        }
    }
    let rel = target
        .strip_prefix(root)
        .map_err(|_| VaultError("Path escapes local vault home.".into()))?;
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        match comp {
            Component::Normal(part) => {
                cur.push(part);
                if let Ok(meta) = fs::symlink_metadata(&cur) {
                    if meta.file_type().is_symlink() {
                        return Err(VaultError(format!(
                            "Refusing symlink inside local vault: {}",
                            cur.display()
                        )));
                    }
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(VaultError("Path escapes local vault home.".into()));
            }
        }
    }
    Ok(())
}

/// Safely joins relative segments inside `root`, rejecting `..`, absolute segments, NUL bytes,
/// and any symlink component under `root`.
pub fn safe_vault_join(root: &Path, segments: &[&str]) -> Result<PathBuf, VaultError> {
    let mut current = root.to_path_buf();
    for seg in segments {
        if seg.is_empty() || seg.contains('\0') || seg.contains('\\') {
            return Err(VaultError("Invalid path segment for local vault.".into()));
        }
        let p = Path::new(seg);
        for comp in p.components() {
            match comp {
                Component::Normal(part) => current.push(part),
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(VaultError("Path escapes local vault home.".into()));
                }
            }
        }
    }
    if !current.starts_with(root) {
        return Err(VaultError("Path escapes local vault home.".into()));
    }
    reject_symlinks_under(root, &current)?;
    Ok(current)
}

/// Ensures a private directory exists with strict `0700` permissions on Unix and no symlink traversal.
pub fn ensure_private_dir(dir: &Path) -> Result<(), VaultError> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(VaultError(format!(
                "Refusing symlink directory: {}",
                dir.display()
            )));
        }
    }
    fs::create_dir_all(dir)
        .map_err(|e| VaultError(format!("Cannot create directory {}: {e}", dir.display())))?;
    let meta = fs::symlink_metadata(dir)
        .map_err(|e| VaultError(format!("Cannot stat directory {}: {e}", dir.display())))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(VaultError(format!(
            "Target is not a real directory: {}",
            dir.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| VaultError(format!("Cannot chmod 0700 {}: {e}", dir.display())))?;
    }
    Ok(())
}

/// Atomically writes bytes with strict `0600` permissions on Unix inside `0700` parent directories.
pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), VaultError> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(VaultError(format!(
                "Refusing to overwrite symlink: {}",
                path.display()
            )));
        }
    }
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| VaultError("Invalid target file name.".into()))?;
    let tmp = path.with_file_name(format!(".{file_name}.tmp.{pid}.{seq}"));

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| VaultError(format!("Cannot create temp file: {e}")))?;
        if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
            let _ = fs::remove_file(&tmp);
            return Err(VaultError(format!("Cannot write temp file: {e}")));
        }
        if let Err(e) = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp);
            return Err(VaultError(format!("Cannot chmod 0600 temp file: {e}")));
        }
    }

    #[cfg(not(unix))]
    {
        if let Err(e) = fs::write(&tmp, bytes) {
            let _ = fs::remove_file(&tmp);
            return Err(VaultError(format!("Cannot write temp file: {e}")));
        }
    }

    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(VaultError(format!(
            "Cannot atomically move {} into place: {e}",
            path.display()
        )));
    }
    Ok(())
}

/// Public-safe summary of `identity/config.json` (never reads or exposes private key files).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityConfig {
    pub person: String,
    pub label: String,
    pub nodes: Vec<String>,
    pub has_primary_key_path: bool,
    pub has_backup_key_path: bool,
    pub has_pq_key_path: bool,
}

/// Result of reading and cryptographically verifying local `~/.xpscapes/identity/`.
#[derive(Debug, Clone)]
pub struct IdentityStatus {
    pub home_dir: PathBuf,
    pub initialized: bool,
    pub config: Option<IdentityConfig>,
    pub verified_log: Option<LogState>,
}

/// Parses `identity/keylog.json` wire entries (`[{ "bytes": "<b64>", "signatures": [...] }]`).
pub fn parse_keylog_json(json_text: &str) -> Result<Vec<SignedKeylogEntry>, VaultError> {
    let val = parse_json(json_text)
        .map_err(|e| VaultError(format!("Malformed identity/keylog.json: {e}")))?;
    let JsonValue::Array(items) = val else {
        return Err(VaultError("identity/keylog.json must be a JSON array.".into()));
    };
    if items.is_empty() {
        return Err(VaultError("A key log needs a first entry.".into()));
    }
    let mut entries = Vec::with_capacity(items.len());
    for item in items {
        let Some(bytes_b64) = item.get("bytes").and_then(JsonValue::as_str) else {
            return Err(VaultError("Key log entry missing base64 bytes.".into()));
        };
        let Some(sigs_arr) = item.get("signatures").and_then(JsonValue::as_array) else {
            return Err(VaultError("Key log entry missing signatures array.".into()));
        };
        let bytes = decode_base64(bytes_b64)
            .map_err(|e| VaultError(format!("Invalid base64 in keylog.json: {e}")))?;
        let mut signatures = Vec::with_capacity(sigs_arr.len());
        for s in sigs_arr {
            let Some(sig_str) = s.as_str() else {
                return Err(VaultError("Key log signature must be a string.".into()));
            };
            signatures.push(sig_str.to_owned());
        }
        entries.push(SignedKeylogEntry { bytes, signatures });
    }
    Ok(entries)
}

/// Reads and cryptographically verifies `identity/config.json` and `identity/keylog.json`.
/// Fail-closed on tampered or inconsistent keylogs; never reads or exposes secret key material.
pub fn load_and_verify_identity(home_dir: &Path) -> Result<IdentityStatus, VaultError> {
    let config_path = safe_vault_join(home_dir, &["identity", "config.json"])?;
    let keylog_path = safe_vault_join(home_dir, &["identity", "keylog.json"])?;

    let config = if config_path.exists() {
        let raw = fs::read_to_string(&config_path)
            .map_err(|e| VaultError(format!("Cannot read identity/config.json: {e}")))?;
        let val = parse_json(&raw)
            .map_err(|e| VaultError(format!("Malformed identity/config.json: {e}")))?;
        let person = val
            .get("person")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("identity/config.json missing person ID.".into()))?;
        if !is_valid_keylog_id(person) {
            return Err(VaultError(
                "identity/config.json person must be keylog1:<64 hex>.".into(),
            ));
        }
        let label = val
            .get("label")
            .and_then(JsonValue::as_str)
            .unwrap_or("me")
            .to_owned();
        let nodes = val
            .get("nodes")
            .and_then(JsonValue::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        Some(IdentityConfig {
            person: person.to_owned(),
            label,
            nodes,
            has_primary_key_path: val
                .get("primaryKeyPath")
                .and_then(JsonValue::as_str)
                .is_some_and(|s| !s.is_empty()),
            has_backup_key_path: val
                .get("backupKeyPath")
                .and_then(JsonValue::as_str)
                .is_some_and(|s| !s.is_empty()),
            has_pq_key_path: val
                .get("pqKeyPath")
                .and_then(JsonValue::as_str)
                .is_some_and(|s| !s.is_empty()),
        })
    } else {
        None
    };

    let verified_log = if keylog_path.exists() {
        let raw = fs::read_to_string(&keylog_path)
            .map_err(|e| VaultError(format!("Cannot read identity/keylog.json: {e}")))?;
        let entries = parse_keylog_json(&raw)?;
        let state = verify_log(&entries)
            .map_err(|reason| VaultError(format!("Local keylog.json failed verification: {reason}")))?;
        if let Some(cfg) = &config {
            if cfg.person != state.person {
                return Err(VaultError(format!(
                    "identity/config.json person ({}) does not match verified keylog.json ({}).",
                    cfg.person, state.person
                )));
            }
        }
        Some(state)
    } else {
        None
    };

    let initialized = config.is_some() || verified_log.is_some();
    Ok(IdentityStatus {
        home_dir: home_dir.to_path_buf(),
        initialized,
        config,
        verified_log,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Visibility {
    Private,
    Shared,
    Public,
}

impl Visibility {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Private => "private",
            Self::Shared => "shared",
            Self::Public => "public",
        }
    }

    pub fn parse(s: &str) -> Result<Self, VaultError> {
        match s {
            "private" => Ok(Self::Private),
            "shared" => Ok(Self::Shared),
            "public" => Ok(Self::Public),
            _ => Err(VaultError(format!("Unknown Scape visibility: {s}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContactRecord {
    pub person: String,
    pub label: String,
    pub head: String,
    pub added_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VenueSubscription {
    pub venue_id: String,
    pub curator: String,
    pub title: String,
    pub node_url: String,
    pub last_sequence: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScapeIndexRecord {
    pub id: String,
    pub title: String,
    pub visibility: Visibility,
    pub manifest_id: String,
    pub ciphertext_id: Option<String>,
    pub envelope_id: Option<String>,
    pub updated_at: String,
}

/// Local-first Vault store managing contacts, curated venues, and private/shared/public Scape index.
#[derive(Debug, Clone)]
pub struct VaultStore {
    root: PathBuf,
    contacts: Vec<ContactRecord>,
    venues: Vec<VenueSubscription>,
    scapes: Vec<ScapeIndexRecord>,
}

impl VaultStore {
    pub fn open(home_dir: &Path) -> Result<Self, VaultError> {
        ensure_private_dir(home_dir)?;
        let contacts = load_contacts(&safe_vault_join(home_dir, &["vault", "contacts.json"])?)?;
        let venues = load_venues(&safe_vault_join(home_dir, &["vault", "venues.json"])?)?;
        let scapes = load_scapes(&safe_vault_join(home_dir, &["vault", "scapes-index.json"])?)?;
        Ok(Self {
            root: home_dir.to_path_buf(),
            contacts,
            venues,
            scapes,
        })
    }

    pub fn home_dir(&self) -> &Path {
        &self.root
    }

    pub fn identity_status(&self) -> Result<IdentityStatus, VaultError> {
        load_and_verify_identity(&self.root)
    }

    pub fn list_contacts(&self) -> &[ContactRecord] {
        &self.contacts
    }

    pub fn add_contact(&mut self, record: ContactRecord) -> Result<(), VaultError> {
        if !is_valid_keylog_id(&record.person) || !is_valid_keylog_id(&record.head) {
            return Err(VaultError(
                "Contact person and head must be valid keylog1:<64 hex> IDs.".into(),
            ));
        }
        if record.label.trim().is_empty() {
            return Err(VaultError("Contact label cannot be empty.".into()));
        }
        if let Some(existing) = self
            .contacts
            .iter_mut()
            .find(|c| c.person == record.person)
        {
            *existing = record;
        } else {
            self.contacts.push(record);
        }
        self.save_contacts()
    }

    pub fn remove_contact(&mut self, person: &str) -> Result<bool, VaultError> {
        let before = self.contacts.len();
        self.contacts.retain(|c| c.person != person);
        if self.contacts.len() != before {
            self.save_contacts()?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub fn list_venues(&self) -> &[VenueSubscription] {
        &self.venues
    }

    pub fn subscribe_venue(&mut self, sub: VenueSubscription) -> Result<(), VaultError> {
        if !is_venue_id(&sub.venue_id) {
            return Err(VaultError("venue_id must be venue1:<64 hex>.".into()));
        }
        if !is_valid_keylog_id(&sub.curator) {
            return Err(VaultError("curator must be keylog1:<64 hex>.".into()));
        }
        if let Some(existing) = self
            .venues
            .iter_mut()
            .find(|v| v.venue_id == sub.venue_id)
        {
            *existing = sub;
        } else {
            self.venues.push(sub);
        }
        self.save_venues()
    }

    pub fn list_scapes(&self) -> &[ScapeIndexRecord] {
        &self.scapes
    }

    pub fn upsert_scape(&mut self, rec: ScapeIndexRecord) -> Result<(), VaultError> {
        if rec.id.trim().is_empty() || rec.title.trim().is_empty() {
            return Err(VaultError("Scape record requires non-empty id and title.".into()));
        }
        if !is_valid_sha256_id(&rec.manifest_id) {
            return Err(VaultError(
                "Scape manifest_id must be sha256:<64 hex>.".into(),
            ));
        }
        if let Some(cid) = &rec.ciphertext_id {
            if !is_cipher_id(cid) {
                return Err(VaultError(
                    "Scape ciphertext_id must be cipher1:<64 hex>.".into(),
                ));
            }
        }
        if let Some(eid) = &rec.envelope_id {
            if !is_envelope_id(eid) {
                return Err(VaultError(
                    "Scape envelope_id must be env1:<64 hex>.".into(),
                ));
            }
        }
        if matches!(rec.visibility, Visibility::Private | Visibility::Shared)
            && (rec.ciphertext_id.is_none() || rec.envelope_id.is_none())
        {
            return Err(VaultError(
                "Private or shared Scape index records must bind cipher1: and env1: IDs.".into(),
            ));
        }
        if let Some(existing) = self.scapes.iter_mut().find(|s| s.id == rec.id) {
            *existing = rec;
        } else {
            self.scapes.push(rec);
        }
        self.save_scapes()
    }

    fn save_contacts(&self) -> Result<(), VaultError> {
        let path = safe_vault_join(&self.root, &["vault", "contacts.json"])?;
        let mut out = String::from("[\n");
        for (i, c) in self.contacts.iter().enumerate() {
            if i > 0 {
                out.push_str(",\n");
            }
            out.push_str(&format!(
                "  {{\"person\":\"{}\",\"label\":\"{}\",\"head\":\"{}\",\"added_at\":\"{}\"}}",
                escape_json(&c.person),
                escape_json(&c.label),
                escape_json(&c.head),
                escape_json(&c.added_at),
            ));
        }
        out.push_str("\n]\n");
        write_private_atomic(&path, out.as_bytes())
    }

    fn save_venues(&self) -> Result<(), VaultError> {
        let path = safe_vault_join(&self.root, &["vault", "venues.json"])?;
        let mut out = String::from("[\n");
        for (i, v) in self.venues.iter().enumerate() {
            if i > 0 {
                out.push_str(",\n");
            }
            out.push_str(&format!(
                "  {{\"venue_id\":\"{}\",\"curator\":\"{}\",\"title\":\"{}\",\"node_url\":\"{}\",\"last_sequence\":{}}}",
                escape_json(&v.venue_id),
                escape_json(&v.curator),
                escape_json(&v.title),
                escape_json(&v.node_url),
                v.last_sequence,
            ));
        }
        out.push_str("\n]\n");
        write_private_atomic(&path, out.as_bytes())
    }

    fn save_scapes(&self) -> Result<(), VaultError> {
        let path = safe_vault_join(&self.root, &["vault", "scapes-index.json"])?;
        let mut out = String::from("[\n");
        for (i, s) in self.scapes.iter().enumerate() {
            if i > 0 {
                out.push_str(",\n");
            }
            let cid = match &s.ciphertext_id {
                Some(c) => format!("\"{}\"", escape_json(c)),
                None => "null".into(),
            };
            let eid = match &s.envelope_id {
                Some(e) => format!("\"{}\"", escape_json(e)),
                None => "null".into(),
            };
            out.push_str(&format!(
                "  {{\"id\":\"{}\",\"title\":\"{}\",\"visibility\":\"{}\",\"manifest_id\":\"{}\",\"ciphertext_id\":{},\"envelope_id\":{},\"updated_at\":\"{}\"}}",
                escape_json(&s.id),
                escape_json(&s.title),
                s.visibility.as_str(),
                escape_json(&s.manifest_id),
                cid,
                eid,
                escape_json(&s.updated_at),
            ));
        }
        out.push_str("\n]\n");
        write_private_atomic(&path, out.as_bytes())
    }
}

fn load_contacts(path: &Path) -> Result<Vec<ContactRecord>, VaultError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| VaultError(format!("Cannot read contacts.json: {e}")))?;
    let val = parse_json(&raw).map_err(|e| VaultError(format!("Malformed contacts.json: {e}")))?;
    let JsonValue::Array(items) = val else {
        return Err(VaultError("contacts.json must be an array.".into()));
    };
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let person = it
            .get("person")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Contact missing person.".into()))?
            .to_owned();
        let head = it
            .get("head")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Contact missing head.".into()))?
            .to_owned();
        let label = it
            .get("label")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Contact missing label.".into()))?
            .to_owned();
        if !is_valid_keylog_id(&person) || !is_valid_keylog_id(&head) || label.trim().is_empty() {
            return Err(VaultError("contacts.json contains an invalid contact record.".into()));
        }
        out.push(ContactRecord {
            person,
            label,
            head,
            added_at: it
                .get("added_at")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_owned(),
        });
    }
    Ok(out)
}

fn load_venues(path: &Path) -> Result<Vec<VenueSubscription>, VaultError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw =
        fs::read_to_string(path).map_err(|e| VaultError(format!("Cannot read venues.json: {e}")))?;
    let val = parse_json(&raw).map_err(|e| VaultError(format!("Malformed venues.json: {e}")))?;
    let JsonValue::Array(items) = val else {
        return Err(VaultError("venues.json must be an array.".into()));
    };
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let venue_id = it
            .get("venue_id")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Venue subscription missing venue_id.".into()))?
            .to_owned();
        let curator = it
            .get("curator")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Venue subscription missing curator.".into()))?
            .to_owned();
        if !is_venue_id(&venue_id) || !is_valid_keylog_id(&curator) {
            return Err(VaultError("venues.json contains an invalid venue subscription.".into()));
        }
        out.push(VenueSubscription {
            venue_id,
            curator,
            title: it
                .get("title")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_owned(),
            node_url: it
                .get("node_url")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_owned(),
            last_sequence: it
                .get("last_sequence")
                .and_then(JsonValue::as_f64)
                .unwrap_or(0.0) as i64,
        });
    }
    Ok(out)
}

fn load_scapes(path: &Path) -> Result<Vec<ScapeIndexRecord>, VaultError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| VaultError(format!("Cannot read scapes-index.json: {e}")))?;
    let val =
        parse_json(&raw).map_err(|e| VaultError(format!("Malformed scapes-index.json: {e}")))?;
    let JsonValue::Array(items) = val else {
        return Err(VaultError("scapes-index.json must be an array.".into()));
    };
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let vis_str = it
            .get("visibility")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Scape record missing visibility.".into()))?;
        let visibility = Visibility::parse(vis_str)?;
        let id = it
            .get("id")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Scape record missing id.".into()))?
            .to_owned();
        let title = it
            .get("title")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Scape record missing title.".into()))?
            .to_owned();
        let manifest_id = it
            .get("manifest_id")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| VaultError("Scape record missing manifest_id.".into()))?
            .to_owned();
        let ciphertext_id = it
            .get("ciphertext_id")
            .and_then(JsonValue::as_str)
            .map(str::to_owned);
        let envelope_id = it
            .get("envelope_id")
            .and_then(JsonValue::as_str)
            .map(str::to_owned);
        if id.trim().is_empty()
            || title.trim().is_empty()
            || !is_valid_sha256_id(&manifest_id)
            || ciphertext_id.as_deref().is_some_and(|c| !is_cipher_id(c))
            || envelope_id.as_deref().is_some_and(|e| !is_envelope_id(e))
            || (matches!(visibility, Visibility::Private | Visibility::Shared)
                && (ciphertext_id.is_none() || envelope_id.is_none()))
        {
            return Err(VaultError("scapes-index.json contains an invalid record.".into()));
        }
        out.push(ScapeIndexRecord {
            id,
            title,
            visibility,
            manifest_id,
            ciphertext_id,
            envelope_id,
            updated_at: it
                .get("updated_at")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .to_owned(),
        });
    }
    Ok(out)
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

    fn temp_vault_dir(tag: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "xpscapes-vault-test-{}-{}-{}",
            tag,
            std::process::id(),
            TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn persists_contacts_venues_and_scapes_with_0600_mode() {
        let dir = temp_vault_dir("store");
        let mut store = VaultStore::open(&dir).unwrap();

        let person = format!("keylog1:{}", "1".repeat(64));
        let head = format!("keylog1:{}", "2".repeat(64));
        store
            .add_contact(ContactRecord {
                person: person.clone(),
                label: "Alice".into(),
                head: head.clone(),
                added_at: "2026-06-01T00:00:00Z".into(),
            })
            .unwrap();

        let venue_id = format!("venue1:{}", "3".repeat(64));
        store
            .subscribe_venue(VenueSubscription {
                venue_id: venue_id.clone(),
                curator: person.clone(),
                title: "Official Venue".into(),
                node_url: "https://ulysses.xpscapes.net".into(),
                last_sequence: 0,
            })
            .unwrap();

        store
            .upsert_scape(ScapeIndexRecord {
                id: "first-light-private".into(),
                title: "First Light (Draft)".into(),
                visibility: Visibility::Private,
                manifest_id: format!("sha256:{}", "4".repeat(64)),
                ciphertext_id: Some(format!("cipher1:{}", "5".repeat(64))),
                envelope_id: Some(format!("env1:{}", "6".repeat(64))),
                updated_at: "2026-06-01T00:00:00Z".into(),
            })
            .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join("vault/scapes-index.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Reopen and verify persistence
        let reopened = VaultStore::open(&dir).unwrap();
        assert_eq!(reopened.list_contacts().len(), 1);
        assert_eq!(reopened.list_venues().len(), 1);
        assert_eq!(reopened.list_scapes().len(), 1);
        assert_eq!(reopened.list_scapes()[0].visibility, Visibility::Private);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_path_traversal_and_tampered_keylog() {
        let dir = temp_vault_dir("tamper");
        assert!(safe_vault_join(&dir, &["..", "etc", "passwd"]).is_err());

        // Write a tampered keylog.json — must fail closed!
        let keylog_path = dir.join("identity/keylog.json");
        write_private_atomic(
            &keylog_path,
            br#"[{"bytes":"AAAA","signatures":["-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----"]}]"#,
        )
        .unwrap();
        let err = load_and_verify_identity(&dir).unwrap_err();
        assert!(err.0.contains("failed verification"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym = dir.join("vault_link");
            symlink("/tmp", &sym).unwrap();
            assert!(safe_vault_join(&dir, &["vault_link", "foo"]).is_err());
        }

        // Control chars must be RFC 8259 escaped
        assert_eq!(escape_json("a\u{0001}b\u{001f}c"), "a\\u0001b\\u001fc");

        let _ = fs::remove_dir_all(&dir);
    }
}
