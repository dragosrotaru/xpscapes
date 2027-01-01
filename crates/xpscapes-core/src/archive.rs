//! Pure-Rust `.scape` (`XPSCAPE1`) binary archive packer, unpacker, and manifest verifier.
//!
//! Matches `packages/scape-core/src/modules/package/_domain/package.ts` BIT-FOR-BIT:
//! - Header: `"XPSCAPE1"` (8B) || `manifest_len` (4B BE u32) || `SHA-256(manifest)` (32B)
//! - Manifest: exact compact UTF-8 JSON `[["path","sha256:<64hex>",size],...]` sorted by path
//! - Deduplicated raw object bodies concatenated in order of first appearance in the manifest
//! - Strict path validation (blocks `..`, non-canonical paths, duplicate entries, name collisions)

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use xpscapes_protocol::codec::{parse_json, JsonValue};
use xpscapes_protocol::sha256::{is_valid_sha256_id, sha256, to_hex};

pub const ARCHIVE_MAGIC: [u8; 8] = *b"XPSCAPE1";
pub const ARCHIVE_PREFIX_LEN: usize = 8 + 4 + 32;
pub const MAX_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_FILES: usize = 8192;
pub const MAX_TEXT_ENTRY_BYTES: usize = 65_536;

const MEDIA_EXTENSIONS: [&str; 16] = [
    ".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".glb", ".obj", ".stl", ".wav", ".mp3",
    ".ogg", ".flac", ".m4a", ".mp4", ".webm",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum FileRole {
    Header,
    Book,
    Statement,
    Program,
    Entry,
    Media,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestRow {
    pub path: String,
    pub digest: String,
    pub size: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedScape {
    pub id: String,
    pub data: Vec<u8>,
    pub rows: Vec<ManifestRow>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnpackedScape {
    pub id: String,
    pub files: BTreeMap<String, Arc<[u8]>>,
    pub programs: BTreeMap<String, Arc<[u8]>>,
    pub book: Option<String>,
    pub rows: Vec<ManifestRow>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveError(pub String);

impl fmt::Display for ArchiveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ArchiveError {}

pub fn digest_bytes(bytes: &[u8]) -> String {
    format!("sha256:{}", to_hex(&sha256(bytes)))
}

fn is_lower_word_char(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-'
}

/// Matches `NAME = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/`.
fn is_valid_entry_name(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    for part in name.split('/') {
        let b = part.as_bytes();
        if b.is_empty() || !(b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) {
            return false;
        }
        if !b.iter().all(|&ch| is_lower_word_char(ch)) {
            return false;
        }
    }
    true
}

/// Matches `STATEMENT = /^statements\/[a-z0-9_-]+\.json$/`.
fn is_statement_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("statements/") else {
        return false;
    };
    let Some(stem) = rest.strip_suffix(".json") else {
        return false;
    };
    !stem.is_empty() && stem.bytes().all(is_lower_word_char)
}

/// Matches `package.ts` general path regex:
/// `/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/` and len <= 512.
fn is_valid_package_path_syntax(path: &str) -> bool {
    if path.is_empty() || path.len() > 512 {
        return false;
    }
    for part in path.split('/') {
        let b = part.as_bytes();
        if b.is_empty() {
            return false;
        }
        let first = b[0];
        if !(first.is_ascii_alphanumeric() || first == b'_' || first == b'-') {
            return false;
        }
        if !b
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'.' || c == b'-')
        {
            return false;
        }
    }
    true
}

fn is_program_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("public/screens/") else {
        return false;
    };
    let Some((screen, tail)) = rest.split_once('/') else {
        return false;
    };
    if screen.is_empty() || !screen.bytes().all(is_lower_word_char) || tail.is_empty() {
        return false;
    }
    // Exact extensions from package.ts (excluding .svg which is not in program regex)
    const PROG_EXTS: [&str; 11] = [
        ".html", ".css", ".js", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".wav", ".mp3", ".woff2",
    ];
    PROG_EXTS
        .iter()
        .any(|ext| tail.len() > ext.len() && tail.ends_with(ext))
}

fn split_content_name(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix("content/")?;
    let dot = rest.rfind('.')?;
    Some((&rest[..dot], &rest[dot..]))
}

/// Matches `isPackedPath` in `packages/scape-core/src/modules/package/_domain/package.ts`.
pub fn is_packed_path(path: &str) -> bool {
    if path == "scape.pal" {
        return true;
    }
    if path.starts_with("statements/") {
        return is_statement_path(path);
    }
    if let Some((name, ext)) = split_content_name(path) {
        return (ext == ".pal" || MEDIA_EXTENSIONS.contains(&ext)) && is_valid_entry_name(name);
    }
    false
}

/// Matches `fileRole` in `packages/scape-core/src/modules/package/_domain/package.ts`.
pub fn file_role(path: &str) -> Result<FileRole, ArchiveError> {
    if !is_valid_package_path_syntax(path) {
        return Err(ArchiveError("Invalid package path.".into()));
    }
    if path == "scape.pal" {
        return Ok(FileRole::Header);
    }
    if path == "book.txt" {
        return Ok(FileRole::Book);
    }
    if is_statement_path(path) {
        return Ok(FileRole::Statement);
    }
    if is_program_path(path) {
        return Ok(FileRole::Program);
    }
    if let Some((name, ext)) = split_content_name(path) {
        if is_valid_entry_name(name) {
            if ext == ".pal" {
                return Ok(FileRole::Entry);
            }
            if MEDIA_EXTENSIONS.contains(&ext) {
                return Ok(FileRole::Media);
            }
        }
    }
    Err(ArchiveError(format!("Unsupported package path: {path}")))
}

fn check_rows(rows: &[ManifestRow]) -> Result<(), ArchiveError> {
    if rows.len() > MAX_FILES {
        return Err(ArchiveError("Invalid file count.".into()));
    }
    let mut previous = "";
    let mut total: usize = 0;
    let mut names = BTreeSet::new();
    let mut roles = BTreeSet::new();

    for row in rows {
        if row.path.as_str() <= previous || !is_valid_sha256_id(&row.digest) {
            return Err(ArchiveError("Invalid or repeated file record.".into()));
        }
        previous = &row.path;
        let role = file_role(&row.path)?;
        roles.insert(role);
        if matches!(role, FileRole::Entry | FileRole::Media) {
            let (name, _) = split_content_name(&row.path)
                .ok_or_else(|| ArchiveError("Invalid content path.".into()))?;
            if !names.insert(name.to_owned()) {
                return Err(ArchiveError(format!("Two files use the name {name}")));
            }
        }
        total = total
            .checked_add(row.size)
            .ok_or_else(|| ArchiveError("The selection is too large.".into()))?;
        if total > MAX_BYTES
            || (matches!(role, FileRole::Entry | FileRole::Header)
                && row.size > MAX_TEXT_ENTRY_BYTES)
        {
            return Err(ArchiveError("The selection is too large.".into()));
        }
    }

    if roles.contains(&FileRole::Book) {
        if roles
            .iter()
            .any(|r| !matches!(r, FileRole::Book | FileRole::Statement))
        {
            return Err(ArchiveError("Book files must travel separately.".into()));
        }
    } else if !roles.contains(&FileRole::Header) {
        return Err(ArchiveError("Select scape.pal or book.txt.".into()));
    }
    Ok(())
}

/// Formats exact compact JSON `[["path","sha256:...",size],...]` matching `JSON.stringify(records)`.
fn encode_manifest_json(rows: &[ManifestRow]) -> String {
    let mut out = String::with_capacity(rows.len() * 96 + 2);
    out.push('[');
    for (i, row) in rows.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("[\"");
        out.push_str(&row.path);
        out.push_str("\",\"");
        out.push_str(&row.digest);
        out.push_str("\",");
        out.push_str(&row.size.to_string());
        out.push(']');
    }
    out.push(']');
    out
}

/// Packs a map of files into exact `XPSCAPE1` `.scape` binary archive bytes.
pub fn pack_scape(files: &BTreeMap<String, Vec<u8>>) -> Result<PackedScape, ArchiveError> {
    let mut rows = Vec::with_capacity(files.len());
    let mut seen_objects = BTreeSet::new();
    let mut object_bodies: Vec<&[u8]> = Vec::new();
    let mut total: usize = 0;

    for (path, data) in files {
        total = total
            .checked_add(data.len())
            .ok_or_else(|| ArchiveError("The selection is too large.".into()))?;
        if total > MAX_BYTES || rows.len() >= MAX_FILES {
            return Err(ArchiveError("The selection is too large.".into()));
        }
        let id = digest_bytes(data);
        if seen_objects.insert(id.clone()) {
            object_bodies.push(data.as_slice());
        }
        rows.push(ManifestRow {
            path: path.clone(),
            digest: id,
            size: data.len(),
        });
    }

    check_rows(&rows)?;
    let manifest_json = encode_manifest_json(&rows);
    let manifest_bytes = manifest_json.as_bytes();
    let bodies_len: usize = object_bodies.iter().map(|b| b.len()).sum();
    let total_size = ARCHIVE_PREFIX_LEN
        .checked_add(manifest_bytes.len())
        .and_then(|n| n.checked_add(bodies_len))
        .ok_or_else(|| ArchiveError("The package is too large.".into()))?;
    if manifest_bytes.len() > MAX_MANIFEST_BYTES || total_size > MAX_BYTES {
        return Err(ArchiveError("The package is too large.".into()));
    }

    let pin = sha256(manifest_bytes);
    let mut data = Vec::with_capacity(total_size);
    data.extend_from_slice(&ARCHIVE_MAGIC);
    data.extend_from_slice(&(manifest_bytes.len() as u32).to_be_bytes());
    data.extend_from_slice(&pin);
    data.extend_from_slice(manifest_bytes);
    for body in object_bodies {
        data.extend_from_slice(body);
    }

    Ok(PackedScape {
        id: format!("sha256:{}", to_hex(&pin)),
        data,
        rows,
    })
}

/// Collects all packed files from a Scape directory (rejecting symlinks and oversized files).
pub fn collect_dir_files(root: &Path) -> Result<BTreeMap<String, Vec<u8>>, ArchiveError> {
    let mut out = BTreeMap::new();
    let mut total_bytes: usize = 0;
    fn walk(
        dir: &Path,
        rel: &str,
        out: &mut BTreeMap<String, Vec<u8>>,
        total_bytes: &mut usize,
    ) -> Result<(), ArchiveError> {
        let entries = fs::read_dir(dir)
            .map_err(|e| ArchiveError(format!("Cannot read directory {}: {e}", dir.display())))?;
        for entry in entries {
            let entry = entry
                .map_err(|e| ArchiveError(format!("Directory entry error: {e}")))?;
            let name_os = entry.file_name();
            let Some(name) = name_os.to_str() else {
                continue;
            };
            let full = entry.path();
            let path_rel = if rel.is_empty() {
                name.to_owned()
            } else {
                format!("{rel}/{name}")
            };
            let meta = fs::symlink_metadata(&full)
                .map_err(|e| ArchiveError(format!("Cannot stat {}: {e}", full.display())))?;
            if meta.file_type().is_symlink() {
                if is_packed_path(&path_rel) {
                    return Err(ArchiveError(format!(
                        "Refusing symlink at packed path: {path_rel}"
                    )));
                }
                continue;
            }
            if meta.is_dir() {
                if matches!(name, "content" | "statements") || !rel.is_empty() {
                    walk(&full, &path_rel, out, total_bytes)?;
                }
            } else if meta.is_file() && is_packed_path(&path_rel) {
                let file_len = usize::try_from(meta.len())
                    .map_err(|_| ArchiveError("The selection is too large.".into()))?;
                let next_total = total_bytes
                    .checked_add(file_len)
                    .ok_or_else(|| ArchiveError("The selection is too large.".into()))?;
                if file_len > MAX_BYTES || next_total > MAX_BYTES || out.len() >= MAX_FILES {
                    return Err(ArchiveError("The selection is too large.".into()));
                }
                let bytes = fs::read(&full)
                    .map_err(|e| ArchiveError(format!("Cannot read {}: {e}", full.display())))?;
                *total_bytes = total_bytes
                    .checked_add(bytes.len())
                    .filter(|&n| n <= MAX_BYTES)
                    .ok_or_else(|| ArchiveError("The selection is too large.".into()))?;
                out.insert(path_rel, bytes);
            }
        }
        Ok(())
    }
    walk(root, "", &mut out, &mut total_bytes)?;
    Ok(out)
}

/// Packs a Scape directory on disk into a `.scape` archive.
pub fn pack_scape_dir(dir: &Path) -> Result<PackedScape, ArchiveError> {
    let files = collect_dir_files(dir)?;
    pack_scape(&files)
}

/// Verifies a `.scape` archive's header, manifest digest, canonical JSON, and all file digests.
pub fn unpack_scape(
    data: &[u8],
    expected_id: Option<&str>,
) -> Result<UnpackedScape, ArchiveError> {
    if data.len() < ARCHIVE_PREFIX_LEN
        || data.len() > MAX_BYTES
        || data[..8] != ARCHIVE_MAGIC
    {
        return Err(ArchiveError("Unknown package format.".into()));
    }
    let manifest_len = u32::from_be_bytes(data[8..12].try_into().unwrap()) as usize;
    if manifest_len > MAX_MANIFEST_BYTES || ARCHIVE_PREFIX_LEN + manifest_len > data.len() {
        return Err(ArchiveError("Invalid manifest size.".into()));
    }
    let manifest_bytes = &data[ARCHIVE_PREFIX_LEN..ARCHIVE_PREFIX_LEN + manifest_len];
    let computed_id = digest_bytes(manifest_bytes);
    let embedded_id = format!("sha256:{}", to_hex(&data[12..44]));
    if computed_id != embedded_id || expected_id.is_some_and(|exp| computed_id != exp) {
        return Err(ArchiveError("Manifest digest mismatch.".into()));
    }

    // Strict UTF-8 without stripping BOM (a BOM makes JSON invalid, matching package.ts `exact`).
    let raw_manifest = std::str::from_utf8(manifest_bytes)
        .map_err(|_| ArchiveError("The manifest of the package is not valid UTF-8.".into()))?;
    if raw_manifest.starts_with('\u{FEFF}') {
        return Err(ArchiveError(
            "The manifest of the package is not valid JSON.".into(),
        ));
    }

    let parsed = parse_json(raw_manifest)
        .map_err(|_| ArchiveError("The manifest of the package is not valid JSON.".into()))?;
    let JsonValue::Array(items) = parsed else {
        return Err(ArchiveError("Invalid file count.".into()));
    };

    let mut rows = Vec::with_capacity(items.len());
    for item in items {
        let JsonValue::Array(tuple) = item else {
            return Err(ArchiveError("Invalid file record.".into()));
        };
        if tuple.len() != 3 {
            return Err(ArchiveError("Invalid file record.".into()));
        }
        let Some(path) = tuple[0].as_str() else {
            return Err(ArchiveError("Invalid or repeated file record.".into()));
        };
        let Some(digest) = tuple[1].as_str() else {
            return Err(ArchiveError("Invalid or repeated file record.".into()));
        };
        let Some(size_f) = tuple[2].as_f64() else {
            return Err(ArchiveError("Invalid or repeated file record.".into()));
        };
        if !size_f.is_finite() || size_f.fract() != 0.0 || size_f < 0.0 || size_f > MAX_BYTES as f64
        {
            return Err(ArchiveError("Invalid or repeated file record.".into()));
        }
        rows.push(ManifestRow {
            path: path.to_owned(),
            digest: digest.to_owned(),
            size: size_f as usize,
        });
    }

    check_rows(&rows)?;
    if encode_manifest_json(&rows) != raw_manifest {
        return Err(ArchiveError("Invalid manifest encoding.".into()));
    }

    let mut files: BTreeMap<String, Arc<[u8]>> = BTreeMap::new();
    let mut objects: BTreeMap<String, Arc<[u8]>> = BTreeMap::new();
    let mut programs: BTreeMap<String, Arc<[u8]>> = BTreeMap::new();
    let mut offset = ARCHIVE_PREFIX_LEN + manifest_len;

    for row in &rows {
        let body = if let Some(existing) = objects.get(&row.digest) {
            if existing.len() != row.size {
                return Err(ArchiveError("File length mismatch.".into()));
            }
            Arc::clone(existing)
        } else {
            if offset + row.size > data.len() {
                return Err(ArchiveError("Incomplete file.".into()));
            }
            let slice = &data[offset..offset + row.size];
            if digest_bytes(slice) != row.digest {
                return Err(ArchiveError(format!("File digest mismatch for {}", row.path)));
            }
            let shared: Arc<[u8]> = Arc::from(slice);
            objects.insert(row.digest.clone(), Arc::clone(&shared));
            offset += row.size;
            shared
        };
        if file_role(&row.path)? == FileRole::Program {
            programs.insert(row.path.clone(), Arc::clone(&body));
        }
        files.insert(row.path.clone(), body);
    }

    if offset != data.len() {
        return Err(ArchiveError("Unexpected data at end of package.".into()));
    }

    let book = match files.get("book.txt") {
        Some(b) => {
            let s = std::str::from_utf8(b)
                .map_err(|_| ArchiveError("book.txt is not valid UTF-8.".into()))?;
            Some(s.strip_prefix('\u{FEFF}').unwrap_or(s).to_owned())
        }
        None => None,
    };

    Ok(UnpackedScape {
        id: computed_id,
        files,
        programs,
        book,
        rows,
    })
}

/// Verifies a `.scape` archive manifest and all file digests, returning `(manifest_id, rows)`.
pub fn verify_scape_manifest(
    data: &[u8],
    expected_id: Option<&str>,
) -> Result<(String, Vec<ManifestRow>), ArchiveError> {
    let unpacked = unpack_scape(data, expected_id)?;
    Ok((unpacked.id, unpacked.rows))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn first_light_matches_node_bit_for_bit() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let first_light = repo_root.join("examples/first-light");
        let packed = pack_scape_dir(&first_light).unwrap();
        // Exact SHA-256 and byte length computed by Node `@xpscapes/scape-core`:
        assert_eq!(
            packed.id,
            "sha256:6a56da397b71c4bf66dd4ba5a00717641ccf0bdc232a1094cc4c3d7bb23884f0"
        );
        assert_eq!(packed.data.len(), 1251);

        let unpacked = unpack_scape(&packed.data, Some(&packed.id)).unwrap();
        assert_eq!(unpacked.id, packed.id);
        assert_eq!(unpacked.rows.len(), 7);
    }

    #[test]
    fn rejects_path_traversal_and_tampered_bytes() {
        let mut files = BTreeMap::new();
        files.insert(
            "scape.pal".into(),
            b"(scape \"Test\" :language 2)".to_vec(),
        );
        files.insert("../escape.pal".into(), b"1".to_vec());
        assert!(pack_scape(&files).is_err());

        files.remove("../escape.pal");
        let mut packed = pack_scape(&files).unwrap();
        // Tamper last byte of archive body
        let last = packed.data.len() - 1;
        packed.data[last] ^= 0x01;
        assert!(unpack_scape(&packed.data, None).is_err());
    }

    #[test]
    fn rejects_duplicate_name_across_pal_and_media() {
        let mut files = BTreeMap::new();
        files.insert(
            "scape.pal".into(),
            b"(scape \"Clash\" :language 2)".to_vec(),
        );
        files.insert("content/a.pal".into(), b"1".to_vec());
        files.insert("content/a.png".into(), vec![0x89, 0x50, 0x4E, 0x47]);
        let err = pack_scape(&files).unwrap_err();
        assert!(err.0.contains("Two files use the name a"));
    }
}
