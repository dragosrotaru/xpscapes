//! Key log v2 wire form. This module checks the signed bytes before any
//! state transition, signature, device policy or issuer decision is made.

use crate::codec::{decode_base64, JsonValue};
use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalError,
    CanonicalValue as Value,
};
use crate::release_policy::{
    validate_canonical_maps, MAX_ANCHORS, MAX_ENTRY_BYTES, MAX_ENTRY_NEXT, MAX_ENTRY_SUITES,
};
use crate::sha256::{is_lower_hex, is_valid_keylog_id, is_valid_slot_id, is_valid_stmt_id};
use crate::suites::suite_info;
use crate::tree::is_nfc;
use std::collections::BTreeMap;

const BAD_ENTRY: &str = "The entry does not have the fields of a key log entry.";
const NONCANONICAL: &str = "The record is not in its canonical form.";
const WHOLE_NUMBERS: &str = "A record holds whole numbers only.";
const MAX_SAFE: i64 = (1_i64 << 53) - 1;
const MIN_GUARDIANS: usize = 2;
const MAX_GUARDIANS: usize = 16;
const MAX_ATTESTATIONS: usize = 16;
const MAX_BLOB_BYTES: usize = 8192;
const MAX_CERT_BYTES: usize = 4096;
const MAX_INTERMEDIATES: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Anchor {
    pub id: String,
    pub slot: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttestationItem {
    pub key: String,
    pub format: String,
    pub blob_base64: String,
    pub intermediates_base64: Option<Vec<String>>,
}

impl AttestationItem {
    // The wire record and the offline verifier must see the same fields.
    fn fields<T>(
        &self,
        text: impl Fn(String) -> T,
        list: impl Fn(Vec<T>) -> T,
    ) -> Vec<(&'static str, T)> {
        let mut fields = vec![
            ("key", text(self.key.clone())),
            ("format", text(self.format.clone())),
            ("blobBase64", text(self.blob_base64.clone())),
        ];
        if let Some(certs) = &self.intermediates_base64 {
            fields.push((
                "intermediatesBase64",
                list(certs.iter().cloned().map(text).collect()),
            ));
        }
        fields
    }

    pub fn to_json(&self) -> JsonValue {
        let fields = self.fields(JsonValue::String, JsonValue::Array);
        JsonValue::Object(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Guardians {
    pub threshold: usize,
    pub members: Vec<String>,
}

/// A guardian names both the person and the exact head used for recovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardianSigner {
    pub person: String,
    pub keylog: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeylogEntry {
    pub v: i64,
    pub kind: String,
    pub seq: i64,
    pub previous: Option<String>,
    pub devices: Vec<String>,
    pub next: Vec<String>,
    pub retain: Vec<String>,
    pub suites: Vec<String>,
    pub reveals: Option<Vec<String>>,
    pub next_threshold: Option<usize>,
    pub next_required_suites: Option<Vec<String>>,
    pub guardians: Option<Guardians>,
    pub guardian_signers: Option<Vec<GuardianSigner>>,
    pub attestations: Option<Vec<AttestationItem>>,
    pub anchors: Option<Vec<Anchor>>,
}

fn list(items: &[String]) -> Value {
    Value::List(items.iter().cloned().map(Value::Str).collect())
}

/// Preserve the exact order of each supplied list. Only absent fields are omitted.
pub fn encode_keylog_entry(entry: &KeylogEntry) -> Result<Vec<u8>, String> {
    let mut fields = vec![
        ("v", Value::Int(entry.v)),
        ("kind", Value::Str(entry.kind.clone())),
        ("seq", Value::Int(entry.seq)),
        (
            "previous",
            entry.previous.clone().map_or(Value::Null, Value::Str),
        ),
        ("devices", list(&entry.devices)),
        ("next", list(&entry.next)),
        ("retain", list(&entry.retain)),
        ("suites", list(&entry.suites)),
    ];
    if let Some(reveals) = &entry.reveals {
        fields.push(("reveals", list(reveals)));
    }
    if let Some(n) = entry.next_threshold {
        fields.push((
            "nextThreshold",
            Value::Int(i64::try_from(n).map_err(|_| WHOLE_NUMBERS)?),
        ));
    }
    if let Some(suites) = &entry.next_required_suites {
        fields.push(("nextRequiredSuites", list(suites)));
    }
    if let Some(group) = &entry.guardians {
        let threshold = i64::try_from(group.threshold).map_err(|_| WHOLE_NUMBERS)?;
        let record = c_record(
            "map@1",
            [
                ("threshold", Value::Int(threshold)),
                ("members", list(&group.members)),
            ],
        )
        .map_err(record_error)?;
        fields.push(("guardians", record));
    }
    if let Some(signers) = &entry.guardian_signers {
        let values = signers
            .iter()
            .map(|signer| {
                c_record(
                    "map@1",
                    [
                        ("person", Value::Str(signer.person.clone())),
                        ("keylog", Value::Str(signer.keylog.clone())),
                    ],
                )
            })
            .collect::<Result<_, _>>()
            .map_err(record_error)?;
        fields.push(("guardianSigners", Value::List(values)));
    }
    if let Some(items) = &entry.attestations {
        let items = items
            .iter()
            .map(|item| c_record("map@1", item.fields(Value::Str, Value::List)))
            .collect::<Result<_, _>>()
            .map_err(record_error)?;
        fields.push(("attestations", Value::List(items)));
    }
    if let Some(anchors) = &entry.anchors {
        let values = anchors
            .iter()
            .map(|anchor| {
                c_record(
                    "map@1",
                    [
                        ("id", Value::Str(anchor.id.clone())),
                        ("slot", Value::Str(anchor.slot.clone())),
                    ],
                )
            })
            .collect::<Result<_, _>>()
            .map_err(record_error)?;
        fields.push(("anchors", Value::List(values)));
    }
    let value = c_record("map@1", fields).map_err(record_error)?;
    if !record_value(&value)? {
        return Err(WHOLE_NUMBERS.into());
    }
    encode_canonical(&value).map_err(record_error)
}

// Keep the key log's wire errors aligned with decodeRecord without changing
// diagnostics for other csexp1 consumers.
fn record_error(error: CanonicalError) -> String {
    use CanonicalError::*;
    match error {
        NonCanonicalOrDuplicateKey { key, .. } => {
            format!("Non-canonical or duplicate record key \"{key}\".")
        }
        InvalidFramingByte(b) => format!("Invalid framing byte 0x{b:x}."),
        MissingColon => "Missing \":\" after atom length.".into(),
        InvalidUtf8 => "The encoded data was not valid for encoding utf-8".into(),
        InvalidFloatLength(_) => "Float64 atom must be exactly 8 bytes.".into(),
        NonFiniteFloat => "Non-finite float64 in canonical payload.".into(),
        InvalidIntLength(_) => "Int64 atom must be exactly 8 bytes.".into(),
        NonEmptyUnitAtom(b'0') => "Boolean false atom must have empty payload.".into(),
        NonEmptyUnitAtom(b'1') => "Boolean true atom must have empty payload.".into(),
        NonEmptyUnitAtom(b'z') => "Null atom must have empty payload.".into(),
        UnknownAtomTag(tag) => format!("Unknown canonical atom tag 0x{tag:x}."),
        other => other.to_string(),
    }
}

// The signed record bridge converts symbols, keywords and unsafe integers
// to text and integral floats to integers. Reject any such change in bytes.
// Map ordering and field pairs have already been checked recursively.
fn record_value(value: &Value) -> Result<bool, &'static str> {
    let mut canonical = true;
    match value {
        Value::Int(n) => canonical = (-MAX_SAFE..=MAX_SAFE).contains(n),
        Value::Num(n) => {
            if n.fract() != 0.0 || n.abs() > MAX_SAFE as f64 {
                return Err(WHOLE_NUMBERS);
            }
            canonical = false;
        }
        Value::Str(text) | Value::Sym(text) | Value::Kw(text) => {
            if !is_nfc(text) {
                return Err("A text of a record must be in the form NFC.");
            }
            canonical = matches!(value, Value::Str(_));
        }
        Value::List(items) if matches!(items.first(), Some(Value::Sym(tag)) if tag == "map@1") => {
            for pair in &items[1..] {
                let Value::List(pair) = pair else {
                    return Err(BAD_ENTRY);
                };
                let [Value::Kw(key), field] = pair.as_slice() else {
                    return Err(BAD_ENTRY);
                };
                if !is_nfc(key) {
                    return Err("A record key must be in the form NFC.");
                }
                canonical &= record_value(field)?;
            }
        }
        Value::List(items) => {
            for item in items {
                canonical &= record_value(item)?;
            }
        }
        Value::Bytes(_) | Value::Bool(_) | Value::Null => {}
    }
    Ok(canonical)
}

type Form<T> = Result<T, &'static str>;
type Fields<'a> = BTreeMap<&'a str, &'a Value>;

fn fields(value: &Value) -> Form<Fields<'_>> {
    Ok(read_canonical_record(value, Some("map@1"))
        .map_err(|_| BAD_ENTRY)?
        .fields)
}

fn text<'a>(map: &Fields<'a>, key: &str) -> Form<&'a str> {
    match map.get(key) {
        Some(Value::Str(s)) => Ok(s),
        _ => Err(BAD_ENTRY),
    }
}

fn array(value: &Value) -> Form<&[Value]> {
    match value {
        Value::List(items) if !matches!(items.first(), Some(Value::Sym(_))) => Ok(items),
        _ => Err(BAD_ENTRY),
    }
}

fn strings(value: &Value) -> Form<Vec<String>> {
    let mut result = Vec::new();
    for item in array(value)? {
        let Value::Str(s) = item else {
            return Err(BAD_ENTRY);
        };
        if result.last().is_some_and(|prev| prev >= s) {
            return Err(BAD_ENTRY);
        }
        result.push(s.clone());
    }
    Ok(result)
}

fn valid_base64(text: &str, max: usize) -> bool {
    // The shared Base64 decoder rejects missing padding and nonzero pad bits.
    !text.is_empty()
        && text.len() <= max.div_ceil(3) * 4
        && decode_base64(text).is_ok_and(|bytes| bytes.len() <= max)
}

fn attestations(value: &Value) -> Form<Vec<AttestationItem>> {
    let items = array(value)?;
    if !(1..=MAX_ATTESTATIONS).contains(&items.len()) {
        return Err(BAD_ENTRY);
    }
    let mut result: Vec<AttestationItem> = Vec::with_capacity(items.len());
    for item in items {
        let map = fields(item)?;
        let key = text(&map, "key")?;
        let format = text(&map, "format")?;
        let blob = text(&map, "blobBase64")?;
        let chain = map.get("intermediatesBase64");
        if map.len() != 3 + usize::from(chain.is_some())
            || format != "ssh-sk-attest-v01"
            || !valid_base64(blob, MAX_BLOB_BYTES)
            || result.last().is_some_and(|prev| prev.key.as_str() >= key)
        {
            return Err(BAD_ENTRY);
        }
        let intermediates_base64 = if let Some(chain) = chain {
            let certs = array(chain)?;
            if !(1..=MAX_INTERMEDIATES).contains(&certs.len()) {
                return Err(BAD_ENTRY);
            }
            // Issuer order matters here. Do not sort certificates by Base64.
            let mut encoded = Vec::new();
            for cert in certs {
                let Value::Str(s) = cert else {
                    return Err(BAD_ENTRY);
                };
                if !valid_base64(s, MAX_CERT_BYTES) {
                    return Err(BAD_ENTRY);
                }
                encoded.push(s.clone());
            }
            Some(encoded)
        } else {
            None
        };
        result.push(AttestationItem {
            key: key.into(),
            format: format.into(),
            blob_base64: blob.into(),
            intermediates_base64,
        });
    }
    Ok(result)
}

fn guardians(value: &Value) -> Form<Guardians> {
    let map = fields(value)?;
    let Some(Value::Int(n)) = map.get("threshold") else {
        return Err(BAD_ENTRY);
    };
    let members = strings(map.get("members").ok_or(BAD_ENTRY)?)?;
    let threshold = usize::try_from(*n).map_err(|_| BAD_ENTRY)?;
    if map.len() != 2
        || !(MIN_GUARDIANS..=MAX_GUARDIANS).contains(&members.len())
        || !(MIN_GUARDIANS..=members.len()).contains(&threshold)
        || !members.iter().all(|id| is_valid_keylog_id(id))
    {
        return Err(BAD_ENTRY);
    }
    Ok(Guardians { threshold, members })
}

fn guardian_signers(value: &Value) -> Form<Vec<GuardianSigner>> {
    let items = array(value)?;
    if !(MIN_GUARDIANS..=MAX_GUARDIANS).contains(&items.len()) {
        return Err(BAD_ENTRY);
    }
    let mut result: Vec<GuardianSigner> = Vec::with_capacity(items.len());
    for item in items {
        let map = fields(item)?;
        let person = text(&map, "person")?;
        let keylog = text(&map, "keylog")?;
        if map.len() != 2
            || !is_valid_keylog_id(person)
            || !is_valid_keylog_id(keylog)
            || result
                .last()
                .is_some_and(|prev| prev.person.as_str() >= person)
        {
            return Err(BAD_ENTRY);
        }
        result.push(GuardianSigner {
            person: person.into(),
            keylog: keylog.into(),
        });
    }
    Ok(result)
}

fn anchors(value: &Value) -> Form<Vec<Anchor>> {
    let items = array(value)?;
    if !(1..=MAX_ANCHORS).contains(&items.len()) {
        return Err(BAD_ENTRY);
    }
    let mut result: Vec<Anchor> = Vec::with_capacity(items.len());
    for item in items {
        let map = fields(item)?;
        let id = text(&map, "id")?;
        let slot = text(&map, "slot")?;
        if map.len() != 2
            || !is_valid_stmt_id(id)
            || !is_valid_slot_id(slot)
            || result.last().is_some_and(|prev| prev.id.as_str() >= id)
        {
            return Err(BAD_ENTRY);
        }
        result.push(Anchor {
            id: id.into(),
            slot: slot.into(),
        });
    }
    Ok(result)
}

fn entry_form(value: &Value) -> Form<KeylogEntry> {
    let map = fields(value)?;
    if map.keys().any(|key| {
        !matches!(
            *key,
            "v" | "kind"
                | "seq"
                | "previous"
                | "devices"
                | "next"
                | "retain"
                | "suites"
                | "reveals"
                | "nextThreshold"
                | "nextRequiredSuites"
                | "guardians"
                | "guardianSigners"
                | "attestations"
                | "anchors"
        )
    }) {
        return Err(BAD_ENTRY);
    }
    let kind = text(&map, "kind")?;
    if !matches!(map.get("v"), Some(Value::Int(2)))
        || !matches!(kind, "inception" | "rotation" | "guardian-rotation")
    {
        return Err(BAD_ENTRY);
    }
    let Some(Value::Int(seq)) = map.get("seq") else {
        return Err(BAD_ENTRY);
    };
    let previous = match map.get("previous") {
        Some(Value::Null) => None,
        Some(Value::Str(id)) if is_valid_keylog_id(id) => Some(id.clone()),
        _ => return Err(BAD_ENTRY),
    };
    let required_list = |key| strings(map.get(key).ok_or(BAD_ENTRY)?);
    let devices = required_list("devices")?;
    let next = required_list("next")?;
    let retain = required_list("retain")?;
    let suites = required_list("suites")?;
    if !next.iter().all(|id| {
        id.strip_prefix("sha384:")
            .is_some_and(|hex| is_lower_hex(hex, 96))
    }) || !retain.iter().all(|id| is_valid_stmt_id(id))
    {
        return Err(BAD_ENTRY);
    }

    let reveals = map.get("reveals").map(|v| strings(v)).transpose()?;
    if reveals
        .as_ref()
        .is_some_and(|keys| !(1..=MAX_ENTRY_NEXT).contains(&keys.len()))
    {
        return Err(BAD_ENTRY);
    }
    let next_threshold = match map.get("nextThreshold") {
        None => None,
        Some(Value::Int(n)) if (2..=next.len() as i64).contains(n) => Some(*n as usize),
        _ => return Err(BAD_ENTRY),
    };
    let next_required_suites = map
        .get("nextRequiredSuites")
        .map(|v| strings(v))
        .transpose()?;
    if let Some(required) = &next_required_suites {
        if !(1..=next.len().min(MAX_ENTRY_SUITES)).contains(&required.len())
            || !required.iter().all(|s| {
                suite_info(s).is_some_and(|info| info.id == s.as_str() && info.allows_recovery())
            })
        {
            return Err(BAD_ENTRY);
        }
    }
    Ok(KeylogEntry {
        v: 2,
        kind: kind.into(),
        seq: *seq,
        previous,
        devices,
        next,
        retain,
        suites,
        reveals,
        next_threshold,
        next_required_suites,
        guardians: map.get("guardians").map(|v| guardians(v)).transpose()?,
        guardian_signers: map
            .get("guardianSigners")
            .map(|v| guardian_signers(v))
            .transpose()?,
        attestations: map
            .get("attestations")
            .map(|v| attestations(v))
            .transpose()?,
        anchors: map.get("anchors").map(|v| anchors(v)).transpose()?,
    })
}

/// Decode the exact v2 wire shape. Inception and rotation rules are applied
/// later by the log verifier, after the record bytes have passed this check.
pub fn decode_keylog_entry(bytes: &[u8]) -> Result<KeylogEntry, String> {
    if bytes.len() > MAX_ENTRY_BYTES {
        return Err("An entry of the key log is too large.".into());
    }
    let value = decode_canonical(bytes).map_err(record_error)?;
    validate_canonical_maps(&value).map_err(record_error)?;
    if !record_value(&value)? || encode_canonical(&value).map_err(record_error)? != bytes {
        return Err(NONCANONICAL.into());
    }
    entry_form(&value).map_err(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> KeylogEntry {
        KeylogEntry {
            v: 2,
            kind: "inception".into(),
            seq: 0,
            previous: None,
            devices: vec!["device".into()],
            next: vec![
                format!("sha384:{}", "a".repeat(96)),
                format!("sha384:{}", "b".repeat(96)),
            ],
            retain: vec![],
            suites: vec!["ssh-ed25519".into()],
            reveals: None,
            next_threshold: None,
            next_required_suites: None,
            guardians: None,
            guardian_signers: None,
            attestations: None,
            anchors: None,
        }
    }

    fn roundtrip(entry: &KeylogEntry) -> Result<KeylogEntry, String> {
        decode_keylog_entry(&encode_keylog_entry(entry)?)
    }

    #[test]
    fn inception_omits_all_optional_fields_and_rejects_unknown_or_null_fields() {
        let bytes = encode_keylog_entry(&entry()).unwrap();
        let value = decode_canonical(&bytes).unwrap();
        let rec = read_canonical_record(&value, Some("map@1")).unwrap();
        assert_eq!(
            rec.keys,
            ["devices", "kind", "next", "previous", "retain", "seq", "suites", "v"]
        );
        assert_eq!(decode_keylog_entry(&bytes).unwrap(), entry());
        for added in [
            "reveal",
            "reveals",
            "nextThreshold",
            "attestations",
            "anchors",
            "guardians",
            "guardianSigners",
            "unknown",
        ] {
            let fields = rec
                .fields
                .iter()
                .map(|(&name, &value)| (name, value.clone()));
            let bad = c_record("map@1", fields.chain([(added, Value::Null)])).unwrap();
            let bytes = encode_canonical(&bad).unwrap();
            assert_eq!(decode_keylog_entry(&bytes).unwrap_err(), BAD_ENTRY);
        }
    }

    #[test]
    fn rotation_preserves_chain_order_and_all_optional_fields() {
        let mut e = entry();
        e.kind = "rotation".into();
        e.seq = 1;
        e.previous = Some(format!("keylog1:{}", "c".repeat(64)));
        e.reveals = Some(vec!["first".into(), "second".into()]);
        e.next_threshold = Some(2);
        e.next_required_suites = Some(vec!["ssh-ed25519".into()]);
        e.anchors = Some(vec![Anchor {
            id: format!("stmt1:{}", "a".repeat(64)),
            slot: format!("slot1:{}", "b".repeat(64)),
        }]);
        let mut item = AttestationItem {
            key: "device".into(),
            format: "ssh-sk-attest-v01".into(),
            blob_base64: "AQ==".into(),
            intermediates_base64: None,
        };
        assert!(item.to_json().get("intermediatesBase64").is_none());
        item.intermediates_base64 = Some(vec!["Ag==".into(), "AQ==".into()]);
        e.attestations = Some(vec![item.clone()]);
        assert_eq!(roundtrip(&e).unwrap(), e);
        item.blob_base64 = "AR==".into();
        e.attestations = Some(vec![item]);
        assert_eq!(roundtrip(&e).unwrap_err(), BAD_ENTRY);
    }

    #[test]
    fn reject_noncanonical_lists_thresholds_and_recovery_suites() {
        for update in [
            KeylogEntry { v: 1, ..entry() },
            KeylogEntry {
                kind: "other-rotation".into(),
                ..entry()
            },
            KeylogEntry {
                devices: vec!["z".into(), "a".into()],
                ..entry()
            },
            KeylogEntry {
                next: vec![format!("sha256:{}", "a".repeat(64))],
                ..entry()
            },
            KeylogEntry {
                reveals: Some(vec![]),
                ..entry()
            },
            KeylogEntry {
                reveals: Some(vec!["same".into(), "same".into()]),
                ..entry()
            },
            KeylogEntry {
                next_threshold: Some(1),
                ..entry()
            },
            KeylogEntry {
                next_threshold: Some(3),
                ..entry()
            },
            KeylogEntry {
                next_required_suites: Some(vec![]),
                ..entry()
            },
            KeylogEntry {
                next_required_suites: Some(vec!["ssh-ed25519 extra".into()]),
                ..entry()
            },
            KeylogEntry {
                next_required_suites: Some(vec![crate::suites::WEBAUTHN_SK_P256.into()]),
                ..entry()
            },
        ] {
            assert_eq!(roundtrip(&update).unwrap_err(), BAD_ENTRY);
        }
    }

    fn log_id(n: usize) -> String {
        format!("keylog1:{n:064x}")
    }

    fn signer(n: usize) -> GuardianSigner {
        // Heads are deliberately in the reverse order of their owners.
        GuardianSigner {
            person: log_id(n),
            keylog: log_id(100 - n),
        }
    }

    #[test]
    fn guardian_rosters_and_pinned_heads_roundtrip_at_both_limits() {
        for count in [2, 16] {
            let e = KeylogEntry {
                kind: "guardian-rotation".into(),
                seq: 1,
                previous: Some(log_id(77)),
                next: vec![],
                guardians: Some(Guardians {
                    threshold: count,
                    members: (0..count).map(log_id).collect(),
                }),
                guardian_signers: Some((0..count).map(signer).collect()),
                ..entry()
            };
            assert_eq!(roundtrip(&e).unwrap(), e);
        }
    }

    #[test]
    fn guardian_threshold_and_roster_are_bounded_and_distinct() {
        for (threshold, members) in [
            (1, vec![log_id(1), log_id(2)]),
            (3, vec![log_id(1), log_id(2)]),
            (2, vec![log_id(1)]),
            (2, (0..17).map(log_id).collect()),
            (2, vec![log_id(1), log_id(1)]),
            (2, vec![log_id(2), log_id(1)]),
            (2, vec![log_id(1), "wrong".into()]),
        ] {
            let e = KeylogEntry {
                guardians: Some(Guardians { threshold, members }),
                ..entry()
            };
            assert_eq!(roundtrip(&e).unwrap_err(), BAD_ENTRY);
        }
    }

    #[test]
    fn signer_order_and_uniqueness_use_person_alone() {
        for signers in [
            vec![signer(1)],
            (0..17).map(signer).collect(),
            vec![signer(2), signer(1)],
            vec![
                signer(1),
                GuardianSigner {
                    person: log_id(1),
                    keylog: log_id(100),
                },
            ],
            vec![
                signer(1),
                GuardianSigner {
                    person: "wrong".into(),
                    ..signer(2)
                },
            ],
            vec![
                signer(1),
                GuardianSigner {
                    keylog: "wrong".into(),
                    ..signer(2)
                },
            ],
        ] {
            let e = KeylogEntry {
                kind: "guardian-rotation".into(),
                guardian_signers: Some(signers),
                ..entry()
            };
            assert_eq!(roundtrip(&e).unwrap_err(), BAD_ENTRY);
        }
    }

    #[test]
    fn guardian_fields_require_exact_record_shapes() {
        let id = |n| Value::Str(log_id(n));
        let first = c_record("map@1", [("person", id(1)), ("keylog", id(99))]).unwrap();
        for bad in [
            id(2),
            c_record("map@1", [("person", id(2))]).unwrap(),
            c_record(
                "map@1",
                [
                    ("person", id(2)),
                    ("keylog", id(98)),
                    ("extra", Value::Null),
                ],
            )
            .unwrap(),
        ] {
            assert_eq!(
                guardian_signers(&Value::List(vec![first.clone(), bad])).unwrap_err(),
                BAD_ENTRY
            );
        }
        let extra = c_record(
            "map@1",
            [
                ("threshold", Value::Int(2)),
                ("members", Value::List(vec![id(1), id(2)])),
                ("extra", Value::Null),
            ],
        )
        .unwrap();
        assert_eq!(guardians(&extra).unwrap_err(), BAD_ENTRY);
    }

    #[test]
    fn record_errors_precede_field_errors() {
        let error = |value| decode_keylog_entry(&encode_canonical(&value).unwrap()).unwrap_err();
        assert_eq!(error(Value::Int(MAX_SAFE + 1)), NONCANONICAL);
        assert_eq!(error(Value::Num(2.0)), NONCANONICAL);
        assert_eq!(error(Value::Num(0.5)), WHOLE_NUMBERS);
        assert_eq!(
            error(Value::Str("e\u{301}".into())),
            "A text of a record must be in the form NFC."
        );
        assert_eq!(
            decode_keylog_entry(&vec![0; MAX_ENTRY_BYTES + 1]).unwrap_err(),
            "An entry of the key log is too large."
        );
    }
}
