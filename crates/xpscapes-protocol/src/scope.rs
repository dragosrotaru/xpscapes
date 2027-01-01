//! Canonical records for publishing to a particular project and branch.
//! Decoding a record says nothing about who approved it or whether it is current.

mod bootstrap;
mod names;
pub use names::folder_name;
mod check;
mod delegate;
mod heads;
mod history;
pub use check::{verify_scoped, Accepted, CheckOptions, SavedCheckpoint, ScopeReader};
mod live;
mod retention;
pub use live::Expiry;
pub use retention::{HeadRetention, Holder};
mod segments;
mod walk;
pub use heads::{counted_signers, HeadCount};
pub use segments::{ClosedBy, Segment};
pub use walk::{follow_scope, Failure, HeadFile, ScopeInput, ScopeWalk};
mod time;
use crate::csexp1::{
    c_record, decode_canonical_with_limits, encode_canonical, read_canonical_record,
    CanonicalValue as Value, MAX_CANONICAL_DEPTH,
};
use crate::release_policy::{
    is_valid_name, policy_content_from_canonical, PolicyContent, ReleaseSignature,
    MAX_ENTRY_SIGNATURE_CHARS, MAX_POLICY_OWNERS,
};
use crate::rotation::{MAX_CARRIES, MAX_VERSION};
use crate::sha256::{
    is_valid_keylog_id, is_valid_policy_id, is_valid_stmt_id, slot_id_from_bytes, statement_id,
};
use crate::sshsig::key_line;
pub use bootstrap::{load_bootstrap, Bootstrap};
use std::collections::BTreeMap;
pub use time::{effective_registry_deadline, format_scope_time, parse_scope_time};

pub const HEAD_NAMESPACE: &str = "xpscapes-scope-head@1";
const MAX_BYTES: usize = 65_536;
const GRANT_FORM: &str = "The record does not have the fields of a grant.";
const REVOKE_FORM: &str = "The record does not have the fields of a revoke.";
const ROLE_ERROR: &str =
    "A grant is for a software: or registry: project, from a root outside those names.";
const LINK_ERROR: &str = "The previous record or the root version is not valid.";
const CUT_ERROR: &str = "validThrough must name a release of the same project and branch.";
const DELEGATE_ERROR: &str = "The delegate is not a first policy, or it names head signers.";
const BOUNDS_ERROR: &str = "The bounds of the delegate are not valid.";
const EXPIRY_ERROR: &str = "The end date is not a time in the form YYYY-MM-DDTHH:MM:SSZ.";
const HEAD_FORM: &str = "The record does not have the fields of a head.";
const SCOPES_ERROR: &str = "The scopes of the head are not valid.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Software,
    Registry,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reader {
    Plain,
    Scoped(Role),
    Bad,
}

/// An invalid reserved name must never fall back to ordinary ownership.
pub fn reader_of(project: &str) -> Reader {
    let (role, name) = if let Some(name) = project.strip_prefix("software:") {
        (Role::Software, name)
    } else if let Some(name) = project.strip_prefix("registry:") {
        (Role::Registry, name)
    } else {
        return Reader::Plain;
    };
    let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if name.len() <= 64
        && name.bytes().next().is_some_and(alnum)
        && name
            .bytes()
            .all(|b| alnum(b) || matches!(b, b'.' | b'_' | b'-'))
    {
        Reader::Scoped(role)
    } else {
        Reader::Bad
    }
}

type Form<T> = Result<T, &'static str>;
type Fields<'a> = BTreeMap<&'a str, &'a Value>;

// Signed records use a subset of csexp1. Check this before choosing a
// field error. A symbol in a text field, for example, would change bytes
// when the other reader converts the record to plain values and back.
fn record_value(value: &Value) -> bool {
    match value {
        Value::Int(n) => (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(n),
        Value::Null | Value::Bool(_) | Value::Bytes(_) => true,
        Value::Str(text) => crate::tree::is_nfc(text),
        Value::List(items) if matches!(items.first(),Some(Value::Sym(tag)) if tag=="map@1") => {
            read_canonical_record(value, Some("map@1")).is_ok_and(|record| {
                record
                    .fields
                    .iter()
                    .all(|(key, v)| crate::tree::is_nfc(key) && record_value(v))
            })
        }
        Value::List(items) => items.iter().all(record_value),
        Value::Num(_) | Value::Sym(_) | Value::Kw(_) => false,
    }
}

fn decode_record(bytes: &[u8], limit: usize, reason: &'static str) -> Form<Value> {
    let value =
        decode_canonical_with_limits(bytes, MAX_CANONICAL_DEPTH, limit).map_err(|_| reason)?;
    if !record_value(&value) || encode_canonical(&value).map_err(|_| reason)? != bytes {
        return Err(reason);
    }
    Ok(value)
}

fn fields<'a>(value: &'a Value, keys: &[&str], error: &'static str) -> Form<Fields<'a>> {
    let rec = read_canonical_record(value, Some("map@1")).map_err(|_| error)?;
    if rec.fields.len() != keys.len() || keys.iter().any(|k| !rec.fields.contains_key(k)) {
        return Err(error);
    }
    Ok(rec.fields)
}

fn text(value: &Value) -> Option<&str> {
    if let Value::Str(s) = value {
        Some(s)
    } else {
        None
    }
}

fn name(value: &Value, error: &'static str) -> Form<String> {
    text(value)
        .filter(|s| is_valid_name(s))
        .map(str::to_owned)
        .ok_or(error)
}

fn nullable_id(value: &Value, error: &'static str) -> Form<Option<String>> {
    match value {
        Value::Null => Ok(None),
        Value::Str(id) if is_valid_stmt_id(id) => Ok(Some(id.clone())),
        _ => Err(error),
    }
}

fn people(value: &Value, error: &'static str) -> Form<Vec<String>> {
    let Value::List(items) = value else {
        return Err(error);
    };
    if !(1..=MAX_POLICY_OWNERS).contains(&items.len()) {
        return Err(error);
    }
    let mut result: Vec<String> = Vec::with_capacity(items.len());
    for item in items {
        let id = text(item)
            .filter(|id| is_valid_keylog_id(id))
            .ok_or(error)?;
        if result.last().is_some_and(|prev| prev.as_str() >= id) {
            return Err(error);
        }
        result.push(id.to_owned());
    }
    Ok(result)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RootRef {
    pub project: String,
    pub branch: String,
    pub chain: String,
}

impl RootRef {
    fn parse(value: &Value, error: &'static str) -> Form<Self> {
        let r = fields(value, &["project", "branch", "chain"], error)?;
        let project = name(r["project"], error)?;
        let chain = text(r["chain"])
            .filter(|id| is_valid_policy_id(id))
            .ok_or(error)?;
        Ok(Self {
            project,
            branch: name(r["branch"], error)?,
            chain: chain.to_owned(),
        })
    }

    fn value(&self) -> Value {
        c_record(
            "map@1",
            [
                ("project", Value::Str(self.project.clone())),
                ("branch", Value::Str(self.branch.clone())),
                ("chain", Value::Str(self.chain.clone())),
            ],
        )
        .expect("fixed root fields")
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Through {
    pub sequence: i64,
    pub id: String,
}

fn through(value: &Value, project: &str, branch: &str) -> Form<Option<Through>> {
    if matches!(value, Value::Null) {
        return Ok(None);
    }
    let cut = fields(value, &["project", "branch", "sequence", "id"], CUT_ERROR)?;
    if text(cut["project"]) != Some(project) || text(cut["branch"]) != Some(branch) {
        return Err(CUT_ERROR);
    }
    let Value::Int(sequence @ 0..=9_007_199_254_740_991) = cut["sequence"] else {
        return Err(CUT_ERROR);
    };
    let id = text(cut["id"])
        .filter(|id| is_valid_stmt_id(id))
        .ok_or(CUT_ERROR)?;
    Ok(Some(Through {
        sequence: *sequence,
        id: id.to_owned(),
    }))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub min_threshold: i64,
    pub allowed_owners: Vec<String>,
}

impl Bounds {
    pub fn covers(&self, policy: &PolicyContent) -> bool {
        policy.head_signers.is_none()
            && policy.threshold >= self.min_threshold
            && policy
                .owners
                .iter()
                .all(|id| self.allowed_owners.binary_search(id).is_ok())
    }
    fn parse(value: &Value, delegate: &PolicyContent) -> Form<Option<Self>> {
        if matches!(value, Value::Null) {
            return Ok(None);
        }
        let r = fields(value, &["minThreshold", "allowedOwners"], BOUNDS_ERROR)?;
        let allowed_owners = people(r["allowedOwners"], BOUNDS_ERROR)?;
        let Value::Int(min_threshold) = r["minThreshold"] else {
            return Err(BOUNDS_ERROR);
        };
        if !(1..=allowed_owners.len() as i64).contains(min_threshold) {
            return Err(BOUNDS_ERROR);
        }
        let limits = Self {
            min_threshold: *min_threshold,
            allowed_owners,
        };
        if !limits.covers(delegate) {
            return Err(BOUNDS_ERROR);
        }
        Ok(Some(limits))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub delegate: PolicyContent,
    pub rotation: Option<Bounds>,
    pub expires_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopeRecord {
    pub id: String,
    pub root: RootRef,
    pub root_version: i64,
    pub project: String,
    pub branch: String,
    pub previous: Option<String>,
    pub valid_through: Option<Through>,
    /// A revoke closes the previous grant and names no successor.
    pub grant: Option<Grant>,
}

impl ScopeRecord {
    /// A grant and a revoke with the same predecessor compete for one approval.
    pub fn slot(&self) -> String {
        scope_slot(
            &self.root,
            self.root_version,
            &self.project,
            &self.branch,
            self.previous.as_deref(),
        )
    }
}

fn scope_slot(
    root: &RootRef,
    version: i64,
    project: &str,
    branch: &str,
    after: Option<&str>,
) -> String {
    let record = c_record(
        "map@1",
        [
            ("kind", Value::Str("scope".into())),
            ("root", root.value()),
            ("rootVersion", Value::Int(version)),
            ("project", Value::Str(project.to_owned())),
            ("branch", Value::Str(branch.to_owned())),
            (
                "after",
                after.map_or(Value::Null, |id| Value::Str(id.to_owned())),
            ),
        ],
    )
    .expect("fixed slot fields");
    slot_id_from_bytes(&encode_canonical(&record).expect("bounded scope slot"))
}

pub fn decode_grant(bytes: &[u8]) -> Form<ScopeRecord> {
    decode_change(bytes, true)
}

pub fn decode_revoke(bytes: &[u8]) -> Form<ScopeRecord> {
    decode_change(bytes, false)
}

fn decode_change(bytes: &[u8], grant: bool) -> Form<ScopeRecord> {
    let (kind, error) = if grant {
        ("scope-grant", GRANT_FORM)
    } else {
        ("scope-revoke", REVOKE_FORM)
    };
    let raw = decode_record(bytes, MAX_BYTES, error)?;
    let mut keys = vec![
        "v",
        "kind",
        "root",
        "rootVersion",
        "project",
        "branch",
        "previous",
        "validThrough",
    ];
    if grant {
        keys.extend(["delegate", "rotation", "expires"])
    }
    let rec = fields(&raw, &keys, error)?;
    if rec["v"] != &Value::Int(1) || text(rec["kind"]) != Some(kind) {
        return Err(error);
    }
    let root = RootRef::parse(rec["root"], error)?;
    let branch = name(rec["branch"], error)?;
    let role_error = if grant { ROLE_ERROR } else { REVOKE_FORM };
    let project = name(rec["project"], role_error)?;
    if reader_of(&root.project) != Reader::Plain
        || !matches!(reader_of(&project), Reader::Scoped(_))
    {
        return Err(role_error);
    }
    let Value::Int(root_version @ 1..=MAX_VERSION) = rec["rootVersion"] else {
        return Err(LINK_ERROR);
    };
    let previous = nullable_id(rec["previous"], LINK_ERROR)?;
    if !grant && previous.is_none() {
        return Err(LINK_ERROR);
    }
    let valid_through = through(rec["validThrough"], &project, &branch)?;
    let grant = if grant {
        let delegate =
            policy_content_from_canonical(rec["delegate"]).map_err(|_| DELEGATE_ERROR)?;
        if delegate.version.is_some() || delegate.chain.is_some() || delegate.head_signers.is_some()
        {
            return Err(DELEGATE_ERROR);
        }
        let rotation = Bounds::parse(rec["rotation"], &delegate)?;
        let expires_ms =
            parse_scope_time(text(rec["expires"]).unwrap_or_default()).map_err(|_| EXPIRY_ERROR)?;
        Some(Grant {
            delegate,
            rotation,
            expires_ms,
        })
    } else {
        None
    };
    Ok(ScopeRecord {
        id: statement_id(bytes),
        root,
        root_version: *root_version,
        project,
        branch,
        previous,
        valid_through,
        grant,
    })
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeadEntry {
    pub project: String,
    pub branch: String,
    pub tip: String,
    pub delegate_top: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopeHead {
    pub id: String,
    pub root: RootRef,
    pub root_top: Option<String>,
    pub entries: Vec<HeadEntry>,
    pub expires_ms: i64,
    pub signers: Vec<String>,
}

fn head_entries(value: &Value) -> Form<Vec<HeadEntry>> {
    let Value::List(items) = value else {
        return Err(SCOPES_ERROR);
    };
    if !(1..=MAX_CARRIES).contains(&items.len()) {
        return Err(SCOPES_ERROR);
    }
    let mut entries: Vec<HeadEntry> = Vec::with_capacity(items.len());
    for item in items {
        let entry = fields(
            item,
            &["project", "branch", "tip", "delegateTop"],
            SCOPES_ERROR,
        )?;
        let project = name(entry["project"], SCOPES_ERROR)?;
        let branch = name(entry["branch"], SCOPES_ERROR)?;
        if !matches!(reader_of(&project), Reader::Scoped(_))
            || entries
                .last()
                .is_some_and(|prev| (&prev.project, &prev.branch) >= (&project, &branch))
        {
            return Err(SCOPES_ERROR);
        }
        let tip = nullable_id(entry["tip"], SCOPES_ERROR)?.ok_or(SCOPES_ERROR)?;
        let delegate_top = nullable_id(entry["delegateTop"], SCOPES_ERROR)?;
        entries.push(HeadEntry {
            project,
            branch,
            tip,
            delegate_top,
        });
    }
    Ok(entries)
}

/// Parse the signed list first. The later count needs each signer's latest
/// verified log and the original bytes of this exact list.
/// Read the untrusted signature list before converting it to typed
/// signatures. Dropping an extra field would turn a bad file into a good one.
pub fn head_signatures(value: &crate::codec::JsonValue) -> Form<Vec<ReleaseSignature>> {
    let entries = value.as_array().ok_or(HEAD_FORM)?;
    if !(1..=MAX_POLICY_OWNERS).contains(&entries.len()) {
        return Err(HEAD_FORM);
    }
    entries
        .iter()
        .map(|entry| {
            let read = |field: &str| {
                entry
                    .get(field)
                    .and_then(|item| item.as_str())
                    .ok_or(HEAD_FORM)
            };
            if entry.as_object().ok_or(HEAD_FORM)?.len() != 3 {
                return Err(HEAD_FORM);
            }
            let signature = read("signature")?;
            if signature
                .encode_utf16()
                .nth(MAX_ENTRY_SIGNATURE_CHARS)
                .is_some()
            {
                return Err(HEAD_FORM);
            }
            Ok(ReleaseSignature {
                person: read("person")?.into(),
                key: read("key")?.into(),
                signature: signature.into(),
            })
        })
        .collect()
}

pub fn decode_head(bytes: &[u8], signatures: &[ReleaseSignature]) -> Form<ScopeHead> {
    if !(1..=MAX_POLICY_OWNERS).contains(&signatures.len())
        || signatures.iter().any(|s| {
            s.signature
                .encode_utf16()
                .nth(MAX_ENTRY_SIGNATURE_CHARS)
                .is_some()
        })
    {
        return Err(HEAD_FORM);
    }
    let value = decode_record(bytes, MAX_BYTES, HEAD_FORM)?;
    let head = fields(
        &value,
        &[
            "v", "kind", "root", "rootTop", "scopes", "expires", "signers",
        ],
        HEAD_FORM,
    )?;
    if head["v"] != &Value::Int(1) || text(head["kind"]) != Some("scope-head") {
        return Err(HEAD_FORM);
    }
    let root = RootRef::parse(head["root"], HEAD_FORM)?;
    if reader_of(&root.project) != Reader::Plain {
        return Err(HEAD_FORM);
    }
    let root_top = nullable_id(head["rootTop"], HEAD_FORM)?;
    let expires_ms =
        parse_scope_time(text(head["expires"]).unwrap_or_default()).map_err(|_| HEAD_FORM)?;
    let signers = people(head["signers"], HEAD_FORM)?;
    for s in signatures {
        if signers.binary_search(&s.person).is_err()
            || s.key
                .encode_utf16()
                .nth(MAX_ENTRY_SIGNATURE_CHARS)
                .is_some()
            || key_line(&s.key).as_ref() != Ok(&s.key)
        {
            return Err(HEAD_FORM);
        }
    }
    let entries = head_entries(head["scopes"])?;
    Ok(ScopeHead {
        id: statement_id(bytes),
        root,
        root_top,
        entries,
        expires_ms,
        signers,
    })
}

#[cfg(test)]
mod tests;
