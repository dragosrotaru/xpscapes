//! Pure-Rust verifier for XP Scapes ownership policies (`policy1:`), releases (`stmt1:`),
//! key logs (`keylog1:`), freshness/conflict-resolution rules, and kept-chain hash walks (`chain_after`).
//!
//! Matches:
//! - `packages/protocol/src/modules/release/_domain/policy.ts`
//! - `packages/protocol/src/modules/release/_domain/release.ts`
//! - `packages/protocol/src/modules/release/_domain/record.ts`
//! - `packages/protocol/src/modules/identity/_domain/keylog.ts`
//!
//! Zero external dependencies (`std` only).

use crate::devices::{independent_with, might_share, Approvals, Devices};
use std::collections::{BTreeMap, BTreeSet};

use crate::codec::JsonValue;
use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalError,
    CanonicalRecord, CanonicalValue,
};
use crate::rotation::{
    decode_rotation, Candidate, Need, Step, MAX_CHANGES, MAX_RECORDS, MAX_ROTATION_BYTES,
};
#[cfg(test)]
use crate::sha256::keylog_id;
use crate::sha256::{
    is_lower_hex, is_valid_keylog_id, is_valid_policy_id, is_valid_sha256_id, is_valid_stmt_id,
    is_valid_tree_id, policy_id_from_bytes, statement_id,
};
use crate::sshsig::{key_line, read_public_key, verify_signature, SshSigPolicy, SshSigResult};

pub const RELEASE_NAMESPACE: &str = "xpscapes-release@1";
pub const KEYLOG_NAMESPACE: &str = "xpscapes-keylog@1";
pub const MAX_RELEASE_BYTES: usize = 64 * 1024;
pub const MAX_RELEASE_SIGNATURES: usize = 64;
pub const MAX_LATER: usize = 65_536;
pub const MAX_POLICY_OWNERS: usize = 16;
pub const MAX_POLICY_SUITES: usize = 6;
pub const MAX_LOG_ENTRIES: usize = 128;
pub const MAX_ENTRY_BYTES: usize = 65_536;
pub const MAX_ENTRY_SIGNATURES: usize = 112;
pub const MAX_ROTATION_SIGNATURES: usize = 32;
pub const MAX_ENTRY_SIGNATURE_TEXT_TOTAL: usize = 1_048_576;
pub const MAX_ENTRY_SUITES: usize = 6;
pub const MAX_ENTRY_SIGNATURE_CHARS: usize = 32_768;
pub const MAX_ENTRY_DEVICES: usize = 16;
pub const MAX_ENTRY_NEXT: usize = 16;
pub const MAX_ANCHORS: usize = 64;
pub const MAX_TRUSTED_LOGS: usize = 4096;
pub const MAX_OFFERED_LOGS: usize = 4096;
const MAX_SAFE_INT: i64 = (1i64 << 53) - 1;

fn policy_suite(name: &str) -> bool {
    crate::suites::suite_info(name)
        .is_some_and(|suite| suite.id == name && suite.allows_policy_rotation())
}

fn strictly_ascending_utf8(list: &[String]) -> bool {
    list.windows(2).all(|w| w[0].as_bytes() < w[1].as_bytes())
}

const POLICY_CONTENT_KEYS: [&str; 9] = [
    "owners",
    "threshold",
    "version",
    "chain",
    "requiredSuites",
    "requireAttested",
    "requireSourceTree",
    "forbidGuardians",
    "headSigners",
];

fn is_safe_int(n: i64) -> bool {
    (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n)
}

fn json_safe_i64(val: &JsonValue) -> Option<i64> {
    match val {
        JsonValue::Number(f)
            if f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INT as f64 =>
        {
            Some(*f as i64)
        }
        _ => None,
    }
}

pub(crate) fn is_valid_name(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= 512
        && !value.chars().any(char::is_control)
        && crate::tree::is_nfc(value)
}

/// People who sign the current list of delegations. They cannot own this policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadSigners {
    pub owners: Vec<String>,
    pub threshold: i64,
}

/// Canonical content of an ownership policy (without its `id`), matching `policy.ts` `PolicyContent`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyContent {
    pub owners: Vec<String>,
    pub threshold: i64,
    pub version: Option<i64>,
    pub chain: Option<String>,
    pub required_suites: Option<Vec<String>>,
    pub require_attested: Option<bool>,
    pub require_source_tree: Option<bool>,
    pub forbid_guardians: Option<bool>,
    pub head_signers: Option<HeadSigners>,
}

/// Ownership policy together with its `policy1:` ID, matching `release.ts` `OwnerPolicy`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerPolicy {
    pub id: String,
    pub content: PolicyContent,
}

fn distinct_json_texts(
    val: &JsonValue,
    max: usize,
    predicate: impl Fn(&str) -> bool,
) -> Option<Vec<String>> {
    let arr = val.as_array()?;
    if arr.len() > max {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str()?;
        if !predicate(s) || !seen.insert(s) {
            return None;
        }
        out.push(s.to_owned());
    }
    Some(out)
}

const HEAD_FORM: &str =
    "headSigners is not an object with exactly the fields owners and threshold.";
const HEAD_OWNERS: &str = "The head signers are not 1 to 16 distinct key log IDs.";
const HEAD_ORDER: &str = "The head signers are not sorted by their UTF-8 bytes.";
const HEAD_THRESHOLD: &str =
    "The threshold of the head signers is not a whole number from 1 to the number of head signers.";

impl HeadSigners {
    fn check_list(owners: &[String]) -> Result<(), &'static str> {
        if !(1..=MAX_POLICY_OWNERS).contains(&owners.len())
            || !owners.iter().all(|owner| is_valid_keylog_id(owner))
            || owners.iter().collect::<BTreeSet<_>>().len() != owners.len()
        {
            return Err(HEAD_OWNERS);
        }
        if !strictly_ascending_utf8(owners) {
            return Err(HEAD_ORDER);
        }
        Ok(())
    }

    fn problem(&self, policy_owners: &[String]) -> Option<String> {
        match Self::check_list(&self.owners) {
            Err(reason) => Some(reason.into()),
            Ok(()) => self.threshold_or_overlap_problem(policy_owners),
        }
    }

    fn threshold_or_overlap_problem(&self, policy_owners: &[String]) -> Option<String> {
        if self.threshold < 1 || self.threshold > self.owners.len() as i64 {
            return Some(HEAD_THRESHOLD.into());
        }
        if self
            .owners
            .iter()
            .any(|owner| policy_owners.contains(owner))
        {
            return Some("headSigners: an owner cannot sign heads".into());
        }
        None
    }
}

/// Check the exact fields, then the signer list, before reading the threshold.
/// The policy validator checks the threshold range and overlap with owners.
pub fn parse_head_signers_json(value: &JsonValue) -> Result<HeadSigners, String> {
    let fields = value.as_object().ok_or(HEAD_FORM)?;
    if fields.len() != 2 {
        return Err(HEAD_FORM.into());
    }
    let threshold = value.get("threshold").ok_or(HEAD_FORM)?;
    let owners = value
        .get("owners")
        .ok_or(HEAD_FORM)?
        .as_array()
        .filter(|owners| owners.len() <= MAX_POLICY_OWNERS)
        .ok_or(HEAD_OWNERS)?
        .iter()
        .map(|owner| owner.as_str().map(str::to_owned).ok_or(HEAD_OWNERS))
        .collect::<Result<Vec<_>, _>>()?;
    HeadSigners::check_list(&owners)?;
    let threshold = json_safe_i64(threshold).ok_or(HEAD_THRESHOLD)?;
    Ok(HeadSigners { owners, threshold })
}

/// Validate a JSON policy content object, returning `Some(reason)` on failure (matching `policy.ts` `policyProblem`).
pub fn policy_problem_json(content: &JsonValue) -> Option<String> {
    parse_policy_content_json(content).err()
}

/// Parse and validate a JSON policy without discarding optional fields.
pub fn parse_policy_content_json(content: &JsonValue) -> Result<PolicyContent, String> {
    let Some(entries) = content.as_object() else {
        return Err("The policy is not an object.".into());
    };
    let mut seen_keys = BTreeSet::new();
    for (key, _) in entries {
        if !POLICY_CONTENT_KEYS.contains(&key.as_str()) {
            return Err(format!("The policy has an unknown field \"{key}\"."));
        }
        if !seen_keys.insert(key.as_str()) {
            return Err(format!("The policy has a duplicate field \"{key}\"."));
        }
    }

    let owners = content
        .get("owners")
        .and_then(|v| distinct_json_texts(v, MAX_POLICY_OWNERS, is_valid_keylog_id));
    let Some(owners) = owners.filter(|o| !o.is_empty()) else {
        return Err(format!(
            "The owners are not 1 to {MAX_POLICY_OWNERS} distinct key log IDs."
        ));
    };
    if !strictly_ascending_utf8(&owners) {
        return Err("The owners are not sorted by their UTF-8 bytes.".into());
    }

    let threshold = content
        .get("threshold")
        .and_then(json_safe_i64)
        .filter(|&t| t >= 1 && t <= owners.len() as i64)
        .ok_or("The threshold is not a whole number from 1 to the number of owners.")?;

    let version_val = content.get("version");
    if let Some(v) = version_val {
        let Some(ver) = json_safe_i64(v).filter(|&n| n >= 1) else {
            return Err("The version is not a whole number of 2 or more.".into());
        };
        if ver == 1 {
            return Err("A genesis policy has no version field.".into());
        }
    }

    let chain_val = content.get("chain");
    if let Some(c) = chain_val {
        if !c.as_str().is_some_and(is_valid_policy_id) {
            return Err("The chain is not the ID of a policy.".into());
        }
    }
    if version_val.is_none() && chain_val.is_some() {
        return Err("A policy with a chain must have a version.".into());
    }
    if version_val.is_some() && chain_val.is_none() {
        return Err("A policy with a version must have a chain.".into());
    }

    let required_suites = if let Some(suites) = content.get("requiredSuites") {
        let Some(parsed) = distinct_json_texts(suites, MAX_POLICY_SUITES, policy_suite) else {
            return Err(format!(
                "The required suites are not at most {MAX_POLICY_SUITES} distinct key types."
            ));
        };
        if parsed.is_empty() {
            return Err(
                "The required suites are an empty list. Absent means that no suite is required."
                    .into(),
            );
        }
        if !strictly_ascending_utf8(&parsed) {
            return Err("The required suites are not sorted by their UTF-8 bytes.".into());
        }
        Some(parsed)
    } else {
        None
    };

    if let Some(v) = content.get("requireAttested") {
        if *v != JsonValue::Bool(true) {
            return Err("requireAttested is true or absent. Absent means false.".into());
        }
    }
    if let Some(v) = content.get("requireSourceTree") {
        if *v != JsonValue::Bool(true) {
            return Err("requireSourceTree is true or absent. Absent means false.".into());
        }
    }
    if let Some(v) = content.get("forbidGuardians") {
        if *v != JsonValue::Bool(false) {
            return Err("forbidGuardians is false or absent. Absent means true.".into());
        }
    }

    let head_signers = content
        .get("headSigners")
        .map(parse_head_signers_json)
        .transpose()?;
    if let Some(problem) = head_signers
        .as_ref()
        .and_then(|heads| heads.threshold_or_overlap_problem(&owners))
    {
        return Err(problem);
    }
    Ok(PolicyContent {
        owners,
        threshold,
        version: version_val.and_then(json_safe_i64),
        chain: chain_val.and_then(JsonValue::as_str).map(str::to_owned),
        required_suites,
        require_attested: content.get("requireAttested").and_then(JsonValue::as_bool),
        require_source_tree: content
            .get("requireSourceTree")
            .and_then(JsonValue::as_bool),
        forbid_guardians: content.get("forbidGuardians").and_then(JsonValue::as_bool),
        head_signers,
    })
}

/// Validate a typed `PolicyContent`, returning `Some(reason)` if invalid.
pub fn policy_problem(policy: &PolicyContent) -> Option<String> {
    if policy.owners.is_empty() || policy.owners.len() > MAX_POLICY_OWNERS {
        return Some(format!(
            "The owners are not 1 to {MAX_POLICY_OWNERS} distinct key log IDs."
        ));
    }
    let mut seen_owners = BTreeSet::new();
    for owner in &policy.owners {
        if !is_valid_keylog_id(owner) || !seen_owners.insert(owner.as_str()) {
            return Some(format!(
                "The owners are not 1 to {MAX_POLICY_OWNERS} distinct key log IDs."
            ));
        }
    }
    if !strictly_ascending_utf8(&policy.owners) {
        return Some("The owners are not sorted by their UTF-8 bytes.".into());
    }
    if policy.threshold < 1 || policy.threshold > policy.owners.len() as i64 {
        return Some("The threshold is not a whole number from 1 to the number of owners.".into());
    }
    if let Some(ver) = policy.version {
        if !is_safe_int(ver) || ver < 1 {
            return Some("The version is not a whole number of 2 or more.".into());
        }
        if ver == 1 {
            return Some("A genesis policy has no version field.".into());
        }
    }
    if let Some(chain) = &policy.chain {
        if !is_valid_policy_id(chain) {
            return Some("The chain is not the ID of a policy.".into());
        }
    }
    if policy.version.is_none() && policy.chain.is_some() {
        return Some("A policy with a chain must have a version.".into());
    }
    if policy.version.is_some() && policy.chain.is_none() {
        return Some("A policy with a version must have a chain.".into());
    }
    if let Some(suites) = &policy.required_suites {
        if suites.len() > MAX_POLICY_SUITES {
            return Some(format!(
                "The required suites are not at most {MAX_POLICY_SUITES} distinct key types."
            ));
        }
        let mut seen = BTreeSet::new();
        for s in suites {
            if !policy_suite(s) || !seen.insert(s.as_str()) {
                return Some(format!(
                    "The required suites are not at most {MAX_POLICY_SUITES} distinct key types."
                ));
            }
        }
        if suites.is_empty() {
            return Some(
                "The required suites are an empty list. Absent means that no suite is required."
                    .into(),
            );
        }
        if !strictly_ascending_utf8(suites) {
            return Some("The required suites are not sorted by their UTF-8 bytes.".into());
        }
    }
    if matches!(policy.require_attested, Some(false)) {
        return Some("requireAttested is true or absent. Absent means false.".into());
    }
    if matches!(policy.require_source_tree, Some(false)) {
        return Some("requireSourceTree is true or absent. Absent means false.".into());
    }
    if matches!(policy.forbid_guardians, Some(true)) {
        return Some("forbidGuardians is false or absent. Absent means true.".into());
    }
    policy
        .head_signers
        .as_ref()
        .and_then(|heads| heads.problem(&policy.owners))
}

/// Validates a policy transition (`policy.ts` `policyStep`): floors never turn off, change must not be a no-op,
/// warns on lowered threshold or removed required suite.
pub fn policy_step(before: &PolicyContent, next: &PolicyContent) -> Result<Vec<String>, String> {
    if before.require_attested == Some(true) && next.require_attested != Some(true) {
        return Err("The change turns off requireAttested. A change can never turn it off.".into());
    }
    if before.require_source_tree == Some(true) && next.require_source_tree != Some(true) {
        return Err(
            "The change turns off requireSourceTree. A change can never turn it off.".into(),
        );
    }
    if before.forbid_guardians.is_none() && next.forbid_guardians == Some(false) {
        return Err("The change allows guardians. A change can never allow them again.".into());
    }
    if before.owners == next.owners
        && before.threshold == next.threshold
        && before.head_signers == next.head_signers
        && before.required_suites == next.required_suites
        && (before.require_attested == Some(true)) == (next.require_attested == Some(true))
        && (before.require_source_tree == Some(true)) == (next.require_source_tree == Some(true))
        && before.forbid_guardians.unwrap_or(true) == next.forbid_guardians.unwrap_or(true)
    {
        return Err("The change does not change the policy.".into());
    }
    let mut warnings = Vec::new();
    if next.threshold < before.threshold {
        warnings.push(format!(
            "The number of owners who must sign a release goes down from {} to {}.",
            before.threshold, next.threshold
        ));
    }
    if let Some(before_suites) = &before.required_suites {
        let next_suites = next.required_suites.as_deref().unwrap_or(&[]);
        for suite in before_suites {
            if !next_suites.contains(suite) {
                warnings.push(format!(
                    "The policy no longer needs a signature of the type {suite}."
                ));
            }
        }
    }
    Ok(warnings)
}

/// Convert `PolicyContent` to canonical `map@1` without `v`/`kind` (for embedding inside `policy-rotate.next`).
pub fn policy_content_to_canonical(
    policy: &PolicyContent,
) -> Result<CanonicalValue, CanonicalError> {
    c_record("map@1", policy_fields(policy)?)
}

// An embedded policy and a standalone policy must commit to the same fields.
fn policy_fields(
    policy: &PolicyContent,
) -> Result<Vec<(&'static str, CanonicalValue)>, CanonicalError> {
    let people = |owners: &[String]| {
        CanonicalValue::List(owners.iter().cloned().map(CanonicalValue::Str).collect())
    };
    let mut fields = vec![
        ("owners", people(&policy.owners)),
        ("threshold", CanonicalValue::Int(policy.threshold)),
    ];
    if let Some(heads) = &policy.head_signers {
        fields.push((
            "headSigners",
            c_record(
                "map@1",
                [
                    ("owners", people(&heads.owners)),
                    ("threshold", CanonicalValue::Int(heads.threshold)),
                ],
            )?,
        ));
    }
    if let Some(version) = policy.version {
        fields.push(("version", CanonicalValue::Int(version)));
    }
    if let Some(chain) = &policy.chain {
        fields.push(("chain", CanonicalValue::Str(chain.clone())));
    }
    if let Some(suites) = &policy.required_suites {
        fields.push((
            "requiredSuites",
            CanonicalValue::List(
                suites
                    .iter()
                    .map(|s| CanonicalValue::Str(s.clone()))
                    .collect(),
            ),
        ));
    }
    if let Some(val) = policy.require_attested {
        fields.push(("requireAttested", CanonicalValue::Bool(val)));
    }
    if let Some(val) = policy.require_source_tree {
        fields.push(("requireSourceTree", CanonicalValue::Bool(val)));
    }
    if let Some(val) = policy.forbid_guardians {
        fields.push(("forbidGuardians", CanonicalValue::Bool(val)));
    }
    Ok(fields)
}

/// Decode `PolicyContent` from a canonical `map@1` value (without `v`/`kind`).
pub fn policy_content_from_canonical(value: &CanonicalValue) -> Result<PolicyContent, String> {
    let rec =
        read_canonical_record(value, Some("map@1")).map_err(|_| "The policy is not an object.")?;
    for &k in &rec.keys {
        if !POLICY_CONTENT_KEYS.contains(&k) {
            return Err(format!("The policy has an unknown field \"{k}\"."));
        }
    }
    policy_from_fields(&rec)
}

// Both policy formats use the same validation order. Convert only the types
// a policy can carry. No field accepts null, so a wrong type stays present
// and fails at its own check. A canonical float never counts as an integer.
fn policy_from_fields(rec: &CanonicalRecord<'_>) -> Result<PolicyContent, String> {
    fn field(value: &CanonicalValue) -> JsonValue {
        match value {
            CanonicalValue::Str(text) => JsonValue::String(text.clone()),
            CanonicalValue::Bool(flag) => JsonValue::Bool(*flag),
            CanonicalValue::Int(n) if is_safe_int(*n) => JsonValue::Number(*n as f64),
            CanonicalValue::List(items)
                if items.len() <= MAX_POLICY_OWNERS.max(MAX_POLICY_SUITES) =>
            {
                JsonValue::Array(
                    items
                        .iter()
                        .map(|v| match v {
                            CanonicalValue::Str(s) => JsonValue::String(s.clone()),
                            _ => JsonValue::Null,
                        })
                        .collect(),
                )
            }
            _ => JsonValue::Null,
        }
    }
    let mut fields = Vec::new();
    for (&key, &value) in &rec.fields {
        let parsed = match key {
            "v" | "kind" => continue, // Checked on the outer record only.
            "headSigners" => match read_canonical_record(value, Some("map@1")) {
                Ok(heads) if heads.keys == ["owners", "threshold"] => JsonValue::Object(
                    heads
                        .fields
                        .into_iter()
                        .map(|(k, v)| (k.to_owned(), field(v)))
                        .collect(),
                ),
                _ => JsonValue::Null,
            },
            _ => field(value),
        };
        fields.push((key.to_owned(), parsed));
    }
    parse_policy_content_json(&JsonValue::Object(fields))
}

/// Canonical `csexp1` bytes of an ownership policy (`map@1` with UTF-8 sorted keys).
pub fn policy_record(policy: &PolicyContent) -> Result<Vec<u8>, CanonicalError> {
    let mut fields = policy_fields(policy)?;
    fields.push(("v", CanonicalValue::Int(1)));
    fields.push(("kind", CanonicalValue::Str("policy".into())));
    let rec = c_record("map@1", fields)?;
    encode_canonical(&rec)
}

/// Ownership policy ID: `policy1:` + raw lowercase hex SHA-256 of `policy_record(policy)`.
pub fn policy_id(policy: &PolicyContent) -> Result<String, CanonicalError> {
    Ok(policy_id_from_bytes(&policy_record(policy)?))
}

/// Decode and validate a canonical `csexp1` ownership policy record, enforcing exact round-trip.
pub fn decode_policy_record(bytes: &[u8]) -> Result<PolicyContent, String> {
    let value = decode_canonical(bytes).map_err(|e| e.to_string())?;
    let rec = read_canonical_record(&value, Some("map@1")).map_err(|e| e.to_string())?;

    for &k in &rec.keys {
        if k != "v" && k != "kind" && !POLICY_CONTENT_KEYS.contains(&k) {
            return Err(format!("The policy has an unknown field \"{k}\"."));
        }
    }
    if !matches!(rec.fields.get("v"), Some(CanonicalValue::Int(1))) {
        return Err("Policy record v must be 1.".into());
    }
    if !matches!(rec.fields.get("kind"), Some(CanonicalValue::Str(s)) if s == "policy") {
        return Err("Policy record kind must be \"policy\".".into());
    }

    let content = policy_from_fields(&rec)?;
    let reencoded = policy_record(&content).map_err(|e| e.to_string())?;
    if reencoded != bytes {
        return Err("The record is not in its canonical form.".into());
    }
    Ok(content)
}

/// Source commit pointer inside a release record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseCommit {
    pub algorithm: String,
    pub id: String,
}

/// Owner + keylog head entry inside a release record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseSignerRef {
    pub person: String,
    pub keylog: String,
}

/// Release record matching `release.ts` `Release`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub v: i64,
    pub kind: String,
    pub project: String,
    pub branch: String,
    pub commit: ReleaseCommit,
    pub manifest: String,
    pub previous: Option<String>,
    pub sequence: i64,
    pub policy: String,
    pub policy_version: Option<i64>,
    pub policy_rotation: Option<String>,
    pub source_tree: Option<String>,
    pub resolves: Option<[String; 2]>,
    pub signers: Vec<ReleaseSignerRef>,
}

/// One detached SSHSIG signature of a release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseSignature {
    pub person: String,
    pub key: String,
    pub signature: String,
}

/// A saved position. A plain release has a null segment. The scoped reader
/// checks the segment before it asks the plain reader to follow an owner list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checkpoint {
    pub id: String,
    pub sequence: i64,
    pub rotation: Option<String>,
    pub segment: Option<String>,
}

pub(crate) const BAD_CHECKPOINT: &str = "The checkpoint of the reader is not valid.";

impl Checkpoint {
    pub(crate) fn plain(&self) -> bool {
        self.segment.is_none()
            && is_valid_stmt_id(&self.id)
            && self.sequence >= 0
            && is_safe_int(self.sequence)
            && self.rotation.as_deref().is_none_or(is_valid_stmt_id)
    }

    /// Require all four fields, including explicit nulls. Keep the distinction
    /// between a missing field and a release with no ownership change.
    pub fn from_json(value: &JsonValue) -> Result<Self, String> {
        if value.as_object().is_none_or(|fields| fields.len() != 4) {
            return Err(BAD_CHECKPOINT.into());
        }
        let optional_id = |name: &str| match value.get(name) {
            Some(JsonValue::Null) => Ok(None),
            Some(JsonValue::String(id)) if is_valid_stmt_id(id) => Ok(Some(id.clone())),
            _ => Err(BAD_CHECKPOINT),
        };
        let id = optional_id("id")?.ok_or(BAD_CHECKPOINT)?;
        let sequence = value
            .get("sequence")
            .and_then(json_safe_i64)
            .filter(|n| *n >= 0)
            .ok_or(BAD_CHECKPOINT)?;
        Ok(Self {
            id,
            sequence,
            rotation: optional_id("rotation")?,
            segment: optional_id("segment")?,
        })
    }
}

/// Compare two validated checkpoints before saving an accepted release.
/// A new grant can start a new list of owners. The release number continues.
pub fn checkpoint_moves(stored: Option<&Checkpoint>, next: &Checkpoint) -> Option<String> {
    let previous = stored?;
    if previous.segment.is_some() != next.segment.is_some() {
        return Some(
            "A checkpoint under a grant cannot become one without a grant, or the other way."
                .into(),
        );
    }
    if next.sequence < previous.sequence {
        return Some(format!(
            "You accepted release {} of this branch already. Release {} is older and cannot replace it.",
            previous.sequence, next.sequence
        ));
    }
    if next.sequence == previous.sequence && next != previous {
        return Some(format!(
            "You accepted another release {} of this branch already. Two releases with one number are a conflict: ask the owners.",
            previous.sequence
        ));
    }
    if previous.segment == next.segment && previous.rotation.is_some() && next.rotation.is_none() {
        return Some("You accepted a release under a change of owners. A release under the first policy cannot replace it.".into());
    }
    None
}

/// Freshness state matching `release.ts` `ReleaseCheck['freshness']`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Freshness {
    Unknown,
    Same,
    Next,
    Resolved,
    Jump,
    Fork,
    Rollback,
    Conflict,
}

impl Freshness {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Same => "same",
            Self::Next => "next",
            Self::Resolved => "resolved",
            Self::Jump => "jump",
            Self::Fork => "fork",
            Self::Rollback => "rollback",
            Self::Conflict => "conflict",
        }
    }
}

/// Parse a `Release` struct from JSON `fields` in `release-policy-v1.json`.
pub fn parse_release_json(val: &JsonValue) -> Result<Release, String> {
    let v = val
        .get("v")
        .and_then(json_safe_i64)
        .ok_or("Release JSON missing integer 'v'")?;
    let kind = val
        .get("kind")
        .and_then(JsonValue::as_str)
        .ok_or("Release JSON missing 'kind'")?
        .to_owned();
    let project = val
        .get("project")
        .and_then(JsonValue::as_str)
        .ok_or("Release JSON missing 'project'")?
        .to_owned();
    let branch = val
        .get("branch")
        .and_then(JsonValue::as_str)
        .ok_or("Release JSON missing 'branch'")?
        .to_owned();
    let commit_obj = val.get("commit").ok_or("Release JSON missing 'commit'")?;
    let commit = ReleaseCommit {
        algorithm: commit_obj
            .get("algorithm")
            .and_then(JsonValue::as_str)
            .ok_or("Release commit missing 'algorithm'")?
            .to_owned(),
        id: commit_obj
            .get("id")
            .and_then(JsonValue::as_str)
            .ok_or("Release commit missing 'id'")?
            .to_owned(),
    };
    let manifest = val
        .get("manifest")
        .and_then(JsonValue::as_str)
        .ok_or("Release JSON missing 'manifest'")?
        .to_owned();
    let previous = match val.get("previous") {
        Some(JsonValue::Null) => None,
        Some(JsonValue::String(s)) => Some(s.clone()),
        _ => return Err("Release JSON 'previous' must be string or null".into()),
    };
    let sequence = val
        .get("sequence")
        .and_then(json_safe_i64)
        .ok_or("Release JSON missing integer 'sequence'")?;
    let policy = val
        .get("policy")
        .and_then(JsonValue::as_str)
        .ok_or("Release JSON missing 'policy'")?
        .to_owned();
    let policy_version = match val.get("policyVersion") {
        None => None,
        Some(v) => Some(json_safe_i64(v).ok_or("Release JSON 'policyVersion' must be int")?),
    };
    let policy_rotation = match val.get("policyRotation") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .ok_or("Release JSON 'policyRotation' must be string")?
                .to_owned(),
        ),
    };
    let source_tree = match val.get("sourceTree") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .ok_or("Release JSON 'sourceTree' must be string")?
                .to_owned(),
        ),
    };
    let resolves = match val.get("resolves") {
        None => None,
        Some(v) => {
            let arr = v
                .as_array()
                .ok_or("Release JSON 'resolves' must be an array")?;
            if arr.len() != 2 {
                return Err("Release JSON 'resolves' must have 2 elements".into());
            }
            Some([
                arr[0]
                    .as_str()
                    .ok_or("resolves[0] must be string")?
                    .to_owned(),
                arr[1]
                    .as_str()
                    .ok_or("resolves[1] must be string")?
                    .to_owned(),
            ])
        }
    };
    let signers_arr = val
        .get("signers")
        .and_then(JsonValue::as_array)
        .ok_or("Release JSON missing 'signers'")?;
    let mut signers = Vec::with_capacity(signers_arr.len());
    for s in signers_arr {
        signers.push(ReleaseSignerRef {
            person: s
                .get("person")
                .and_then(JsonValue::as_str)
                .ok_or("Signer missing 'person'")?
                .to_owned(),
            keylog: s
                .get("keylog")
                .and_then(JsonValue::as_str)
                .ok_or("Signer missing 'keylog'")?
                .to_owned(),
        });
    }

    Ok(Release {
        v,
        kind,
        project,
        branch,
        commit,
        manifest,
        previous,
        sequence,
        policy,
        policy_version,
        policy_rotation,
        source_tree,
        resolves,
        signers,
    })
}

/// Encode a `Release` into canonical `csexp1` bytes (`map@1` with UTF-8 sorted keys).
pub fn encode_release(release: &Release) -> Result<Vec<u8>, CanonicalError> {
    let commit_val = c_record(
        "map@1",
        [
            (
                "algorithm",
                CanonicalValue::Str(release.commit.algorithm.clone()),
            ),
            ("id", CanonicalValue::Str(release.commit.id.clone())),
        ],
    )?;

    let mut signer_vals = Vec::with_capacity(release.signers.len());
    for s in &release.signers {
        signer_vals.push(c_record(
            "map@1",
            [
                ("person", CanonicalValue::Str(s.person.clone())),
                ("keylog", CanonicalValue::Str(s.keylog.clone())),
            ],
        )?);
    }

    let mut fields: Vec<(&str, CanonicalValue)> = vec![
        ("v", CanonicalValue::Int(release.v)),
        ("kind", CanonicalValue::Str(release.kind.clone())),
        ("project", CanonicalValue::Str(release.project.clone())),
        ("branch", CanonicalValue::Str(release.branch.clone())),
        ("commit", commit_val),
        ("manifest", CanonicalValue::Str(release.manifest.clone())),
        (
            "previous",
            match &release.previous {
                Some(p) => CanonicalValue::Str(p.clone()),
                None => CanonicalValue::Null,
            },
        ),
        ("sequence", CanonicalValue::Int(release.sequence)),
        ("policy", CanonicalValue::Str(release.policy.clone())),
        ("signers", CanonicalValue::List(signer_vals)),
    ];
    if let Some(pv) = release.policy_version {
        fields.push(("policyVersion", CanonicalValue::Int(pv)));
    }
    if let Some(pr) = &release.policy_rotation {
        fields.push(("policyRotation", CanonicalValue::Str(pr.clone())));
    }
    if let Some(st) = &release.source_tree {
        fields.push(("sourceTree", CanonicalValue::Str(st.clone())));
    }
    if let Some([a, b]) = &release.resolves {
        fields.push((
            "resolves",
            CanonicalValue::List(vec![
                CanonicalValue::Str(a.clone()),
                CanonicalValue::Str(b.clone()),
            ]),
        ));
    }

    let rec = c_record("map@1", fields)?;
    encode_canonical(&rec)
}

/// Decode and strictly validate a canonical `csexp1` release record (exact parity with `release.ts` `decodeRelease`).
pub fn decode_release(bytes: &[u8]) -> Result<Release, String> {
    let value = decode_canonical(bytes).map_err(|e| e.to_string())?;
    let rec = read_canonical_record(&value, Some("map@1")).map_err(|e| e.to_string())?;
    release_fields(rec, bytes)
}

const BAD_FIELDS: &str = "The record does not have the fields of a release.";

/// A scoped refusal has one public message for an unreadable release.
/// Keep detailed codec errors available to the ordinary record reader.
pub(crate) fn decode_scoped_release(bytes: &[u8]) -> Result<Release, String> {
    let value = decode_canonical(bytes).map_err(|_| BAD_FIELDS)?;
    let rec = read_canonical_record(&value, Some("map@1")).map_err(|_| BAD_FIELDS)?;
    release_fields(rec, bytes)
}

fn release_fields(rec: CanonicalRecord<'_>, bytes: &[u8]) -> Result<Release, String> {
    let v = match rec.fields.get("v") {
        Some(CanonicalValue::Int(1)) => 1,
        _ => return Err(BAD_FIELDS.into()),
    };
    let kind = match rec.fields.get("kind") {
        Some(CanonicalValue::Str(s)) if s == "release" => s.clone(),
        _ => return Err(BAD_FIELDS.into()),
    };
    let project = match rec.fields.get("project") {
        Some(CanonicalValue::Str(s)) if is_valid_name(s) => s.clone(),
        _ => return Err(BAD_FIELDS.into()),
    };
    let branch = match rec.fields.get("branch") {
        Some(CanonicalValue::Str(s)) if is_valid_name(s) => s.clone(),
        _ => return Err(BAD_FIELDS.into()),
    };

    let commit = match rec.fields.get("commit") {
        Some(cval) => {
            let crec = read_canonical_record(cval, Some("map@1")).map_err(|_| BAD_FIELDS)?;
            if crec.keys.len() != 2 {
                return Err(BAD_FIELDS.into());
            }
            let alg = match crec.fields.get("algorithm") {
                Some(CanonicalValue::Str(s)) => s.as_str(),
                _ => return Err(BAD_FIELDS.into()),
            };
            let id = match crec.fields.get("id") {
                Some(CanonicalValue::Str(s)) => s.as_str(),
                _ => return Err(BAD_FIELDS.into()),
            };
            let valid = (alg == "sha1" && is_lower_hex(id, 40))
                || (alg == "sha256" && is_lower_hex(id, 64));
            if !valid {
                return Err(BAD_FIELDS.into());
            }
            ReleaseCommit {
                algorithm: alg.to_owned(),
                id: id.to_owned(),
            }
        }
        None => return Err(BAD_FIELDS.into()),
    };

    let manifest = match rec.fields.get("manifest") {
        Some(CanonicalValue::Str(s)) if is_valid_sha256_id(s) => s.clone(),
        _ => return Err(BAD_FIELDS.into()),
    };

    let sequence = match rec.fields.get("sequence") {
        Some(CanonicalValue::Int(n)) if *n >= 0 && is_safe_int(*n) => *n,
        _ => return Err(BAD_FIELDS.into()),
    };

    let previous = match rec.fields.get("previous") {
        Some(CanonicalValue::Null) => None,
        Some(CanonicalValue::Str(s)) if is_valid_stmt_id(s) => Some(s.clone()),
        _ => return Err(BAD_FIELDS.into()),
    };
    if (sequence == 0) != previous.is_none() {
        return Err(BAD_FIELDS.into());
    }

    let policy = match rec.fields.get("policy") {
        Some(CanonicalValue::Str(s)) if is_valid_name(s) => s.clone(),
        _ => return Err(BAD_FIELDS.into()),
    };

    let policy_version = match rec.fields.get("policyVersion") {
        None => None,
        Some(CanonicalValue::Int(n)) if *n >= 2 && is_safe_int(*n) => Some(*n),
        _ => return Err(BAD_FIELDS.into()),
    };

    let policy_rotation = match rec.fields.get("policyRotation") {
        None => None,
        Some(CanonicalValue::Str(s)) if policy_version.is_some() && is_valid_stmt_id(s) => {
            Some(s.clone())
        }
        _ => return Err(BAD_FIELDS.into()),
    };

    let source_tree = match rec.fields.get("sourceTree") {
        None => None,
        Some(CanonicalValue::Str(s)) if is_valid_tree_id(s) => Some(s.clone()),
        _ => return Err(BAD_FIELDS.into()),
    };

    let resolves = match rec.fields.get("resolves") {
        None => None,
        Some(CanonicalValue::List(items)) if items.len() == 2 => match (&items[0], &items[1]) {
            (CanonicalValue::Str(a), CanonicalValue::Str(b))
                if is_valid_stmt_id(a) && is_valid_stmt_id(b) && a != b =>
            {
                Some([a.clone(), b.clone()])
            }
            _ => return Err(BAD_FIELDS.into()),
        },
        _ => return Err(BAD_FIELDS.into()),
    };

    let signers = match rec.fields.get("signers") {
        Some(CanonicalValue::List(items)) if !items.is_empty() => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let srec = read_canonical_record(item, Some("map@1")).map_err(|_| BAD_FIELDS)?;
                if srec.keys.len() != 2 {
                    return Err(BAD_FIELDS.into());
                }
                let person = match srec.fields.get("person") {
                    Some(CanonicalValue::Str(s)) if is_valid_keylog_id(s) => s.clone(),
                    _ => return Err(BAD_FIELDS.into()),
                };
                let keylog = match srec.fields.get("keylog") {
                    Some(CanonicalValue::Str(s)) if is_valid_keylog_id(s) => s.clone(),
                    _ => return Err(BAD_FIELDS.into()),
                };
                out.push(ReleaseSignerRef { person, keylog });
            }
            out
        }
        _ => return Err(BAD_FIELDS.into()),
    };

    let expected_keys = 10
        + usize::from(policy_version.is_some())
        + usize::from(policy_rotation.is_some())
        + usize::from(source_tree.is_some())
        + usize::from(resolves.is_some());
    if rec.keys.len() != expected_keys {
        return Err(BAD_FIELDS.into());
    }

    let mut people = BTreeSet::new();
    if !signers.iter().all(|s| people.insert(&s.person)) {
        return Err("The release names one signer twice.".into());
    }

    let release = Release {
        v,
        kind,
        project,
        branch,
        commit,
        manifest,
        previous,
        sequence,
        policy,
        policy_version,
        policy_rotation,
        source_tree,
        resolves,
        signers,
    };

    let reencoded = encode_release(&release).map_err(|e| e.to_string())?;
    if reencoded != bytes {
        return Err("The record is not in its canonical form.".into());
    }

    Ok(release)
}

/// Pure-Rust implementation of `release.ts` `chainAfter`.
///
/// Walks `later` in order (up to `MAX_LATER = 65_536`), returning the set of `stmt1:` IDs
/// that provably follow `id` on `(project, branch)` starting at `start_sequence`.
/// Stops immediately at the first record that exceeds `MAX_RELEASE_BYTES`, fails `decode_release`,
/// or breaks `previous == before`, `sequence == prev_seq + 1`, `project`, or `branch`.
pub fn chain_after(
    id: &str,
    project: &str,
    branch: &str,
    start_sequence: i64,
    later: &[&[u8]],
) -> BTreeSet<String> {
    let mut after = BTreeSet::new();
    let mut before = id.to_owned();
    let mut sequence = start_sequence;

    for &bytes in later.iter().take(MAX_LATER) {
        if bytes.len() > MAX_RELEASE_BYTES {
            break;
        }
        let Ok(next) = decode_release(bytes) else {
            break;
        };
        if next.previous.as_deref() != Some(before.as_str())
            || next.sequence != sequence + 1
            || next.project != project
            || next.branch != branch
        {
            break;
        }
        before = statement_id(bytes);
        sequence = next.sequence;
        after.insert(before.clone());
    }

    after
}

fn release_freshness(id: &str, release: &Release, checkpoint: Option<&Checkpoint>) -> Freshness {
    let Some(cp) = checkpoint else {
        return Freshness::Unknown;
    };
    if release.sequence == cp.sequence {
        if id == cp.id {
            Freshness::Same
        } else {
            Freshness::Conflict
        }
    } else if release.sequence < cp.sequence {
        Freshness::Rollback
    } else if release.sequence > cp.sequence.saturating_add(1) {
        Freshness::Jump
    } else if release.previous.as_deref() == Some(cp.id.as_str()) {
        Freshness::Next
    } else {
        match (&release.resolves, &release.previous) {
            (Some([a, b]), Some(prev))
                if (a == &cp.id || b == &cp.id) && (a == prev || b == prev) =>
            {
                Freshness::Resolved
            }
            _ => Freshness::Fork,
        }
    }
}

fn resolution_problem(release: &Release, checkpoint: Option<&Checkpoint>) -> Option<&'static str> {
    let cp = checkpoint?;
    let [a, b] = release.resolves.as_ref()?;
    if release.sequence <= cp.sequence.saturating_add(1) && a != &cp.id && b != &cp.id {
        return Some("A conflict resolution must name the last accepted checkpoint alongside the competing tip.");
    }
    None
}

/// Compute freshness and apply the resolution checkpoint guard.
pub fn evaluate_freshness(
    id: &str,
    release: &Release,
    checkpoint: Option<&Checkpoint>,
) -> (Freshness, Option<&'static str>) {
    if let Some(reason) = resolution_problem(release, checkpoint) {
        return (Freshness::Conflict, Some(reason));
    }
    (release_freshness(id, release, checkpoint), None)
}

pub use crate::keylog::{
    verify_log, verify_log_with_options, KeylogError, LogState, SignedKeylogEntry,
    VerifiedKeylogEntry, VerifyLogOptions,
};
pub use crate::keylog_form::{
    decode_keylog_entry, encode_keylog_entry, Anchor, AttestationItem, GuardianSigner, Guardians,
    KeylogEntry,
};

/// Signer authorization check matching `keylog.ts` `signerAt`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignerCheck {
    Valid(usize),
    Invalid(&'static str),
    CannotVerify(&'static str),
}

pub fn signer_at(
    state: &LogState,
    head: &str,
    device: &str,
    statement: &str,
    covers: Option<&dyn Fn(&str) -> bool>,
) -> SignerCheck {
    let Some(at) = state.entries.iter().position(|e| e.id == head) else {
        return SignerCheck::CannotVerify(
            "The statement names a head that this copy of the log does not have.",
        );
    };
    let Ok(key) = key_line(device) else {
        return SignerCheck::Invalid("The key was not a device at that head.");
    };
    if !state.entries[at].entry.devices.contains(&key) {
        return SignerCheck::Invalid("The key was not a device at that head.");
    }
    for later in &state.entries[at + 1..] {
        if !later.entry.devices.contains(&key) {
            let kept = later.entry.retain.iter().any(|r| r == statement)
                || covers.is_some_and(|f| later.entry.retain.iter().any(|r| f(r)));
            return if kept {
                SignerCheck::Valid(at)
            } else {
                SignerCheck::Invalid(
                    "A later entry removed the key and did not keep this statement.",
                )
            };
        }
    }
    SignerCheck::Valid(at)
}

/// Relationship between two verified key logs (`keylog.ts` `compareLogs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogRelation {
    Same,
    Ahead,
    Behind,
    Conflict,
    OtherPerson,
}

pub fn compare_logs(a: &LogState, b: &LogState) -> LogRelation {
    if a.person != b.person {
        return LogRelation::OtherPerson;
    }
    let shared = a.entries.len().min(b.entries.len());
    for i in 0..shared {
        if a.entries[i].id != b.entries[i].id {
            return LogRelation::Conflict;
        }
    }
    if a.entries.len() == b.entries.len() {
        LogRelation::Same
    } else if a.entries.len() > b.entries.len() {
        LogRelation::Ahead
    } else {
        LogRelation::Behind
    }
}

#[derive(Debug, Clone)]
pub struct OfferedLog {
    pub state: LogState,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkedLog {
    pub person: String,
    pub at: usize,
    pub kept: bool,
    pub sources: Vec<String>,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct MergeLogsResult {
    pub logs: BTreeMap<String, LogState>,
    pub forked: Vec<ForkedLog>,
}

fn first_difference(a: &LogState, b: &LogState) -> usize {
    let shared = a.entries.len().min(b.entries.len());
    for i in 0..shared {
        if a.entries[i].id != b.entries[i].id {
            return i;
        }
    }
    shared
}

fn prefix_log(state: &LogState, len: usize) -> LogState {
    let entries = state.entries[..len].to_vec();
    let head = entries.last().unwrap().id.clone();
    // A fork can discard the entry that introduced a device. Keep evidence
    // only for devices that occur somewhere on the retained branch.
    let devices: BTreeSet<_> = entries
        .iter()
        .flat_map(|row| row.entry.devices.iter())
        .collect();
    let retain = |keys: &BTreeSet<String>| {
        keys.iter()
            .filter(|key| devices.contains(key))
            .cloned()
            .collect()
    };
    LogState {
        person: state.person.clone(),
        head,
        ever_had_guardians: crate::keylog::guardian_history(&entries),
        attested_devices: retain(&state.attested_devices),
        unrecognized_attestations: retain(&state.unrecognized_attestations),
        entries,
    }
}

fn check_copy(state: &LogState) -> Result<(), String> {
    if state.entries.is_empty() || state.entries.len() > MAX_LOG_ENTRIES {
        return Err(format!(
            "A copy of a key log must have 1 to {MAX_LOG_ENTRIES} entries."
        ));
    }
    if state.person != state.entries[0].id || state.head != state.entries.last().unwrap().id {
        return Err(
            "A copy of a key log must name its first entry as the person and its last entry as the head."
                .into(),
        );
    }
    Ok(())
}

const FREEZE_EXIT: &str =
    "To recover from a freeze, create a new key log and move the owners' policy to it.";

/// Report the actual entries at the split, even when a copy has a newer
/// head. An offer that splits later can share the held entry at this index.
fn guardian_fork_ids<'a>(
    at: usize,
    held: Option<&'a LogState>,
    copies: impl Iterator<Item = &'a LogState>,
) -> Option<String> {
    let mut guardian = false;
    let mut ids = BTreeSet::new();
    for copy in held.into_iter().chain(copies) {
        let row = &copy.entries[at];
        guardian |= row.entry.kind == "guardian-rotation" || row.entry.guardians.is_some();
        ids.insert(row.id.as_str());
    }
    guardian.then(|| ids.into_iter().collect::<Vec<_>>().join(", "))
}

/// Pure-Rust implementation of `keylog.ts` `mergeLogs` (first-seen trusted logs win on fork).
pub fn merge_logs(
    trusted: &BTreeMap<String, LogState>,
    offered: &[OfferedLog],
    names: &BTreeMap<String, String>,
) -> Result<MergeLogsResult, String> {
    if trusted.len() > MAX_TRUSTED_LOGS {
        return Err(format!(
            "The reader holds more than {MAX_TRUSTED_LOGS} key logs."
        ));
    }
    if offered.len() > MAX_OFFERED_LOGS {
        return Err(format!(
            "The reader got more than {MAX_OFFERED_LOGS} copies of key logs. This is the limit."
        ));
    }
    for (person, state) in trusted {
        check_copy(state)?;
        if &state.person != person {
            return Err(format!(
                "The trusted copy for {person} is the key log of another person."
            ));
        }
    }

    struct CopyItem {
        state: LogState,
        sources: Vec<String>,
    }

    let mut by_person: BTreeMap<String, BTreeMap<String, CopyItem>> = BTreeMap::new();
    for item in offered {
        check_copy(&item.state)?;
        let heads = by_person.entry(item.state.person.clone()).or_default();
        let entry = heads
            .entry(item.state.head.clone())
            .or_insert_with(|| CopyItem {
                state: item.state.clone(),
                sources: Vec::new(),
            });
        entry.sources.push(item.source.clone());
    }

    let mut all_people: BTreeSet<String> = trusted.keys().cloned().collect();
    for person in by_person.keys() {
        all_people.insert(person.clone());
    }

    let mut logs: BTreeMap<String, LogState> = BTreeMap::new();
    let mut forked: Vec<ForkedLog> = Vec::new();

    let sources_of = |items: &[&CopyItem]| -> Vec<String> {
        let set: BTreeSet<String> = items
            .iter()
            .flat_map(|c| c.sources.iter().cloned())
            .collect();
        set.into_iter().collect()
    };

    let find_divergence = |copies: &[&CopyItem]| -> (Option<usize>, usize, Vec<usize>) {
        // copies are already sorted ascending by head ID (from BTreeMap iteration)
        let mut longest_idx = 0usize;
        for (idx, c) in copies.iter().enumerate() {
            if c.state.entries.len() > copies[longest_idx].state.entries.len() {
                longest_idx = idx;
            }
        }
        let longest = copies[longest_idx];
        let mut at: Option<usize> = None;
        for c in copies {
            let n = first_difference(&c.state, &longest.state);
            if n < c.state.entries.len() {
                at = Some(match at {
                    Some(prev) => prev.min(n),
                    None => n,
                });
            }
        }
        match at {
            None => (None, longest_idx, Vec::new()),
            Some(div_at) => {
                let differ = copies
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| c.state.entries.len() > div_at)
                    .map(|(i, _)| i)
                    .collect();
                (Some(div_at), longest_idx, differ)
            }
        }
    };

    for person in all_people {
        let display_name = names
            .get(&person)
            .cloned()
            .unwrap_or_else(|| person.clone());
        let copies_vec: Vec<&CopyItem> = by_person
            .get(&person)
            .map(|m| m.values().collect())
            .unwrap_or_default();

        if let Some(mine) = trusted.get(&person) {
            let conflicts: Vec<&CopyItem> = copies_vec
                .iter()
                .copied()
                .filter(|c| compare_logs(&c.state, mine) == LogRelation::Conflict)
                .collect();
            let ahead: Vec<&CopyItem> = copies_vec
                .iter()
                .copied()
                .filter(|c| compare_logs(&c.state, mine) == LogRelation::Ahead)
                .collect();

            if !conflicts.is_empty() {
                let at = conflicts
                    .iter()
                    .map(|c| first_difference(&c.state, mine))
                    .min()
                    .unwrap();
                let sources = sources_of(&conflicts);
                let reason = if let Some(ids) =
                    guardian_fork_ids(at, Some(mine), conflicts.iter().map(|copy| &copy.state))
                {
                    format!(
                        "Key log frozen for {display_name} ({person}): conflicting entries {ids} at entry {at} from {}. You hold a copy of the key log of {display_name} ({} entries, head {}). You keep your copy; you need not do anything. If you own a project with this person, tell its owners: a recovery key leaked, a guardian rotation conflicted with a rotation, or the person made two logs. {FREEZE_EXIT}",
                        sources.join(", "), mine.entries.len(), mine.head
                    )
                } else {
                    format!(
                        "You hold a copy of the key log of {} ({} entries, head {}). Another copy from {} differs from entry {}. You keep your copy; you need not do anything. If you own a project with this person, tell its owners: a recovery key leaked, or the person made two logs.",
                        display_name,
                        mine.entries.len(),
                        mine.head,
                        sources.join(", "),
                        at
                    )
                };
                forked.push(ForkedLog {
                    person: person.clone(),
                    at,
                    kept: true,
                    reason,
                    sources,
                });
            }

            if ahead.is_empty() {
                logs.insert(person, mine.clone());
                continue;
            }
            let (div_at, longest_idx, differ_idxs) = find_divergence(&ahead);
            match div_at {
                None => {
                    logs.insert(person, ahead[longest_idx].state.clone());
                }
                Some(at) => {
                    let differ_items: Vec<&CopyItem> =
                        differ_idxs.into_iter().map(|i| ahead[i]).collect();
                    let sources = sources_of(&differ_items);
                    logs.insert(person.clone(), prefix_log(&ahead[longest_idx].state, at));
                    let reason = if let Some(ids) =
                        guardian_fork_ids(at, None, differ_items.iter().map(|copy| &copy.state))
                    {
                        format!(
                            "Key log frozen for {display_name} ({person}): conflicting entries {ids} at entry {at} ({}). You keep entries 0 to {}. {FREEZE_EXIT}",
                            sources.join(", "), at - 1
                        )
                    } else {
                        format!(
                            "You got two newer copies of the key log of {} that differ from entry {} ({}). You keep entries 0 to {}.",
                            display_name,
                            at,
                            sources.join(", "),
                            at - 1
                        )
                    };
                    forked.push(ForkedLog {
                        person,
                        at,
                        kept: true,
                        reason,
                        sources,
                    });
                }
            }
            continue;
        }

        let (div_at, longest_idx, differ_idxs) = find_divergence(&copies_vec);
        match div_at {
            None => {
                logs.insert(person, copies_vec[longest_idx].state.clone());
            }
            Some(at) => {
                let differ_items: Vec<&CopyItem> =
                    differ_idxs.into_iter().map(|i| copies_vec[i]).collect();
                let mut heads = Vec::new();
                for copy in &differ_items {
                    let uniq_sources: BTreeSet<&str> =
                        copy.sources.iter().map(String::as_str).collect();
                    for source in uniq_sources {
                        heads.push(format!("head {} from {}", copy.state.head, source));
                    }
                }
                let sources = sources_of(&differ_items);
                let reason = if let Some(ids) =
                    guardian_fork_ids(at, None, differ_items.iter().map(|copy| &copy.state))
                {
                    format!(
                        "Key log frozen for {display_name} ({person}): conflicting entries {ids} at entry {at}: {}. {FREEZE_EXIT}",
                        heads.join(", ")
                    )
                } else {
                    format!(
                        "You got two copies of the key log of {} that differ from entry {}: {}. Remove the owners file that does not belong (xpscapes doctor lists it), or ask the person for the head of their log on a channel that you trust and add it: xpscapes contact add {} --node <address> --name <name>.",
                        display_name,
                        at,
                        heads.join(", "),
                        person
                    )
                };
                forked.push(ForkedLog {
                    person,
                    at,
                    kept: false,
                    reason,
                    sources,
                });
            }
        }
    }

    Ok(MergeLogsResult { logs, forked })
}

/// Full release verification result matching `release.ts` `ReleaseCheck`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseCheck {
    pub status: &'static str,
    pub reason: Option<String>,
    pub id: Option<String>,
    pub manifest: Option<String>,
    pub freshness: Freshness,
    pub policy: Option<OwnerPolicy>,
    pub rotation: Option<String>,
    pub warnings: Vec<String>,
    pub need: Option<Vec<Need>>,
}

impl ReleaseCheck {
    fn initial(id: Option<&str>) -> Self {
        Self {
            status: "invalid",
            reason: None,
            id: id.map(str::to_owned),
            manifest: None,
            freshness: Freshness::Unknown,
            policy: None,
            rotation: None,
            warnings: Vec::new(),
            need: None,
        }
    }

    fn invalid(mut self, reason: impl Into<String>) -> Self {
        self.reason = Some(reason.into());
        self
    }

    fn cannot(mut self, reason: impl Into<String>, need: Option<Vec<Need>>) -> Self {
        self.status = "cannot-verify";
        self.reason = Some(reason.into());
        self.need = need;
        self
    }

    fn newer(self, version: i64, reader: &ReleaseReader<'_>) -> Self {
        let top = reader.steps.len() as i64;
        let next = top + 1;
        let mut need = vec![Need::Change { version: next }];
        need.extend_from_slice(reader.pending);
        self.cannot(format!(
            "The release is under version {version} of the ownership policy. This reader knows the owners only up to version {top}. It needs the change of owners to version {next}, with the key logs that approve it."
        ), Some(need))
    }
}

/// Values the caller intended to retrieve, checked separately from the signed claim.
#[derive(Default)]
pub struct ExpectedRelease<'a> {
    pub project: Option<&'a str>,
    pub branch: Option<&'a str>,
    pub manifest: Option<&'a str>,
    pub commit: Option<&'a ReleaseCommit>,
    pub source_tree: Option<&'a str>,
}

/// Give this reader the steps, pending needs and candidates of a valid ownership walk.
pub struct ReleaseReader<'a> {
    pub logs: &'a BTreeMap<String, LogState>,
    pub steps: &'a [Step],
    pub checkpoint: Option<&'a Checkpoint>,
    pub expected: Option<&'a ExpectedRelease<'a>>,
    pub later: &'a [&'a [u8]],
    pub pending: &'a [Need],
    pub candidates: &'a [Candidate],
    pub records: &'a [&'a [u8]],
}

impl<'a> ReleaseReader<'a> {
    pub fn new(logs: &'a BTreeMap<String, LogState>, steps: &'a [Step]) -> Self {
        Self {
            logs,
            steps,
            checkpoint: None,
            expected: None,
            later: &[],
            pending: &[],
            candidates: &[],
            records: &[],
        }
    }

    // Rows 1–2. An owner policy on its own cannot replace the path from the first policy.
    fn problem(&self) -> Option<&'static str> {
        const FORM: &str = "The steps of the walk are not a walk from the first policy.";
        if self.steps.len() > MAX_CHANGES + 1 {
            return Some(FORM);
        }
        if self
            .steps
            .iter()
            .any(|s| policy_problem(&s.policy.content).is_some())
        {
            return Some("The ownership policy is not valid.");
        }
        if self.checkpoint.is_some_and(|cp| !cp.plain()) {
            return Some(BAD_CHECKPOINT);
        }
        let Some(first) = self
            .steps
            .first()
            .filter(|s| s.policy.content.version.is_none())
        else {
            return Some("The steps of the walk must start at the first policy.");
        };
        if first.version != 1 || first.rotation.is_some() || first.cut.is_some() {
            return Some(FORM);
        }
        let mut rotations = BTreeSet::new();
        let mut previous = (0, None);
        for (index, step) in self.steps.iter().enumerate().skip(1) {
            let (Some(rotation), Some(cut)) = (&step.rotation, &step.cut) else {
                return Some(FORM);
            };
            let after = cut.effective_after.as_deref();
            if step.version != index as i64 + 1
                || step.policy.content.version != Some(step.version)
                || step.policy.content.chain.as_ref() != Some(&first.policy.id)
                || !is_valid_stmt_id(rotation)
                || !rotations.insert(rotation)
                || !is_safe_int(cut.from)
                || after.is_some_and(|id| !is_valid_stmt_id(id))
                || (cut.from == 0) != after.is_none()
                || cut.from < previous.0
                || (cut.from == previous.0 && after != previous.1)
            {
                return Some(FORM);
            }
            previous = (cut.from, after);
        }
        None
    }
}

// The ownership walk records a choice in a precisely formatted warning. Only that
// form can supply a rival explanation. The warning itself never grants approval.
struct Choice<'a> {
    rivals: &'a str,
    pick: &'a str,
    because: &'a str,
}

fn choice(warning: &str) -> Option<Choice<'_>> {
    let (count, rest) = warning.split_once(" changes of owners have version ")?;
    let (version, rest) = rest.split_once(": ")?;
    let (rivals, rest) = rest.split_once(". You follow ")?;
    let (pick, because) = rest.strip_suffix('.')?.split_once(" because ")?;
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if !digits(count)
        || !digits(version)
        || !is_valid_stmt_id(pick)
        || !rivals.split(", ").all(is_valid_stmt_id)
        || !matches!(because, "you chose it" | "your trust file chooses it")
    {
        return None;
    }
    Some(Choice {
        rivals,
        pick,
        because,
    })
}

impl Choice<'_> {
    fn other(&self, id: &str) -> bool {
        self.pick != id && self.rivals.split(", ").any(|item| item == id)
    }

    fn explanation(&self, id: &str) -> String {
        format!("This release is under the change {id}. You follow {} because {}. Run xpscapes owners status.", self.pick, self.because)
    }
}

/// A later release need not name the change again. Match the ID of its next
/// policy against held rival records, bounded by the walk's input limits.
fn rival_text(steps: &[Step], claimed: &str, records: &[&[u8]]) -> Option<String> {
    if records.len() > MAX_RECORDS {
        return None;
    }
    let picks: Vec<_> = steps
        .iter()
        .flat_map(|step| {
            step.warnings
                .iter()
                .filter_map(move |w| choice(w).map(|c| (step.version, c)))
        })
        .collect();
    if picks.is_empty() {
        return None;
    }
    for &bytes in records {
        if bytes.len() > MAX_ROTATION_BYTES {
            continue;
        }
        let id = statement_id(bytes);
        let Some((version, pick)) = picks.iter().find(|(_, pick)| pick.other(&id)) else {
            continue;
        };
        let Ok(change) = decode_rotation(bytes) else {
            continue;
        };
        if change.version == *version && policy_id(&change.next).ok().as_deref() == Some(claimed) {
            return Some(pick.explanation(&id));
        }
    }
    None
}

fn expected_problem(expected: &ExpectedRelease<'_>, release: &Release) -> Option<&'static str> {
    if expected.project.is_some_and(|p| p != release.project) {
        Some("The release is of another project.")
    } else if expected.branch.is_some_and(|b| b != release.branch) {
        Some("The release is of another branch.")
    } else if expected.manifest.is_some_and(|m| m != release.manifest) {
        Some("The release names another package.")
    } else if expected.commit.is_some_and(|c| c != &release.commit) {
        Some("The release names another source commit.")
    } else if expected
        .source_tree
        .is_some_and(|s| Some(s) != release.source_tree.as_deref())
    {
        Some("The release names another source tree.")
    } else {
        None
    }
}

/// Evaluate the ownership rules of a decoded release without authenticating its
/// signatures. This diagnostic counts zero approvals and can never return verified.
pub fn check_release_history(
    id: &str,
    release: &Release,
    steps: &[Step],
    checkpoint: Option<&Checkpoint>,
) -> ReleaseCheck {
    let logs = BTreeMap::new();
    let mut reader = ReleaseReader::new(&logs, steps);
    reader.checkpoint = checkpoint;
    if let Some(reason) = reader.problem() {
        return ReleaseCheck::initial(Some(id)).invalid(reason);
    }
    check_decoded(id, release, &reader, None)
}

/// Check a release under the first policy when no ownership changes have occurred.
pub fn verify_release(
    bytes: &[u8],
    signatures: &[ReleaseSignature],
    logs: &BTreeMap<String, LogState>,
    policy: &OwnerPolicy,
    checkpoint: Option<&Checkpoint>,
    later: Option<&[&[u8]]>,
) -> ReleaseCheck {
    let steps = [Step {
        version: 1,
        policy: policy.clone(),
        rotation: None,
        cut: None,
        warnings: Vec::new(),
    }];
    let mut reader = ReleaseReader::new(logs, &steps);
    reader.checkpoint = checkpoint;
    reader.later = later.unwrap_or_default();
    verify_release_with_history(bytes, signatures, reader)
}

const NO_OWNER_LOG: &str = "The reader does not have the key log of an owner.";
const NO_NAMED_HEAD: &str =
    "The reader does not have the head of the key log that the release names.";

// Keep the same reason regardless of signature or signer order.
fn note(unknown: &mut Option<String>, reason: &str) {
    if unknown.as_deref().is_none_or(|previous| reason < previous) {
        *unknown = Some(reason.to_owned());
    }
}

struct OwnerCount {
    approved: Approvals,
    guardian_disqualified: bool,
    unrecognized_attestation: bool,
}

pub(crate) enum DeviceEvidence {
    Attested,
    UnrecognizedRoot,
    Unattested,
}

// Only independent signatures count. A second device with a recognized
// attestation can satisfy the policy even if another root is unknown.
pub(crate) fn device_evidence(
    log: &LogState,
    approvals: &Approvals,
    devices: &Devices,
) -> DeviceEvidence {
    let mut evidence = DeviceEvidence::Unattested;
    for key in devices.keys().filter(|key| approvals.independent_key(key)) {
        if log.is_device_attested(key) {
            return DeviceEvidence::Attested;
        }
        if log.unrecognized_attestations.contains(key) {
            evidence = DeviceEvidence::UnrecognizedRoot;
        }
    }
    evidence
}

#[derive(Default)]
struct CheckedSignatures {
    good: Vec<(String, String)>,
    // A valid signature without a matching history can never grant approval.
    loose: Vec<(String, String)>,
    unknown: Option<String>,
}

/// Verify signatures over the original bytes, then check the release against the
/// ownership step applicable to its sequence. The reader supplies verified logs.
pub fn verify_release_with_history(
    bytes: &[u8],
    signatures: &[ReleaseSignature],
    reader: ReleaseReader<'_>,
) -> ReleaseCheck {
    if bytes.len() > MAX_RELEASE_BYTES {
        return ReleaseCheck::initial(None).invalid("The release record is too large.");
    }
    if signatures.len() > MAX_RELEASE_SIGNATURES {
        return ReleaseCheck::initial(None).invalid("The release has too many signatures.");
    }
    let id = statement_id(bytes);
    let result = ReleaseCheck::initial(Some(&id));
    if let Some(reason) = reader.problem() {
        return result.invalid(reason);
    }
    let owners: BTreeSet<_> = reader
        .steps
        .iter()
        .flat_map(|step| &step.policy.content.owners)
        .collect();
    let logs = reader.logs;
    let mut stranger = false;
    // Verify before parse: check every signature over raw bytes.
    let mut checked = CheckedSignatures::default();
    let mut new_key = false;
    for sig in signatures {
        let log = logs.get(&sig.person);
        let owner = owners.contains(&sig.person);
        if log.is_none() {
            stranger = true;
            if !owner {
                continue;
            }
            note(&mut checked.unknown, NO_OWNER_LOG);
        }
        let Ok(key) = key_line(&sig.key) else {
            continue;
        };
        if key != sig.key {
            continue;
        }
        let known =
            log.is_some_and(|state| state.entries.iter().any(|e| e.entry.devices.contains(&key)));
        if !known {
            if !owner {
                continue;
            }
            new_key |= log.is_some();
        }
        let Ok(pk) = read_public_key(&key) else {
            continue;
        };
        let sig_policy = SshSigPolicy::xpscapes(RELEASE_NAMESPACE, pk.blob);
        match verify_signature(&sig.signature, bytes, &sig_policy) {
            SshSigResult::Valid { .. } => {
                let list = if known {
                    &mut checked.good
                } else {
                    &mut checked.loose
                };
                list.push((sig.person.clone(), key));
            }
            SshSigResult::Unsupported(reason) if known => note(&mut checked.unknown, &reason),
            _ => {}
        }
    }

    if checked.good.is_empty() {
        if let Some(reason) = checked.unknown {
            return result.cannot(reason, None);
        }
        if new_key {
            return result.cannot("A signature is of a key that the reader's copy of the key log of an owner does not have.", None);
        }
        // Row 4: this one unauthenticated read can only request the next change.
        if stranger {
            if let Ok(release) = decode_release(bytes) {
                let version = release.policy_version.unwrap_or(1);
                if version > reader.steps.len() as i64 {
                    return result.newer(version, &reader);
                }
            }
        }
        return result.invalid("No signature of a device of a known person is good.");
    }
    let release = match decode_release(bytes) {
        Ok(release) => release,
        Err(reason) => return result.invalid(reason),
    };
    check_decoded(&id, &release, &reader, Some(checked))
}

fn check_decoded(
    id: &str,
    release: &Release,
    reader: &ReleaseReader<'_>,
    signatures: Option<CheckedSignatures>,
) -> ReleaseCheck {
    // Row 5. Compare expected fields before applying the resolution guard.
    let mut result = ReleaseCheck::initial(Some(id));
    result.manifest = Some(release.manifest.clone());
    result.freshness = release_freshness(id, release, reader.checkpoint);
    if let Some(reason) = reader.expected.and_then(|e| expected_problem(e, release)) {
        return result.invalid(reason);
    }
    if let Some(reason) = resolution_problem(release, reader.checkpoint) {
        result.freshness = Freshness::Conflict;
        return result.invalid(reason);
    }
    // Rows 6–7. The checkpoint fixes the lower bound of the acceptable policy versions.
    let steps = reader.steps;
    let mut accepted = 0;
    if let Some(point) = reader.checkpoint {
        let Some(index) = steps.iter().position(|s| s.rotation == point.rotation) else {
            let need = point
                .rotation
                .iter()
                .map(|id| Need::Record { id: id.clone() })
                .collect();
            return result.cannot("The change of owners of the last accepted release is not on the chain that you hold. Give the changes of owners from the first policy.", Some(need));
        };
        accepted = index;
        if let Some(stale) = crate::rotation::stale_checkpoint(steps, Some(point)) {
            result.freshness = Freshness::Conflict;
            return result.invalid(stale.reason);
        }
    }

    // Rows 8–10. On first contact an older step may still cover this release.
    let version = release.policy_version.unwrap_or(1);
    if version > steps.len() as i64 {
        return result.newer(version, reader);
    }
    if version < steps[accepted].version {
        result.freshness = Freshness::Rollback;
        return result.invalid("The release rolls back the ownership policy version.");
    }
    let at = (version - 1) as usize;
    let step = &steps[at];
    if let Some(cut) = steps.get(at + 1).and_then(|s| s.cut.as_ref()) {
        if release.sequence >= cut.from {
            return result.invalid(format!("The owners changed the ownership policy at release {}. This release is under the policy before.",cut.from));
        }
    }

    // Rows 11–14. Only the first release under a change names it.
    let policy = &step.policy;
    if let Some(cut) = &step.cut {
        let from = cut.from;
        if release.sequence < from {
            return result.invalid(format!("The release is under version {version}, but that version starts at release {from}."));
        }
        if let Some(named) = &release.policy_rotation {
            if let Some(pick) = step
                .warnings
                .iter()
                .filter_map(|w| choice(w))
                .find(|p| p.other(named))
            {
                return result.invalid(pick.explanation(named));
            }
        }
        if release.policy != policy.id {
            if let Some(text) =
                rival_text(std::slice::from_ref(step), &release.policy, reader.records)
            {
                return result.invalid(text);
            }
        }
        if release.sequence == from {
            if release.policy_rotation != step.rotation {
                let rotation = step.rotation.as_deref().unwrap_or("null");
                return result.invalid(format!("The first release under version {version} must name the change of owners {rotation}."));
            }
            if release.previous != cut.effective_after {
                let after = cut.effective_after.as_deref().unwrap_or("null");
                return result.invalid(format!("The first release under version {version} must come right after release {after}."));
            }
        } else if release.policy_rotation.is_some() {
            return result
                .invalid("Only the first release under a version names the change of owners.");
        }
    }
    if release.policy != policy.id {
        return result.invalid(
            rival_text(&steps[..=at], &release.policy, reader.records)
                .unwrap_or_else(|| "The release claims another ownership policy.".to_owned()),
        );
    }

    // Row 15. Count the owners of this step only, never the union of the walk.
    if policy.content.require_source_tree == Some(true) && release.source_tree.is_none() {
        return result.invalid(
            "The ownership policy needs a digest of the source tree, and the release has none.",
        );
    }
    let Some(CheckedSignatures {
        good,
        loose,
        mut unknown,
    }) = signatures
    else {
        return result.invalid(format!(
            "0 of {} owners approved it.",
            policy.content.threshold
        ));
    };
    let logs = reader.logs;
    let required_suites = policy.content.required_suites.as_deref().unwrap_or(&[]);

    let count_approved =
        |covers: Option<&dyn Fn(&str) -> bool>, unknown_out: &mut Option<String>| -> OwnerCount {
            let mut guardian_disqualified = false;
            let mut unrecognized_attestation = false;
            let mut candidates = BTreeMap::new();
            let mut uncertain = BTreeSet::new();
            let mut unseen = |person: &str, reason: &str| {
                note(unknown_out, reason);
                for (who, key) in good.iter().chain(&loose) {
                    if who == person {
                        uncertain.insert(key.clone());
                    }
                }
            };
            for signer_ref in &release.signers {
                if !policy.content.owners.contains(&signer_ref.person) {
                    continue;
                }
                let Some(log) = logs.get(&signer_ref.person) else {
                    unseen(&signer_ref.person, NO_OWNER_LOG);
                    continue;
                };
                if policy.content.forbid_guardians != Some(false) && log.has_guardian_history() {
                    guardian_disqualified = true;
                    continue;
                }
                let Some(head) = log.entries.iter().find(|e| e.id == signer_ref.keylog) else {
                    unseen(&signer_ref.person, NO_NAMED_HEAD);
                    continue;
                };
                let mut devices = Devices::default();
                for suite in head.entry.suites.iter().chain(required_suites) {
                    devices.require(suite);
                }
                for (person, key) in &good {
                    if person == &signer_ref.person
                        && matches!(
                            signer_at(log, &signer_ref.keylog, key, id, covers),
                            SignerCheck::Valid(_)
                        )
                    {
                        devices.record(key);
                    }
                }
                if devices.complete() {
                    candidates.insert(signer_ref.person.clone(), devices);
                }
            }
            let mut approved = independent_with(&candidates, uncertain);
            if policy.content.require_attested == Some(true) {
                for (person, devices) in &candidates {
                    if !approved.people.contains(person) {
                        continue;
                    }
                    match device_evidence(&logs[person], &approved, devices) {
                        DeviceEvidence::Attested => continue,
                        DeviceEvidence::UnrecognizedRoot => unrecognized_attestation = true,
                        DeviceEvidence::Unattested => {}
                    }
                    approved.people.remove(person);
                }
            }
            OwnerCount {
                approved,
                guardian_disqualified,
                unrecognized_attestation,
            }
        };

    let mut owners = count_approved(None, &mut unknown);
    // Later evidence may complete another owner and make an accepted key shared.
    let overlap = || {
        let named: BTreeSet<_> = release
            .signers
            .iter()
            .filter(|s| policy.content.owners.contains(&s.person))
            .map(|s| s.person.as_str())
            .collect();
        might_share(
            good.iter()
                .filter(|(who, _)| named.contains(who.as_str()))
                .map(|(who, key)| (who.as_str(), key.as_str())),
        )
    };
    if !reader.later.is_empty()
        && ((owners.approved.people.len() as i64) < policy.content.threshold || overlap())
    {
        let after = chain_after(
            id,
            &release.project,
            &release.branch,
            release.sequence,
            reader.later,
        );
        if !after.is_empty() {
            let covers = |retained: &str| after.contains(retained);
            owners = count_approved(Some(&covers), &mut unknown);
        }
    }

    let OwnerCount {
        approved,
        guardian_disqualified,
        unrecognized_attestation,
    } = owners;
    result.warnings = approved.warnings("owners");
    let count = approved.people.len();
    if (count as i64) < policy.content.threshold {
        let threshold = policy.content.threshold;
        // Missing logs can still supply approvals. Count every owner whose
        // history has not already ruled that possibility out.
        let eligible = policy
            .content
            .owners
            .iter()
            .filter(|person| {
                !logs
                    .get(*person)
                    .is_some_and(LogState::has_guardian_history)
            })
            .count();
        let (cannot_check, reason) = if unrecognized_attestation {
            (true, "This reader does not recognize the hardware attestation root of a required owner key.".to_owned())
        } else if guardian_disqualified && (eligible as i64) < threshold {
            (false, format!("Only {eligible} of {threshold} required owners are eligible because the policy forbids guardians."))
        } else if let Some(reason) = unknown {
            (true, reason)
        } else {
            (false, format!("{count} of {threshold} owners approved it."))
        };
        let text = result
            .warnings
            .iter()
            .chain(std::iter::once(&reason))
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        return if cannot_check {
            result.cannot(text, None)
        } else {
            result.invalid(text)
        };
    }

    // Row 16. Repeat the choice on every check, even at the same checkpoint.
    result.status = "verified";
    result.policy = Some(policy.clone());
    result.rotation = step.rotation.clone();
    let sharing = std::mem::take(&mut result.warnings);
    result.warnings.extend(
        steps[accepted + 1..at + 1]
            .iter()
            .flat_map(|s| &s.warnings)
            .filter(|w| choice(w).is_none())
            .cloned(),
    );
    result.warnings.extend(
        steps[..=at]
            .iter()
            .flat_map(|s| &s.warnings)
            .filter(|w| choice(w).is_some())
            .cloned(),
    );
    result.warnings.extend(sharing);
    if reader.candidates.iter().any(|candidate| {
        candidate.version == steps.len() as i64 + 1 && candidate.from <= release.sequence
    }) {
        result.warnings.push("A change of owners may start at or before this release. Get the newest key logs of the owners before you trust it.".into());
        result.need = Some(reader.pending.to_vec());
    }
    result
}

/// Recursively validate that every `map@1` node in a decoded `CanonicalValue` has
/// strictly UTF-8-sorted unique keys, matching `canonicalToJson` / `decodeRecord`.
pub fn validate_canonical_maps(value: &CanonicalValue) -> Result<(), CanonicalError> {
    if let CanonicalValue::List(items) = value {
        if let Some(CanonicalValue::Sym(tag)) = items.first() {
            if tag == "map@1" {
                let rec = read_canonical_record(value, Some("map@1"))?;
                for v in rec.fields.values() {
                    validate_canonical_maps(v)?;
                }
                return Ok(());
            }
        }
        for item in items {
            validate_canonical_maps(item)?;
        }
    }
    Ok(())
}

/// Decode a `map@1` `csexp1` record, validate strict UTF-8 key ordering recursively,
/// verify byte-for-byte canonical round-trip, and return `(top_level_keys, stmt1_id)`.
pub fn verify_key_order_record(bytes: &[u8]) -> Result<(Vec<String>, String), String> {
    let value = decode_canonical(bytes).map_err(|e| e.to_string())?;
    let rec = read_canonical_record(&value, Some("map@1")).map_err(|e| e.to_string())?;
    validate_canonical_maps(&value).map_err(|e| e.to_string())?;
    let reencoded = encode_canonical(&value).map_err(|e| e.to_string())?;
    if reencoded != bytes {
        return Err("The record is not in its canonical form.".into());
    }
    let keys = rec.keys.into_iter().map(str::to_owned).collect();
    Ok((keys, statement_id(bytes)))
}

#[cfg(test)]
mod history_tests {
    use super::*;
    use crate::rotation::Cut;

    // The merge function receives verified states. These fixtures model
    // the identities, entry IDs and device history seen at that boundary.
    fn two_entry_log() -> LogState {
        let entry = |seq: i64, name: &str| VerifiedKeylogEntry {
            id: keylog_id(name.as_bytes()),
            entry: KeylogEntry {
                v: 2,
                kind: if seq == 0 {
                    "inception".into()
                } else {
                    "rotation".into()
                },
                seq,
                previous: (seq > 0).then(|| keylog_id(b"before")),
                devices: vec![name.into()],
                next: vec![format!("sha384:{}", "0".repeat(96))],
                next_threshold: None,
                next_required_suites: None,
                guardians: None,
                guardian_signers: None,
                attestations: None,
                anchors: None,
                reveals: (seq > 0).then(|| vec!["recovery".into()]),
                retain: vec![],
                suites: vec!["example".into()],
            },
        };
        LogState {
            person: keylog_id(b"before"),
            head: keylog_id(b"after"),
            entries: vec![entry(0, "before"), entry(1, "after")],
            ever_had_guardians: false,
            attested_devices: BTreeSet::from(["after".into()]),
            unrecognized_attestations: BTreeSet::from(["before".into()]),
        }
    }

    #[test]
    fn retained_prefix_excludes_attestation_from_discarded_entries() {
        let state = two_entry_log();
        let kept = prefix_log(&state, 1);
        assert_eq!(kept.head, state.person);
        assert!(kept.attested_devices.is_empty());
        assert_eq!(
            kept.unrecognized_attestations,
            state.unrecognized_attestations
        );
    }

    fn roster() -> Guardians {
        let mut members = vec![keylog_id(b"first guardian"), keylog_id(b"second guardian")];
        members.sort();
        Guardians {
            threshold: 2,
            members,
        }
    }

    fn rival_rotations() -> (LogState, LogState) {
        let mut owner = two_entry_log();
        owner.entries[0].entry.guardians = Some(roster());
        owner.ever_had_guardians = true;
        let mut recovery = owner.clone();
        recovery.head = keylog_id(b"recovery");
        recovery.entries[1].id = recovery.head.clone();
        let entry = &mut recovery.entries[1].entry;
        entry.kind = "guardian-rotation".into();
        entry.reveals = None;
        entry.guardian_signers = Some(
            roster()
                .members
                .into_iter()
                .map(|person| GuardianSigner {
                    keylog: person.clone(),
                    person,
                })
                .collect(),
        );
        (owner, recovery)
    }

    fn merge_copies(held: Option<&LogState>, offers: &[&LogState]) -> MergeLogsResult {
        let trusted = held
            .into_iter()
            .map(|state| (state.person.clone(), state.clone()))
            .collect();
        let copies = offers
            .iter()
            .map(|state| OfferedLog {
                source: "relay".into(),
                state: (*state).clone(),
            })
            .collect::<Vec<_>>();
        let names = BTreeMap::from([(offers[0].person.clone(), "Jane".into())]);
        merge_logs(&trusted, &copies, &names).unwrap()
    }

    #[test]
    fn guardian_history_only_survives_a_split_if_it_appears_in_the_prefix() {
        let mut log = two_entry_log();
        log.entries[1].entry.guardians = Some(roster());
        log.ever_had_guardians = true;
        assert!(!prefix_log(&log, 1).ever_had_guardians);
        assert!(prefix_log(&log, 2).ever_had_guardians);
        let (_, mut recovered) = rival_rotations();
        // Isolate the second predicate from the cached whole-log flag.
        recovered.entries[0].entry.guardians = None;
        recovered.ever_had_guardians = false;
        assert!(prefix_log(&recovered, 2).ever_had_guardians);
    }

    #[test]
    fn guardian_recovery_alone_advances_but_rival_rotations_keep_only_the_prefix() {
        let (owner, recovery) = rival_rotations();
        let prefix = prefix_log(&owner, 1);
        let single = merge_copies(Some(&prefix), &[&recovery]);
        assert_eq!(single.logs[&owner.person].head, recovery.head);
        assert!(single.forked.is_empty());

        for held in [None, Some(&prefix)] {
            let result = merge_copies(held, &[&owner, &recovery]);
            let reverse = merge_copies(held, &[&recovery, &owner]);
            assert_eq!(result.forked, reverse.forked);
            assert_eq!(result.forked.len(), 1);
            let report = &result.forked[0];
            assert_eq!(report.at, 1);
            assert_eq!(report.kept, held.is_some());
            let mut split_ids = [owner.head.as_str(), recovery.head.as_str()];
            split_ids.sort();
            let action = if held.is_some() {
                " (relay). You keep entries 0 to 0.".to_owned()
            } else {
                format!(
                    ": head {} from relay, head {} from relay.",
                    split_ids[0], split_ids[1]
                )
            };
            assert_eq!(report.reason, format!(
                "Key log frozen for Jane ({}): conflicting entries {} at entry 1{action} {FREEZE_EXIT}",
                owner.person, split_ids.join(", ")
            ));
            if let Some(prior) = held {
                let kept = &result.logs[&owner.person];
                assert_eq!(kept.head, prior.head);
                assert!(kept.ever_had_guardians);
                assert!(kept.attested_devices.is_empty());
            } else {
                assert!(result.logs.is_empty());
            }
        }
    }

    #[test]
    fn either_trusted_rotation_survives_a_later_conflicting_copy() {
        let (owner, recovery) = rival_rotations();
        for (held, other) in [(&owner, &recovery), (&recovery, &owner)] {
            let result = merge_copies(Some(held), &[other]);
            assert_eq!(result.logs[&owner.person].head, held.head);
            let conflict = &result.forked[0];
            assert!(conflict.kept);
            let mut split_ids = [held.head.as_str(), other.head.as_str()];
            split_ids.sort();
            assert_eq!(conflict.reason, format!(
                "Key log frozen for Jane ({}): conflicting entries {} at entry 1 from relay. You hold a copy of the key log of Jane (2 entries, head {}). You keep your copy; you need not do anything. If you own a project with this person, tell its owners: a recovery key leaked, a guardian rotation conflicted with a rotation, or the person made two logs. {FREEZE_EXIT}",
                owner.person, split_ids.join(", "), held.head
            ));
        }
    }

    #[test]
    fn guardian_report_names_distinct_rivals_at_the_first_difference() {
        let (owner, recovery) = rival_rotations();
        let ids = guardian_fork_ids(1, Some(&owner), [&owner, &recovery, &recovery].into_iter());
        let mut split_ids = [owner.head.as_str(), recovery.head.as_str()];
        split_ids.sort();
        assert_eq!(ids.unwrap(), split_ids.join(", "));
        // A prior nomination does not make two ordinary rotations a guardian split.
        let mut other = owner.clone();
        other.head = keylog_id(b"other owner rotation");
        other.entries[1].id = other.head.clone();
        let conflict = merge_copies(Some(&owner), &[&other]);
        assert!(!conflict.forked[0].reason.contains(FREEZE_EXIT));
        // A roster at the split triggers the diagnostic even if both
        // entries use the owner's recovery keys.
        other.entries[1].entry.guardians = Some(roster());
        for (held, offered) in [(&owner, &other), (&other, &owner)] {
            let conflict = merge_copies(Some(held), &[offered]);
            assert!(conflict.forked[0].reason.contains(FREEZE_EXIT));
        }
    }

    #[test]
    fn only_an_independent_hardware_key_can_supply_attestation() {
        use crate::devices::independent;
        use crate::sshsig::{ED25519, SK_ED25519, SK_P256};
        // This test starts after signature checks. Keys stand for distinct
        // validated lines, so only their suite and equality matter here.
        let known = format!("{SK_P256} known");
        let unknown = format!("{SK_ED25519} unrecognized");
        let software = format!("{ED25519} software");
        let mut state = LogState {
            person: keylog_id(b"first"),
            head: keylog_id(b"last"),
            entries: vec![],
            ever_had_guardians: false,
            attested_devices: BTreeSet::from([known.clone(), software.clone()]),
            unrecognized_attestations: BTreeSet::from([unknown.clone()]),
        };
        assert!(!state.is_device_attested(&software));
        let mut devices = Devices::default();
        devices.require(ED25519);
        for key in [&known, &unknown, &software] {
            devices.record(key)
        }
        let mut people = BTreeMap::from([(state.person.clone(), devices)]);
        let evidence = |state: &LogState, people: &BTreeMap<String, Devices>| {
            device_evidence(state, &independent(people), &people[&state.person])
        };
        assert!(matches!(
            evidence(&state, &people),
            DeviceEvidence::Attested
        ));
        let mut other = Devices::default();
        other.require(SK_P256);
        other.record(&known);
        people.insert(keylog_id(b"second"), other);
        assert!(matches!(
            evidence(&state, &people),
            DeviceEvidence::UnrecognizedRoot
        ));
        state.unrecognized_attestations.clear();
        assert!(matches!(
            evidence(&state, &people),
            DeviceEvidence::Unattested
        ));
    }

    fn first_step() -> Step {
        let content = PolicyContent {
            owners: vec![keylog_id(b"original")],
            threshold: 1,
            version: None,
            chain: None,
            required_suites: None,
            require_attested: None,
            require_source_tree: None,
            forbid_guardians: None,
            head_signers: None,
        };
        Step {
            version: 1,
            policy: OwnerPolicy {
                id: policy_id(&content).unwrap(),
                content,
            },
            rotation: None,
            cut: None,
            warnings: Vec::new(),
        }
    }

    #[test]
    fn policy_uses_the_rotation_suites_and_excludes_passkeys() {
        let mut policy = first_step().policy.content;
        let mut suites: Vec<_> = crate::suites::REGISTRY
            .into_iter()
            .filter(|suite| suite.allows_policy_rotation())
            .map(|suite| suite.id.to_owned())
            .collect();
        suites.sort();
        assert_eq!(suites.len(), 6);
        policy.required_suites = Some(suites);
        assert!(policy_problem(&policy).is_none());
        let record = policy_record(&policy).unwrap();
        assert_eq!(decode_policy_record(&record).unwrap(), policy);
        for invalid in [
            crate::suites::WEBAUTHN_SK_P256,
            "unknown",
            "ssh-ed25519 extra",
        ] {
            policy.required_suites = Some(vec![invalid.to_owned()]);
            assert_eq!(
                policy_problem(&policy).as_deref(),
                Some("The required suites are not at most 6 distinct key types.")
            );
        }
    }

    #[test]
    fn head_signers_change_the_policy_id_and_count_as_a_step() {
        let plain = first_step().policy.content;
        let legacy = c_record(
            "map@1",
            [
                ("v", CanonicalValue::Int(1)),
                ("kind", CanonicalValue::Str("policy".into())),
                (
                    "owners",
                    CanonicalValue::List(vec![CanonicalValue::Str(plain.owners[0].clone())]),
                ),
                ("threshold", CanonicalValue::Int(1)),
            ],
        )
        .unwrap();
        assert_eq!(
            policy_record(&plain).unwrap(),
            encode_canonical(&legacy).unwrap()
        );

        let mut owners = vec![keylog_id(b"first head"), keylog_id(b"second head")];
        owners.sort();
        let mut one = plain.clone();
        one.head_signers = Some(HeadSigners {
            owners,
            threshold: 1,
        });
        let mut both = one.clone();
        both.head_signers.as_mut().unwrap().threshold = 2;
        for policy in [&plain, &one, &both] {
            let embedded = policy_content_to_canonical(policy).unwrap();
            assert_eq!(&policy_content_from_canonical(&embedded).unwrap(), policy);
            assert_eq!(
                &decode_policy_record(&policy_record(policy).unwrap()).unwrap(),
                policy
            );
            assert!(policy_step(policy, policy).is_err());
        }
        for (before, after) in [(&plain, &one), (&one, &both), (&both, &plain)] {
            assert_ne!(policy_id(before).unwrap(), policy_id(after).unwrap());
            assert!(policy_step(before, after).unwrap().is_empty());
        }
    }

    #[test]
    fn head_signers_are_bounded_ordered_and_separate_from_owners() {
        let mut policy = first_step().policy.content;
        let mut ids: Vec<_> = (0..=MAX_POLICY_OWNERS)
            .map(|i| keylog_id(&[i as u8]))
            .collect();
        ids.sort();
        let valid = ids[..MAX_POLICY_OWNERS].to_vec();
        policy.head_signers = Some(HeadSigners {
            owners: valid.clone(),
            threshold: MAX_POLICY_OWNERS as i64,
        });
        assert_eq!(policy_problem(&policy), None);

        for (owners, threshold) in [
            (vec![], 1),
            (ids, 1),
            (vec!["invalid".into()], 1),
            (vec![valid[0].clone(), valid[0].clone()], 1),
            (vec![valid[1].clone(), valid[0].clone()], 1),
            (valid.clone(), 0),
            (valid, MAX_POLICY_OWNERS as i64 + 1),
            (policy.owners.clone(), 1),
        ] {
            policy.head_signers = Some(HeadSigners { owners, threshold });
            assert!(policy_problem(&policy).is_some());
            assert!(decode_policy_record(&policy_record(&policy).unwrap()).is_err());
        }
        assert_eq!(
            policy_problem(&policy).as_deref(),
            Some("headSigners: an owner cannot sign heads")
        );
    }

    #[test]
    fn canonical_policy_reports_the_first_invalid_field_in_reader_order() {
        use CanonicalValue::{Int, List, Null, Num, Str};
        let owner = keylog_id(b"original");
        let signer = keylog_id(b"other");
        let policy = |threshold, signers, count| {
            let heads = c_record("map@1", [("owners", signers), ("threshold", count)]).unwrap();
            let next = c_record(
                "map@1",
                [
                    ("owners", List(vec![Str(owner.clone())])),
                    ("threshold", threshold),
                    ("headSigners", heads),
                ],
            )
            .unwrap();
            policy_content_from_canonical(&next).unwrap_err()
        };
        assert_eq!(
            policy(Int(0), List(vec![]), Null),
            "The threshold is not a whole number from 1 to the number of owners."
        );
        assert_eq!(policy(Int(1), List(vec![]), Null), HEAD_OWNERS);
        assert_eq!(
            policy(Int(1), List(vec![Str(signer)]), Num(1.0)),
            HEAD_THRESHOLD
        );
    }

    #[test]
    fn json_head_signers_must_have_exactly_two_fields() {
        let owner = keylog_id(b"original");
        let signer = keylog_id(b"head");
        let list = |id: &str| JsonValue::Array(vec![JsonValue::String(id.into())]);
        let content = |heads: JsonValue| {
            JsonValue::Object(vec![
                ("owners".into(), list(&owner)),
                ("threshold".into(), JsonValue::Number(1.0)),
                ("headSigners".into(), heads),
            ])
        };
        let heads = |id: &str, threshold: f64| {
            vec![
                ("owners".into(), list(id)),
                ("threshold".into(), JsonValue::Number(threshold)),
            ]
        };
        let valid = content(JsonValue::Object(heads(&signer, 1.0)));
        let parsed = parse_policy_content_json(&valid).unwrap();
        assert_eq!(
            parsed.head_signers.unwrap().owners,
            std::slice::from_ref(&signer)
        );
        let overlap = content(JsonValue::Object(heads(&owner, 1.0)));
        assert_eq!(
            policy_problem_json(&overlap).as_deref(),
            Some("headSigners: an owner cannot sign heads")
        );
        // When several fields are wrong, report form, list, order, and
        // threshold in the same order as the shared reader.
        for (second, reason) in [("extra", HEAD_FORM), ("threshold", HEAD_OWNERS)] {
            let broken = JsonValue::Object(vec![
                ("owners".into(), JsonValue::Array(Vec::new())),
                (second.into(), JsonValue::Null),
            ]);
            assert_eq!(
                policy_problem_json(&content(broken)).as_deref(),
                Some(reason)
            );
        }
        let mut extra = heads(&signer, 1.0);
        extra.push(("extra".into(), JsonValue::Null));
        for invalid in [
            JsonValue::Null,
            JsonValue::Object(extra),
            JsonValue::Object(vec![("owners".into(), list(&signer))]),
            JsonValue::Object(heads(&signer, 1.5)),
            JsonValue::Object(heads(&signer, 0.0)),
        ] {
            assert!(parse_policy_content_json(&content(invalid)).is_err());
        }
    }

    #[test]
    fn rejects_an_excess_signature_before_reading_the_record_or_walk() {
        let logs = BTreeMap::new();
        let signatures = vec![
            ReleaseSignature {
                person: String::new(),
                key: String::new(),
                signature: String::new(),
            };
            65
        ];
        let check =
            |n| verify_release_with_history(b"", &signatures[..n], ReleaseReader::new(&logs, &[]));
        assert!(check(64).id.is_some());
        let answer = check(65);
        assert_eq!(answer.status, "invalid");
        assert_eq!(
            answer.reason.as_deref(),
            Some("The release has too many signatures.")
        );
        assert_eq!(answer.id, None);
        assert_eq!(answer.freshness, Freshness::Unknown);
    }

    #[test]
    fn accepted_positions_keep_their_sequence_across_grants() {
        let stored = Checkpoint {
            id: statement_id(b"accepted"),
            sequence: 7,
            rotation: Some(statement_id(b"changed owners")),
            segment: Some(statement_id(b"first grant")),
        };
        let check = |next: &Checkpoint| checkpoint_moves(Some(&stored), next);
        assert!(checkpoint_moves(None, &stored).is_none());
        assert!(check(&stored).is_none());
        let mut next = Checkpoint {
            id: statement_id(b"new release"),
            sequence: 8,
            rotation: None,
            segment: Some(statement_id(b"replacement grant")),
        };
        assert!(check(&next).is_none());
        next.segment.clone_from(&stored.segment);
        assert!(check(&next).unwrap().contains("change of owners"));
        next.sequence = 7;
        assert!(check(&next).unwrap().contains("conflict"));
        for field in ["id", "rotation", "segment"] {
            let mut different = stored.clone();
            match field {
                "id" => different.id = next.id.clone(),
                "rotation" => different.rotation = None,
                _ => different.segment = Some(statement_id(b"other")),
            }
            assert!(check(&different).unwrap().contains("conflict"));
        }
        next.sequence = 6;
        assert!(check(&next).unwrap().contains("older"));
        next.segment = None;
        assert!(check(&next).unwrap().contains("without a grant"));
        assert!(checkpoint_moves(Some(&next), &stored)
            .unwrap()
            .contains("without a grant"));
        let plain = Checkpoint {
            sequence: 5,
            segment: None,
            ..stored
        };
        assert!(checkpoint_moves(Some(&plain), &next)
            .unwrap()
            .contains("change of owners"));
    }

    #[test]
    fn checkpoints_require_four_fields_and_distinguish_a_scope_from_a_plain_place() {
        use crate::rotation::{follow_policy, FollowInput, Walk};
        let fields = vec![
            ("id".to_owned(), JsonValue::String(statement_id(b"release"))),
            ("sequence".to_owned(), JsonValue::Number(0.0)),
            ("rotation".to_owned(), JsonValue::Null),
            ("segment".to_owned(), JsonValue::Null),
        ];
        let read = |f| Checkpoint::from_json(&JsonValue::Object(f));
        assert!(read(fields.clone()).unwrap().plain());
        for i in 0..fields.len() {
            let mut missing = fields.clone();
            missing.remove(i);
            assert_eq!(read(missing).unwrap_err(), BAD_CHECKPOINT);
        }
        let mut extra = fields.clone();
        extra.push(("unused".to_owned(), JsonValue::Null));
        assert!(read(extra).is_err());
        for (index, value) in [
            (0, JsonValue::Null),
            (0, JsonValue::String("bad".into())),
            (1, JsonValue::Number(-1.0)),
            (1, JsonValue::Number(1.5)),
            (1, JsonValue::Number(9_007_199_254_740_992.0)),
            (2, JsonValue::String("bad".into())),
            (3, JsonValue::String("bad".into())),
        ] {
            let mut invalid = fields.clone();
            invalid[index].1 = value;
            assert!(read(invalid).is_err());
        }

        let mut scoped = fields;
        scoped[3].1 = JsonValue::String(statement_id(b"grant"));
        let checkpoint = read(scoped).unwrap();
        let first = first_step().policy;
        let logs = BTreeMap::new();
        let check = verify_release(&[], &[], &logs, &first, Some(&checkpoint), None);
        assert_eq!(check.reason.as_deref(), Some(BAD_CHECKPOINT));
        let walk = follow_policy(FollowInput {
            first: &first,
            records: &[],
            logs: &logs,
            project: "demo",
            branch: "main",
            follow: &[],
            trust_follow: None,
            checkpoint: Some(&checkpoint),
        });
        assert_eq!(
            walk,
            Walk::Invalid {
                reason: BAD_CHECKPOINT.into()
            }
        );
    }

    #[test]
    fn checks_the_chain_and_the_checkpoint_before_reading_signatures() {
        let logs = BTreeMap::new();
        let first = first_step();
        let mut next = first.clone();
        next.version = 2;
        next.policy.content.version = Some(2);
        next.policy.content.chain = Some(first.policy.id.clone());
        next.policy.id = policy_id(&next.policy.content).unwrap();
        next.rotation = Some(statement_id(b"change"));
        next.cut = Some(Cut {
            from: 0,
            effective_after: None,
        });
        let mut steps = vec![first, next];
        assert!(ReleaseReader::new(&logs, &steps).problem().is_none());
        let bad = Checkpoint {
            id: statement_id(b"bad"),
            sequence: -1,
            rotation: None,
            segment: None,
        };
        let mut reader = ReleaseReader::new(&logs, &steps);
        reader.checkpoint = Some(&bad);
        assert_eq!(
            reader.problem(),
            Some("The checkpoint of the reader is not valid.")
        );
        steps[1].cut.as_mut().unwrap().from = 1;
        assert!(ReleaseReader::new(&logs, &steps).problem().is_some());
        steps[1].cut.as_mut().unwrap().effective_after = Some(statement_id(b"previous"));
        assert!(ReleaseReader::new(&logs, &steps).problem().is_none());
        steps[1].policy.content.chain = Some(policy_id_from_bytes(b"other"));
        assert!(ReleaseReader::new(&logs, &steps).problem().is_some());
    }

    fn unsigned_release() -> Release {
        let person = keylog_id(b"original");
        Release {
            v: 1,
            kind: "release".into(),
            project: "iris".into(),
            branch: "main".into(),
            commit: ReleaseCommit {
                algorithm: "sha1".into(),
                id: "0".repeat(40),
            },
            manifest: format!("sha256:{}", "0".repeat(64)),
            previous: None,
            sequence: 0,
            policy: first_step().policy.id,
            policy_version: None,
            policy_rotation: None,
            source_tree: None,
            resolves: None,
            signers: vec![ReleaseSignerRef {
                keylog: person.clone(),
                person,
            }],
        }
    }

    #[test]
    fn a_later_release_can_overturn_an_initial_approval_by_a_shared_device() {
        use crate::{codec::parse_json, sha256::from_hex};

        // Start after signature verification. Reuse a real device and removal,
        // then model a second owner who still has the same device.
        let fixture = parse_json(include_str!("../../../packages/protocol/test-vectors/kept-chain-v1.json")).unwrap();
        let shared = fixture.get("device").unwrap().as_str().unwrap().to_owned();
        let mut entries = fixture
            .get("keylog")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                let raw = from_hex(item.get("bytes").unwrap().as_str().unwrap()).unwrap();
                VerifiedKeylogEntry {
                    id: keylog_id(&raw),
                    entry: decode_keylog_entry(&raw).unwrap(),
                }
            });
        let initial = entries.next().unwrap();
        let mut removed = entries.next().unwrap();
        let mut other = initial.clone();
        other.entry.next.push(format!("sha384:{}", "0".repeat(96)));
        other.id = keylog_id(&encode_keylog_entry(&other.entry).unwrap());

        let mut step = first_step();
        step.policy.content.owners = vec![initial.id.clone(), other.id.clone()];
        step.policy.content.owners.sort();
        step.policy.id = policy_id(&step.policy.content).unwrap();
        let mut release = unsigned_release();
        release.policy = step.policy.id.clone();
        release.signers = step
            .policy
            .content
            .owners
            .iter()
            .map(|id| ReleaseSignerRef {
                person: id.clone(),
                keylog: id.clone(),
            })
            .collect();
        let id = statement_id(&encode_release(&release).unwrap());
        let next = encode_release(&Release {
            sequence: 1,
            previous: Some(id.clone()),
            ..release.clone()
        })
        .unwrap();
        removed.entry.retain = vec![statement_id(&next)];
        removed.id = keylog_id(&encode_keylog_entry(&removed.entry).unwrap());
        let missing = initial.id.clone();
        let known = other.id.clone();
        let logs = [vec![initial, removed], vec![other]]
            .into_iter()
            .map(|entries| {
                let person = entries[0].id.clone();
                let head = entries.last().unwrap().id.clone();
                (
                    person.clone(),
                    LogState {
                        person,
                        head,
                        entries,
                        ever_had_guardians: false,
                        attested_devices: BTreeSet::new(),
                        unrecognized_attestations: BTreeSet::new(),
                    },
                )
            })
            .collect();
        let steps = [step];
        let check = |later: &[&[u8]]| {
            let mut reader = ReleaseReader::new(&logs, &steps);
            reader.later = later;
            let good = release
                .signers
                .iter()
                .map(|s| (s.person.clone(), shared.clone()))
                .collect();
            check_decoded(
                &id,
                &release,
                &reader,
                Some(CheckedSignatures {
                    good,
                    ..CheckedSignatures::default()
                }),
            )
        };
        let alone = check(&[]);
        assert_eq!(alone.status, "verified");
        assert!(alone.warnings.is_empty());
        let both = check(&[&next]);
        assert_eq!(both.status, "invalid");
        assert_eq!(both.warnings.len(), 1);
        assert!(both.warnings[0].contains("has signatures for 2 owners"));
        assert!(!both.warnings[0].contains(&shared));
        assert!(both
            .reason
            .unwrap()
            .ends_with("It counts for none. 0 of 1 owners approved it."));

        // Guardian history excludes an owner before testing for shared devices.
        let mut guarded = logs.clone();
        guarded.get_mut(&missing).unwrap().ever_had_guardians = true;
        let count = |logs: &BTreeMap<String, LogState>| {
            let mut reader = ReleaseReader::new(logs, &steps);
            let later = [next.as_slice()];
            reader.later = &later;
            check_decoded(
                &id,
                &release,
                &reader,
                Some(CheckedSignatures {
                    good: vec![
                        (known.clone(), shared.clone()),
                        (missing.clone(), shared.clone()),
                    ],
                    ..CheckedSignatures::default()
                }),
            )
        };
        let one = count(&guarded);
        assert_eq!(one.status, "verified");
        assert!(one.warnings.is_empty());
        guarded.get_mut(&known).unwrap().ever_had_guardians = true;
        let none = count(&guarded);
        assert_eq!(none.status, "invalid");
        assert_eq!(
            none.reason.as_deref(),
            Some("Only 0 of 1 required owners are eligible because the policy forbids guardians.")
        );

        // The first owner's history is missing. A good signature from the
        // same device creates doubt. An unrelated entry cannot do that.
        let mut partial = logs.clone();
        partial.remove(&missing);
        let reader = ReleaseReader::new(&partial, &steps);
        let partial_check = |who: String| {
            check_decoded(
                &id,
                &release,
                &reader,
                Some(CheckedSignatures {
                    good: vec![(known.clone(), shared.clone())],
                    loose: vec![(who, shared.clone())],
                    unknown: None,
                }),
            )
        };
        assert_eq!(partial_check(keylog_id(b"stranger")).status, "verified");
        let missing_log = partial_check(missing.clone());
        assert_eq!(missing_log.status, "cannot-verify");
        assert_eq!(missing_log.reason.as_deref(), Some(NO_OWNER_LOG));
        assert!(missing_log.warnings.is_empty());

        let mut ahead = release.clone();
        ahead
            .signers
            .iter_mut()
            .find(|s| s.person == missing)
            .unwrap()
            .keylog = keylog_id(b"later head");
        let missing_head = check_decoded(
            &statement_id(&encode_release(&ahead).unwrap()),
            &ahead,
            &ReleaseReader::new(&logs, &steps),
            Some(CheckedSignatures {
                good: vec![(known, shared.clone()), (missing, shared)],
                loose: vec![],
                unknown: Some(NO_OWNER_LOG.into()),
            }),
        );
        assert_eq!(missing_head.status, "cannot-verify");
        assert_eq!(missing_head.reason.as_deref(), Some(NO_NAMED_HEAD));
        assert!(missing_head.warnings.is_empty());
    }

    #[test]
    fn a_person_can_name_only_one_head_once() {
        let mut release = unsigned_release();
        let decode = |r: &Release| decode_release(&encode_release(r).unwrap());
        assert!(decode(&release).is_ok());
        release.signers.push(release.signers[0].clone());
        for head in [keylog_id(b"original"), keylog_id(b"later")] {
            release.signers[1].keylog = head;
            assert_eq!(
                decode(&release).err().as_deref(),
                Some("The release names one signer twice.")
            );
        }
        release.signers[1].person = keylog_id(b"other person");
        assert!(decode(&release).is_ok());
    }

    #[test]
    fn a_record_without_approval_can_only_be_refused_or_request_newer_evidence() {
        let steps = [first_step()];
        let mut release = unsigned_release();
        let decoded = check_release_history(
            &statement_id(&encode_release(&release).unwrap()),
            &release,
            &steps,
            None,
        );
        assert_eq!(decoded.status, "invalid");
        assert_eq!(
            decoded.reason.as_deref(),
            Some("0 of 1 owners approved it.")
        );
        assert!(decoded.policy.is_none());

        release.policy_version = Some(3);
        let bytes = encode_release(&release).unwrap();
        let logs = BTreeMap::new();
        let pending = [Need::Record {
            id: statement_id(b"needed"),
        }];
        let mut reader = ReleaseReader::new(&logs, &steps);
        reader.pending = &pending;
        let stranger = ReleaseSignature {
            person: keylog_id(b"new"),
            key: String::new(),
            signature: String::new(),
        };
        let answer = verify_release_with_history(&bytes, &[stranger], reader);
        assert_eq!(answer.status, "cannot-verify");
        assert_eq!(
            answer.need,
            Some(vec![Need::Change { version: 2 }, pending[0].clone()])
        );
        assert!(answer.manifest.is_none());
    }
}
