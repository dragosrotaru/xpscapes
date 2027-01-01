//! Independent `closure2:` content-addressed record verifier and canonical encoder.
//!
//! Specification (`packages/scape-core/src/modules/package/_domain/closure.ts` and
//! `packages/scape-core/conformance/closure/README.md`):
//! - ID format: `"closure2:" || hex(SHA-256("xpscapes:closure2\0" || canonical_bytes))`
//! - Record: `csexp1` tagged record `(closure (k v) ...)` with 9 keys in strict UTF-8 byte order:
//!   `capabilities`, `context`, `entries`, `files`, `language`, `root`, `rules`, `signals`, `v`.

use std::collections::BTreeMap;

use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalError,
    CanonicalValue,
};
use crate::pal::{canonical_form, parse_header, PAL_LANGUAGE};
use crate::sha256::{closure2_id, from_hex, raw_blob_id};

/// Fixed 9 keys of a `closure2:` record in strict ascending UTF-8 byte order.
pub const CLOSURE2_FIELDS: [&str; 9] = [
    "capabilities",
    "context",
    "entries",
    "files",
    "language",
    "root",
    "rules",
    "signals",
    "v",
];

/// One media file entry in a `closure2:` record: `(name extension digest|null)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClosureFileEntry {
    pub name: String,
    pub extension: String,
    pub digest: Option<String>,
}

/// Typed, validated representation of a `closure2:` canonical record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClosureRecord {
    pub v: i64,
    pub rules: i64,
    pub language: i64,
    pub root: String,
    pub capabilities: Vec<String>,
    pub entries: Vec<(String, String)>,
    pub context: Vec<(String, Option<String>)>,
    pub files: Vec<ClosureFileEntry>,
    pub signals: Vec<String>,
}

impl ClosureRecord {
    /// Convert this record into a canonical `csexp1` `CanonicalValue`, independently sorting
    /// the 9 tagged record keys in UTF-8 byte order.
    pub fn to_canonical(&self) -> Result<CanonicalValue, CanonicalError> {
        c_record(
            "closure",
            [
                ("v", CanonicalValue::Int(self.v)),
                ("rules", CanonicalValue::Int(self.rules)),
                ("language", CanonicalValue::Int(self.language)),
                ("root", CanonicalValue::Str(self.root.clone())),
                (
                    "capabilities",
                    CanonicalValue::List(
                        self.capabilities
                            .iter()
                            .map(|s| CanonicalValue::Str(s.clone()))
                            .collect(),
                    ),
                ),
                (
                    "entries",
                    CanonicalValue::List(
                        self.entries
                            .iter()
                            .map(|(name, form)| {
                                CanonicalValue::List(vec![
                                    CanonicalValue::Str(name.clone()),
                                    CanonicalValue::Str(form.clone()),
                                ])
                            })
                            .collect(),
                    ),
                ),
                (
                    "context",
                    CanonicalValue::List(
                        self.context
                            .iter()
                            .map(|(name, form)| {
                                CanonicalValue::List(vec![
                                    CanonicalValue::Str(name.clone()),
                                    match form {
                                        Some(f) => CanonicalValue::Str(f.clone()),
                                        None => CanonicalValue::Null,
                                    },
                                ])
                            })
                            .collect(),
                    ),
                ),
                (
                    "files",
                    CanonicalValue::List(
                        self.files
                            .iter()
                            .map(|file| {
                                CanonicalValue::List(vec![
                                    CanonicalValue::Str(file.name.clone()),
                                    CanonicalValue::Str(file.extension.clone()),
                                    match &file.digest {
                                        Some(d) => CanonicalValue::Str(d.clone()),
                                        None => CanonicalValue::Null,
                                    },
                                ])
                            })
                            .collect(),
                    ),
                ),
                (
                    "signals",
                    CanonicalValue::List(
                        self.signals
                            .iter()
                            .map(|s| CanonicalValue::Str(s.clone()))
                            .collect(),
                    ),
                ),
            ],
        )
    }

    /// Encode this `ClosureRecord` to canonical `csexp1` bytes.
    pub fn encode_bytes(&self) -> Result<Vec<u8>, CanonicalError> {
        encode_canonical(&self.to_canonical()?)
    }

    /// Compute the domain-separated `closure2:` ID of this record.
    pub fn compute_id(&self) -> Result<String, CanonicalError> {
        Ok(closure2_id(&self.encode_bytes()?))
    }
}

/// Input file content in a conformance vector.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VectorFile {
    Text(String),
    Bytes(Vec<u8>),
}

impl VectorFile {
    pub fn as_bytes(&self) -> &[u8] {
        match self {
            Self::Text(s) => s.as_bytes(),
            Self::Bytes(b) => b.as_slice(),
        }
    }
}

/// One conformance vector loaded from `packages/scape-core/conformance/closure/vectors.json`.
#[derive(Debug, Clone)]
pub struct ConformanceVector {
    pub name: String,
    pub entry: String,
    pub files: BTreeMap<String, VectorFile>,
    pub closure2: String,
    pub bytes_hex: String,
}

/// One expected relation between two conformance vectors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConformanceRelation {
    pub a: String,
    pub b: String,
    pub closure2_equal: bool,
}

/// Strict format check for `^closure2:[0-9a-f]{64}$`.
pub fn is_valid_closure2_id(id: &str) -> bool {
    match id.strip_prefix("closure2:") {
        Some(hex) => hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        None => false,
    }
}

/// Strict format check for `^sha256:[0-9a-f]{64}$`.
pub fn is_valid_sha256_digest(digest: &str) -> bool {
    match digest.strip_prefix("sha256:") {
        Some(hex) => hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        None => false,
    }
}

/// Strict extension check matching `closure.ts` `extensionOf`: lowercase ASCII `[a-z0-9]+`.
pub fn is_valid_extension(ext: &str) -> bool {
    !ext.is_empty() && ext.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9'))
}

fn check_strictly_sorted(field: &str, items: &[&str], faults: &mut Vec<String>) {
    for pair in items.windows(2) {
        if pair[0].as_bytes() >= pair[1].as_bytes() {
            faults.push(format!(
                "The field {field} is not strictly sorted: \"{}\" is not after \"{}\".",
                pair[1], pair[0]
            ));
        }
    }
}

/// Independently decode and validate raw `closure2:` canonical bytes into a `ClosureRecord`.
///
/// Checks `csexp1` canonicality, round-trip byte identity, exact 9-key schema in strict UTF-8
/// byte order, types, strict sorting of all list fields, valid extensions/digests, and root
/// membership in either `entries` or `files`.
pub fn verify_closure2_bytes(bytes: &[u8]) -> Result<ClosureRecord, Vec<String>> {
    let value = match decode_canonical(bytes) {
        Ok(v) => v,
        Err(err) => return Err(vec![format!("The bytes are not a csexp1 value: {err}")]),
    };

    let mut faults = Vec::new();
    match encode_canonical(&value) {
        Ok(reencoded) if reencoded == bytes => {}
        Ok(_) => faults.push("The bytes are not in the canonical form.".into()),
        Err(err) => faults.push(format!("Canonical re-encoding failed: {err}")),
    }

    let rec = match read_canonical_record(&value, Some("closure")) {
        Ok(r) => r,
        Err(err) => {
            faults.push(err.to_string());
            return Err(faults);
        }
    };

    if rec.keys != CLOSURE2_FIELDS {
        faults.push(format!("The keys are {}.", rec.keys.join(", ")));
        return Err(faults);
    }

    let v = match rec.fields["v"] {
        CanonicalValue::Int(2) => 2,
        _ => {
            faults.push("The field v is not 2.".into());
            0
        }
    };

    let rules = match rec.fields["rules"] {
        CanonicalValue::Int(n) if *n >= 1 => *n,
        CanonicalValue::Int(_) => {
            faults.push("The field rules must be a positive whole number.".into());
            0
        }
        _ => {
            faults.push("The field rules is not a whole number.".into());
            0
        }
    };

    let language = match rec.fields["language"] {
        CanonicalValue::Int(PAL_LANGUAGE) => PAL_LANGUAGE,
        CanonicalValue::Int(_) => {
            faults.push("The field language is not 2.".into());
            0
        }
        _ => {
            faults.push("The field language is not a whole number.".into());
            0
        }
    };

    let root = match rec.fields["root"] {
        CanonicalValue::Str(s) if !s.is_empty() => s.clone(),
        _ => {
            faults.push("The field root is not a non-empty text.".into());
            String::new()
        }
    };

    let parse_str_list = |name: &str, faults: &mut Vec<String>| -> Vec<String> {
        match rec.fields[name] {
            CanonicalValue::List(items) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    match item {
                        CanonicalValue::Str(s) => out.push(s.clone()),
                        _ => {
                            faults.push(format!("The field {name} is not a list of texts."));
                            return Vec::new();
                        }
                    }
                }
                let refs: Vec<&str> = out.iter().map(String::as_str).collect();
                check_strictly_sorted(name, &refs, faults);
                out
            }
            _ => {
                faults.push(format!("The field {name} is not a list of texts."));
                Vec::new()
            }
        }
    };

    let capabilities = parse_str_list("capabilities", &mut faults);
    let signals = parse_str_list("signals", &mut faults);

    let mut context = Vec::new();
    match rec.fields["context"] {
        CanonicalValue::List(items) => {
            for item in items {
                match item {
                    CanonicalValue::List(pair) if pair.len() == 2 => match (&pair[0], &pair[1]) {
                        (CanonicalValue::Str(name), CanonicalValue::Str(form)) => {
                            context.push((name.clone(), Some(form.clone())));
                        }
                        (CanonicalValue::Str(name), CanonicalValue::Null) => {
                            context.push((name.clone(), None));
                        }
                        _ => {
                            faults.push(
                                "The field context is not a list of pairs of a name and a form or null.".into(),
                            );
                            break;
                        }
                    },
                    _ => {
                        faults.push(
                            "The field context is not a list of pairs of a name and a form or null.".into(),
                        );
                        break;
                    }
                }
            }
            let names: Vec<&str> = context.iter().map(|(n, _)| n.as_str()).collect();
            check_strictly_sorted("context", &names, &mut faults);
        }
        _ => faults
            .push("The field context is not a list of pairs of a name and a form or null.".into()),
    }

    let mut entries = Vec::new();
    match rec.fields["entries"] {
        CanonicalValue::List(items) => {
            for item in items {
                match item {
                    CanonicalValue::List(pair) if pair.len() == 2 => match (&pair[0], &pair[1]) {
                        (CanonicalValue::Str(name), CanonicalValue::Str(form)) => {
                            entries.push((name.clone(), form.clone()));
                        }
                        _ => {
                            faults.push("An entry is not a pair of a name and a form.".into());
                            break;
                        }
                    },
                    _ => {
                        faults.push("An entry is not a pair of a name and a form.".into());
                        break;
                    }
                }
            }
            let names: Vec<&str> = entries.iter().map(|(n, _)| n.as_str()).collect();
            check_strictly_sorted("entries", &names, &mut faults);
        }
        _ => faults.push("The field entries is not a list.".into()),
    }

    let mut files = Vec::new();
    match rec.fields["files"] {
        CanonicalValue::List(items) => {
            for item in items {
                match item {
                    CanonicalValue::List(triple) if triple.len() == 3 => {
                        match (&triple[0], &triple[1], &triple[2]) {
                            (
                                CanonicalValue::Str(name),
                                CanonicalValue::Str(ext),
                                CanonicalValue::Str(digest),
                            ) => {
                                if !is_valid_extension(ext) {
                                    faults.push(format!(
                                        "The file {name} has invalid extension {ext}."
                                    ));
                                }
                                if !is_valid_sha256_digest(digest) {
                                    faults.push(format!(
                                        "The file {name} has invalid digest format {digest}."
                                    ));
                                }
                                files.push(ClosureFileEntry {
                                    name: name.clone(),
                                    extension: ext.clone(),
                                    digest: Some(digest.clone()),
                                });
                            }
                            (
                                CanonicalValue::Str(name),
                                CanonicalValue::Str(ext),
                                CanonicalValue::Null,
                            ) => {
                                if !is_valid_extension(ext) {
                                    faults.push(format!(
                                        "The file {name} has invalid extension {ext}."
                                    ));
                                }
                                files.push(ClosureFileEntry {
                                    name: name.clone(),
                                    extension: ext.clone(),
                                    digest: None,
                                });
                            }
                            _ => {
                                faults.push(
                                    "A file must be a triple of (name, extension, digest|null)."
                                        .into(),
                                );
                                break;
                            }
                        }
                    }
                    _ => {
                        faults.push("A file is not a list of three values.".into());
                        break;
                    }
                }
            }
            let names: Vec<&str> = files.iter().map(|f| f.name.as_str()).collect();
            check_strictly_sorted("files", &names, &mut faults);
        }
        _ => faults.push("The field files is not a list.".into()),
    }

    if !root.is_empty() {
        let in_entries = entries.iter().any(|(n, _)| n == &root);
        let in_files = files.iter().any(|f| f.name == root);
        if !in_entries && !in_files {
            faults.push(format!(
                "The root {root} is not an entry or a file of the closure."
            ));
        }
    }

    if !faults.is_empty() {
        return Err(faults);
    }

    let record = ClosureRecord {
        v,
        rules,
        language,
        root,
        capabilities,
        entries,
        context,
        files,
        signals,
    };

    // Reconstruct canonical bytes independently from the typed ClosureRecord and assert exact match.
    match record.encode_bytes() {
        Ok(rebuilt) if rebuilt == bytes => Ok(record),
        Ok(_) => Err(vec![
            "Reconstructed ClosureRecord bytes do not match input bytes.".into(),
        ]),
        Err(err) => Err(vec![format!("ClosureRecord reconstruction failed: {err}")]),
    }
}

/// Perform full independent verification of a conformance vector, mirroring and strengthening
/// `packages/scape-core/conformance/closure/independent.ts`.
///
/// Returns an empty `Vec` iff every check passes.
pub fn independent_faults(vector: &ConformanceVector) -> Vec<String> {
    let mut faults = Vec::new();

    if !is_valid_closure2_id(&vector.closure2) {
        faults.push(format!(
            "The expected closure2 ID \"{}\" does not match ^closure2:[0-9a-f]{{64}}$.",
            vector.closure2
        ));
    }

    let bytes = match from_hex(&vector.bytes_hex) {
        Ok(b) => b,
        Err(err) => {
            faults.push(format!("Invalid hex bytes: {err}"));
            return faults;
        }
    };

    let computed_id = closure2_id(&bytes);
    if computed_id != vector.closure2 {
        faults.push(format!(
            "The hash of the bytes is {computed_id}, not {}.",
            vector.closure2
        ));
    }

    let record = match verify_closure2_bytes(&bytes) {
        Ok(r) => r,
        Err(mut record_faults) => {
            faults.append(&mut record_faults);
            return faults;
        }
    };

    if record.root != vector.entry {
        faults.push("The root is not the entry of the vector.".into());
    }

    // Validate scape.pal header under Pal Language 2 rules (rejects :language 1, etc.).
    if let Some(header_file) = vector.files.get("scape.pal") {
        match header_file {
            VectorFile::Text(src) => {
                if let Err(err) = parse_header(src) {
                    faults.push(format!("Invalid scape.pal header: {err}"));
                }
            }
            VectorFile::Bytes(raw) => match std::str::from_utf8(raw) {
                Ok(src) => {
                    if let Err(err) = parse_header(src) {
                        faults.push(format!("Invalid scape.pal header: {err}"));
                    }
                }
                Err(_) => faults.push("scape.pal is not valid UTF-8.".into()),
            },
        }
    }

    // Index package input files under "content/<logical_name>.<ext>" with STRICT lowercase
    // extensions (uppercase .PAL or .WAV is refused).
    struct InputMeta<'a> {
        extension: String,
        digest: String,
        file: &'a VectorFile,
    }
    let mut input: BTreeMap<String, InputMeta<'_>> = BTreeMap::new();
    for (path, file) in &vector.files {
        let Some(rest) = path.strip_prefix("content/") else {
            continue;
        };
        let Some(dot) = rest.rfind('.') else {
            faults.push(format!("Input file \"{path}\" has no extension."));
            continue;
        };
        let logical = &rest[..dot];
        let ext = &rest[dot + 1..];
        if !is_valid_extension(ext) {
            faults.push(format!(
                "Input file \"{path}\" has non-lowercase or invalid extension \"{ext}\"."
            ));
            continue;
        }
        let digest = raw_blob_id(file.as_bytes());
        if input
            .insert(
                logical.to_owned(),
                InputMeta {
                    extension: ext.to_owned(),
                    digest,
                    file,
                },
            )
            .is_some()
        {
            faults.push(format!(
                "Duplicate logical file \"{logical}\" in package input."
            ));
        }
    }

    for file in &record.files {
        match input.get(&file.name) {
            None => faults.push(format!("The file {} is not in the input.", file.name)),
            Some(expected) => {
                if file.extension != expected.extension {
                    faults.push(format!(
                        "The file {} has the extension {}, not {}.",
                        file.name, file.extension, expected.extension
                    ));
                }
                if file.digest.as_deref() != Some(expected.digest.as_str()) {
                    faults.push(format!(
                        "The file {} does not have the SHA-256 of its bytes.",
                        file.name
                    ));
                }
            }
        }
    }

    let check_pal_form = |kind: &str,
                          name: &str,
                          expected_form: &str,
                          meta: &InputMeta<'_>,
                          faults: &mut Vec<String>| {
        let src = match meta.file {
            VectorFile::Text(s) => s.as_str(),
            VectorFile::Bytes(b) => match std::str::from_utf8(b) {
                Ok(s) => s,
                Err(_) => {
                    faults.push(format!("The {kind} {name} is not valid UTF-8."));
                    return;
                }
            },
        };
        match canonical_form(src) {
            Ok(printed) => {
                if printed != expected_form {
                    faults.push(format!(
                        "The {kind} {name} has printed form \"{expected_form}\", but Pal Language 2 gives \"{printed}\"."
                    ));
                }
            }
            Err(err) => faults.push(format!(
                "The {kind} {name} failed Pal Language 2 parse: {err}"
            )),
        }
    };

    for (name, form) in &record.entries {
        match input.get(name) {
            Some(meta) if meta.extension == "pal" => {
                check_pal_form("entry", name, form, meta, &mut faults);
            }
            _ => faults.push(format!("The entry {name} is not in the input.")),
        }
    }

    for (name, form) in &record.context {
        match (form, input.get(name)) {
            (Some(expected_form), Some(meta)) if meta.extension == "pal" => {
                check_pal_form("context entry", name, expected_form, meta, &mut faults);
            }
            (Some(_), _) => faults.push(format!(
                "The present context entry {name} is not a .pal file in the input."
            )),
            (None, Some(_)) => faults.push(format!(
                "The null context entry {name} unexpectedly exists in the input."
            )),
            (None, None) => {}
        }
    }

    faults
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closure2_id_and_extension_validators() {
        let valid_id = format!("closure2:{}", "a".repeat(64));
        assert!(is_valid_closure2_id(&valid_id));
        assert!(!is_valid_closure2_id(&format!(
            "closure1:{}",
            "a".repeat(64)
        )));
        assert!(!is_valid_closure2_id(&format!(
            "closure2:{}",
            "A".repeat(64)
        )));
        assert!(!is_valid_closure2_id(&format!(
            "closure2:{}",
            "a".repeat(63)
        )));

        assert!(is_valid_extension("wav"));
        assert!(is_valid_extension("mp3"));
        assert!(!is_valid_extension("WAV"));
        assert!(!is_valid_extension(".wav"));
        assert!(!is_valid_extension("w.av"));
        assert!(!is_valid_extension(""));
    }
}
