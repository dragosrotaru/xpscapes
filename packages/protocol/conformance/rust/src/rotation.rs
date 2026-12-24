//! Independent pure-Rust verifier for XP Scapes ownership policy rotations (`policy-rotate`),
//! resolve records (`policy-resolve`), slot hashing (`slot1:`), and the L1/L2/L3 walk (`follow_policy`).
//!
//! Matches `packages/protocol/src/modules/release/_domain/rotation.ts` (`std` only, zero crates).

use crate::devices::{independent, Devices};
use std::collections::{BTreeMap, BTreeSet};

use crate::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalError,
    CanonicalValue,
};
use crate::release_policy::{
    device_evidence, is_valid_name, policy_content_from_canonical, policy_content_to_canonical,
    policy_id, policy_problem, policy_step, DeviceEvidence, LogState, OwnerPolicy, PolicyContent,
    MAX_ANCHORS, MAX_LOG_ENTRIES,
};
use crate::scope::RootRef;
use crate::sha256::{
    is_valid_keylog_id, is_valid_policy_id, is_valid_stmt_id, slot_id_from_bytes, statement_id,
};
use crate::sshsig::{
    key_line, read_public_key, signature_form, verify_signature, SshSigPolicy, SshSigResult,
};

pub const ROTATION_NAMESPACE: &str = "xpscapes-policy-rotate@1";
pub const MAX_ROTATION_BYTES: usize = 65_536;
pub const MAX_RESOLVE_BYTES: usize = 65_536;
pub const MAX_JOINS: usize = 64;
pub const MAX_CARRIES: usize = 64;
pub const MAX_JOIN_TEXT: usize = 32_768;
pub const MAX_VERSION: i64 = 65_536;
pub const MAX_DROP: usize = 16;
pub const MAX_CHANGES: usize = 64;
pub const MAX_FOLLOW: usize = 16;
pub const MAX_RECORDS: usize = 256;
const MAX_SAFE_INT: i64 = (1i64 << 53) - 1;

const ROTATION_FORM: &str = "The record does not have the fields of a change of owners.";
const RESOLVE_FORM: &str = "The record does not have the fields of a resolve record.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cut {
    pub effective_after: Option<String>,
    pub from: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Join {
    pub person: String,
    pub keylog: String,
    pub key: String,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CarryDelegation {
    pub project: String,
    pub branch: String,
    pub tip: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyRotation {
    pub v: i64,
    pub kind: String,
    pub project: String,
    pub branch: String,
    pub effective_after: Option<String>,
    pub from: i64,
    pub chain: String,
    pub version: i64,
    pub previous_rotation: Option<String>,
    pub previous_policy: String,
    pub next: PolicyContent,
    pub joins: Vec<Join>,
    pub carry_delegations: Vec<CarryDelegation>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyResolve {
    pub v: i64,
    pub kind: String,
    pub project: String,
    pub branch: String,
    pub chain: String,
    pub version: i64,
    pub previous_policy: String,
    pub keep: Option<String>,
    pub drop: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Need {
    Keylog {
        person: String,
        after: Option<String>,
    },
    Change {
        version: i64,
    },
    Record {
        id: String,
    },
    Head {
        root: RootRef,
    },
    Grant {
        root: RootRef,
        project: String,
        branch: String,
        after: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub version: i64,
    pub policy: OwnerPolicy,
    pub rotation: Option<String>,
    pub cut: Option<Cut>,
    pub warnings: Vec<String>,
}

pub use crate::release_policy::Checkpoint as RotationCheckpoint;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub id: String,
    pub version: i64,
    pub from: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RotationCheck {
    Valid {
        id: String,
        record: Box<PolicyRotation>,
        step: Box<Step>,
    },
    Invalid {
        reason: String,
    },
    CannotVerify {
        reason: String,
        need: Vec<Need>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveCheck {
    Valid {
        id: String,
        version: i64,
        keep: Option<String>,
        drop: Vec<String>,
    },
    Invalid {
        reason: String,
    },
    CannotVerify {
        reason: String,
        need: Vec<Need>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Walk {
    Valid {
        steps: Vec<Step>,
        pending: Vec<Need>,
        candidates: Vec<Candidate>,
    },
    Conflict {
        version: i64,
        ids: Vec<String>,
        reason: String,
    },
    CannotVerify {
        reason: String,
        need: Vec<Need>,
        reset: Option<Option<RotationCheckpoint>>,
    },
    Invalid {
        reason: String,
    },
}

fn is_safe_int(n: i64) -> bool {
    (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n)
}

fn strictly_ascending(list: &[String]) -> bool {
    list.windows(2).all(|w| w[0].as_bytes() < w[1].as_bytes())
}

fn is_valid_key_form(key: &str) -> bool {
    if key.len() > MAX_JOIN_TEXT {
        return false;
    }
    key_line(key).ok().as_deref() == Some(key)
}

/// Stable UTF-8 sort key for evidence requests. Valid names and IDs
/// cannot contain a tab. An absent final field keeps its separator.
pub fn need_key(need: &Need) -> String {
    match need {
        Need::Keylog { person, after } => {
            format!("keylog\t{person}\t{}", after.as_deref().unwrap_or_default())
        }
        Need::Record { id } => format!("record\t{id}"),
        Need::Change { version } => format!("change\t{version}"),
        Need::Head { root } => format!("head\t{}\t{}\t{}", root.project, root.branch, root.chain),
        Need::Grant {
            root,
            project,
            branch,
            after,
        } => format!(
            "grant\t{}\t{}\t{}\t{project}\t{branch}\t{}",
            root.project,
            root.branch,
            root.chain,
            after.as_deref().unwrap_or_default()
        ),
    }
}

pub(crate) fn dedup_needs(list: Vec<Need>) -> Vec<Need> {
    let mut by_key = BTreeMap::new();
    for item in list {
        by_key.insert(need_key(&item), item);
    }
    by_key.into_values().collect()
}

fn chain_of(step: &Step) -> &str {
    step.policy
        .content
        .chain
        .as_deref()
        .unwrap_or(&step.policy.id)
}

fn cut_of(step: &Step) -> Cut {
    step.cut.clone().unwrap_or(Cut {
        effective_after: None,
        from: 0,
    })
}

fn step_key(step: &Step) -> &str {
    step.rotation.as_deref().unwrap_or("first")
}

pub fn encode_rotation(change: &PolicyRotation) -> Result<Vec<u8>, CanonicalError> {
    let mut carries = Vec::with_capacity(change.carry_delegations.len());
    for carry in &change.carry_delegations {
        carries.push(c_record(
            "map@1",
            [
                ("project", CanonicalValue::Str(carry.project.clone())),
                ("branch", CanonicalValue::Str(carry.branch.clone())),
                ("tip", CanonicalValue::Str(carry.tip.clone())),
            ],
        )?);
    }
    let mut join_vals = Vec::with_capacity(change.joins.len());
    for j in &change.joins {
        join_vals.push(c_record(
            "map@1",
            [
                ("person", CanonicalValue::Str(j.person.clone())),
                ("keylog", CanonicalValue::Str(j.keylog.clone())),
                ("key", CanonicalValue::Str(j.key.clone())),
                ("signature", CanonicalValue::Str(j.signature.clone())),
            ],
        )?);
    }
    let rec = c_record(
        "map@1",
        [
            ("v", CanonicalValue::Int(change.v)),
            ("kind", CanonicalValue::Str(change.kind.clone())),
            ("project", CanonicalValue::Str(change.project.clone())),
            ("branch", CanonicalValue::Str(change.branch.clone())),
            (
                "effectiveAfter",
                match &change.effective_after {
                    Some(s) => CanonicalValue::Str(s.clone()),
                    None => CanonicalValue::Null,
                },
            ),
            ("from", CanonicalValue::Int(change.from)),
            ("chain", CanonicalValue::Str(change.chain.clone())),
            ("version", CanonicalValue::Int(change.version)),
            (
                "previousRotation",
                match &change.previous_rotation {
                    Some(s) => CanonicalValue::Str(s.clone()),
                    None => CanonicalValue::Null,
                },
            ),
            (
                "previousPolicy",
                CanonicalValue::Str(change.previous_policy.clone()),
            ),
            ("next", policy_content_to_canonical(&change.next)?),
            ("joins", CanonicalValue::List(join_vals)),
            ("carryDelegations", CanonicalValue::List(carries)),
        ],
    )?;
    encode_canonical(&rec)
}

pub fn encode_resolve(resolve: &PolicyResolve) -> Result<Vec<u8>, CanonicalError> {
    let rec = c_record(
        "map@1",
        [
            ("v", CanonicalValue::Int(resolve.v)),
            ("kind", CanonicalValue::Str(resolve.kind.clone())),
            ("project", CanonicalValue::Str(resolve.project.clone())),
            ("branch", CanonicalValue::Str(resolve.branch.clone())),
            ("chain", CanonicalValue::Str(resolve.chain.clone())),
            ("version", CanonicalValue::Int(resolve.version)),
            (
                "previousPolicy",
                CanonicalValue::Str(resolve.previous_policy.clone()),
            ),
            (
                "keep",
                match &resolve.keep {
                    Some(s) => CanonicalValue::Str(s.clone()),
                    None => CanonicalValue::Null,
                },
            ),
            (
                "drop",
                CanonicalValue::List(
                    resolve
                        .drop
                        .iter()
                        .map(|s| CanonicalValue::Str(s.clone()))
                        .collect(),
                ),
            ),
        ],
    )?;
    encode_canonical(&rec)
}

pub fn join_bytes(change: &PolicyRotation) -> Result<Vec<u8>, CanonicalError> {
    let mut bare = change.clone();
    bare.joins.clear();
    encode_rotation(&bare)
}

pub fn slot_hash(
    kind: &str,
    project: &str,
    branch: &str,
    chain: &str,
    version: i64,
    after: Option<&str>,
) -> String {
    let rec = c_record(
        "map@1",
        [
            ("kind", CanonicalValue::Str(kind.to_owned())),
            ("project", CanonicalValue::Str(project.to_owned())),
            ("branch", CanonicalValue::Str(branch.to_owned())),
            ("chain", CanonicalValue::Str(chain.to_owned())),
            ("version", CanonicalValue::Int(version)),
            (
                "after",
                match after {
                    Some(s) => CanonicalValue::Str(s.to_owned()),
                    None => CanonicalValue::Null,
                },
            ),
        ],
    )
    .expect("slot record keys valid");
    let bytes = encode_canonical(&rec).expect("slot record encodes");
    slot_id_from_bytes(&bytes)
}

pub fn slot_of_rotation(change: &PolicyRotation) -> String {
    slot_hash(
        &change.kind,
        &change.project,
        &change.branch,
        &change.chain,
        change.version,
        change.previous_rotation.as_deref(),
    )
}

pub fn slot_of_resolve(resolve: &PolicyResolve) -> String {
    slot_hash(
        &resolve.kind,
        &resolve.project,
        &resolve.branch,
        &resolve.chain,
        resolve.version,
        Some(&resolve.previous_policy),
    )
}

fn parse_carries(value: &CanonicalValue) -> Result<Vec<CarryDelegation>, String> {
    let CanonicalValue::List(items) = value else {
        return Err(ROTATION_FORM.into());
    };
    if items.len() > MAX_CARRIES {
        return Err(ROTATION_FORM.into());
    }
    let mut carries: Vec<CarryDelegation> = Vec::with_capacity(items.len());
    for item in items {
        let rec = read_canonical_record(item, Some("map@1")).map_err(|_| ROTATION_FORM)?;
        if rec.keys.len() != 3 {
            return Err(ROTATION_FORM.into());
        }
        let (
            Some(CanonicalValue::Str(project)),
            Some(CanonicalValue::Str(branch)),
            Some(CanonicalValue::Str(tip)),
        ) = (
            rec.fields.get("project"),
            rec.fields.get("branch"),
            rec.fields.get("tip"),
        )
        else {
            return Err(ROTATION_FORM.into());
        };
        // One tip per place. The tip itself is never a tie breaker.
        if !matches!(
            crate::scope::reader_of(project),
            crate::scope::Reader::Scoped(_)
        ) || !is_valid_name(branch)
            || !is_valid_stmt_id(tip)
            || carries
                .last()
                .is_some_and(|last| (&last.project, &last.branch) >= (project, branch))
        {
            return Err(ROTATION_FORM.into());
        }
        carries.push(CarryDelegation {
            project: project.clone(),
            branch: branch.clone(),
            tip: tip.clone(),
        });
    }
    Ok(carries)
}

fn parse_rotation_from_value(value: &CanonicalValue) -> Result<PolicyRotation, String> {
    let rec = read_canonical_record(value, Some("map@1")).map_err(|_| ROTATION_FORM)?;
    if rec.keys.len() != 13 {
        return Err(ROTATION_FORM.into());
    }
    let v = match rec.fields.get("v") {
        Some(CanonicalValue::Int(1)) => 1,
        _ => return Err(ROTATION_FORM.into()),
    };
    let kind = match rec.fields.get("kind") {
        Some(CanonicalValue::Str(s)) if s == "policy-rotate" => s.clone(),
        _ => return Err(ROTATION_FORM.into()),
    };
    let project = match rec.fields.get("project") {
        Some(CanonicalValue::Str(s)) if is_valid_name(s) => s.clone(),
        _ => return Err(ROTATION_FORM.into()),
    };
    let branch = match rec.fields.get("branch") {
        Some(CanonicalValue::Str(s)) if is_valid_name(s) => s.clone(),
        _ => return Err(ROTATION_FORM.into()),
    };
    let effective_after = match rec.fields.get("effectiveAfter") {
        Some(CanonicalValue::Null) => None,
        Some(CanonicalValue::Str(s)) if is_valid_stmt_id(s) => Some(s.clone()),
        _ => return Err(ROTATION_FORM.into()),
    };
    let from = match rec.fields.get("from") {
        Some(CanonicalValue::Int(n)) if is_safe_int(*n) && *n >= 0 => *n,
        _ => return Err(ROTATION_FORM.into()),
    };
    if effective_after.is_none() != (from == 0) {
        return Err(ROTATION_FORM.into());
    }
    let chain = match rec.fields.get("chain") {
        Some(CanonicalValue::Str(s)) if is_valid_policy_id(s) => s.clone(),
        _ => return Err(ROTATION_FORM.into()),
    };
    let version = match rec.fields.get("version") {
        Some(CanonicalValue::Int(n)) if is_safe_int(*n) && (2..=MAX_VERSION).contains(n) => *n,
        _ => return Err(ROTATION_FORM.into()),
    };
    let previous_rotation = match rec.fields.get("previousRotation") {
        Some(CanonicalValue::Null) => None,
        Some(CanonicalValue::Str(s)) if is_valid_stmt_id(s) => Some(s.clone()),
        _ => return Err(ROTATION_FORM.into()),
    };
    if previous_rotation.is_none() != (version == 2) {
        return Err(ROTATION_FORM.into());
    }
    let previous_policy = match rec.fields.get("previousPolicy") {
        Some(CanonicalValue::Str(s)) if is_valid_policy_id(s) => s.clone(),
        _ => return Err(ROTATION_FORM.into()),
    };
    if (previous_policy == chain) != (version == 2) {
        return Err(ROTATION_FORM.into());
    }

    let carry_delegations =
        parse_carries(rec.fields.get("carryDelegations").ok_or(ROTATION_FORM)?)?;
    let joins = match rec.fields.get("joins") {
        Some(CanonicalValue::List(items)) if items.len() <= MAX_JOINS => {
            let mut out = Vec::with_capacity(items.len());
            let mut heads: BTreeMap<String, String> = BTreeMap::new();
            for item in items {
                let jrec = read_canonical_record(item, Some("map@1")).map_err(|_| ROTATION_FORM)?;
                if jrec.keys.len() != 4 {
                    return Err(ROTATION_FORM.into());
                }
                let person = match jrec.fields.get("person") {
                    Some(CanonicalValue::Str(s)) if is_valid_keylog_id(s) => s.clone(),
                    _ => return Err(ROTATION_FORM.into()),
                };
                let keylog = match jrec.fields.get("keylog") {
                    Some(CanonicalValue::Str(s)) if is_valid_keylog_id(s) => s.clone(),
                    _ => return Err(ROTATION_FORM.into()),
                };
                let key = match jrec.fields.get("key") {
                    Some(CanonicalValue::Str(s)) if is_valid_key_form(s) => s.clone(),
                    _ => return Err(ROTATION_FORM.into()),
                };
                let signature = match jrec.fields.get("signature") {
                    Some(CanonicalValue::Str(s))
                        if s.len() <= MAX_JOIN_TEXT && signature_form(s) =>
                    {
                        s.clone()
                    }
                    _ => return Err(ROTATION_FORM.into()),
                };
                if let Some(prev_head) = heads.get(&person) {
                    if prev_head != &keylog {
                        return Err(ROTATION_FORM.into());
                    }
                } else {
                    heads.insert(person.clone(), keylog.clone());
                }
                if let Some(prev) = out.last() {
                    let prev: &Join = prev;
                    let ord = prev
                        .person
                        .as_bytes()
                        .cmp(person.as_bytes())
                        .then_with(|| prev.key.as_bytes().cmp(key.as_bytes()));
                    if ord != std::cmp::Ordering::Less {
                        return Err(ROTATION_FORM.into());
                    }
                }
                out.push(Join {
                    person,
                    keylog,
                    key,
                    signature,
                });
            }
            out
        }
        _ => return Err(ROTATION_FORM.into()),
    };

    let next_val = rec.fields.get("next").ok_or(ROTATION_FORM)?;
    let next = policy_content_from_canonical(next_val)
        .map_err(|p| format!("The next policy is not valid. {p}"))?;
    if next.version != Some(version) || next.chain.as_deref() != Some(chain.as_str()) {
        return Err(ROTATION_FORM.into());
    }

    Ok(PolicyRotation {
        v,
        kind,
        project,
        branch,
        effective_after,
        from,
        chain,
        version,
        previous_rotation,
        previous_policy,
        next,
        joins,
        carry_delegations,
    })
}

fn parse_resolve_from_value(value: &CanonicalValue) -> Result<PolicyResolve, String> {
    let rec = read_canonical_record(value, Some("map@1")).map_err(|_| RESOLVE_FORM)?;
    if rec.keys.len() != 9 {
        return Err(RESOLVE_FORM.into());
    }
    let v = match rec.fields.get("v") {
        Some(CanonicalValue::Int(1)) => 1,
        _ => return Err(RESOLVE_FORM.into()),
    };
    let kind = match rec.fields.get("kind") {
        Some(CanonicalValue::Str(s)) if s == "policy-resolve" => s.clone(),
        _ => return Err(RESOLVE_FORM.into()),
    };
    let project = match rec.fields.get("project") {
        Some(CanonicalValue::Str(s)) if is_valid_name(s) => s.clone(),
        _ => return Err(RESOLVE_FORM.into()),
    };
    let branch = match rec.fields.get("branch") {
        Some(CanonicalValue::Str(s)) if is_valid_name(s) => s.clone(),
        _ => return Err(RESOLVE_FORM.into()),
    };
    let chain = match rec.fields.get("chain") {
        Some(CanonicalValue::Str(s)) if is_valid_policy_id(s) => s.clone(),
        _ => return Err(RESOLVE_FORM.into()),
    };
    let version = match rec.fields.get("version") {
        Some(CanonicalValue::Int(n)) if is_safe_int(*n) && *n >= 2 => *n,
        _ => return Err(RESOLVE_FORM.into()),
    };
    let previous_policy = match rec.fields.get("previousPolicy") {
        Some(CanonicalValue::Str(s)) if is_valid_policy_id(s) => s.clone(),
        _ => return Err(RESOLVE_FORM.into()),
    };
    let keep = match rec.fields.get("keep") {
        Some(CanonicalValue::Null) => None,
        Some(CanonicalValue::Str(s)) if is_valid_stmt_id(s) => Some(s.clone()),
        _ => return Err(RESOLVE_FORM.into()),
    };
    let drop = match rec.fields.get("drop") {
        Some(CanonicalValue::List(items)) if !items.is_empty() && items.len() <= MAX_DROP => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let CanonicalValue::Str(s) = item else {
                    return Err(RESOLVE_FORM.into());
                };
                if !is_valid_stmt_id(s) {
                    return Err(RESOLVE_FORM.into());
                }
                out.push(s.clone());
            }
            if !strictly_ascending(&out) {
                return Err(RESOLVE_FORM.into());
            }
            if let Some(k) = &keep {
                if out.contains(k) {
                    return Err(RESOLVE_FORM.into());
                }
            }
            out
        }
        _ => return Err(RESOLVE_FORM.into()),
    };

    Ok(PolicyResolve {
        v,
        kind,
        project,
        branch,
        chain,
        version,
        previous_policy,
        keep,
        drop,
    })
}

pub fn decode_rotation(bytes: &[u8]) -> Result<PolicyRotation, String> {
    if bytes.len() > MAX_ROTATION_BYTES {
        return Err("The change of owners is too large.".into());
    }
    let val = decode_canonical(bytes).map_err(|_| ROTATION_FORM)?;
    let parsed = parse_rotation_from_value(&val)?;
    let reencoded = encode_rotation(&parsed).map_err(|e| e.to_string())?;
    if reencoded != bytes {
        return Err(ROTATION_FORM.into());
    }
    Ok(parsed)
}

pub fn decode_resolve(bytes: &[u8]) -> Result<PolicyResolve, String> {
    if bytes.len() > MAX_RESOLVE_BYTES {
        return Err("The resolve record is too large.".into());
    }
    let val = decode_canonical(bytes).map_err(|_| RESOLVE_FORM)?;
    let parsed = parse_resolve_from_value(&val)?;
    let reencoded = encode_resolve(&parsed).map_err(|e| e.to_string())?;
    if reencoded != bytes {
        return Err(RESOLVE_FORM.into());
    }
    Ok(parsed)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Level {
    Full,
    Plain,
}

#[derive(Clone)]
struct AnchorIndex {
    by_id: BTreeMap<String, (usize, String)>,
    by_slot: BTreeMap<String, Vec<(usize, String)>>,
}

struct Session<'a> {
    project: &'a str,
    branch: &'a str,
    logs: &'a BTreeMap<String, LogState>,
    changes: &'a BTreeMap<String, PolicyRotation>,
    resolves: &'a BTreeMap<String, PolicyResolve>,
    indexes: BTreeMap<String, AnchorIndex>,
    slots: BTreeMap<String, String>,
}

impl<'a> Session<'a> {
    fn new(
        project: &'a str,
        branch: &'a str,
        logs: &'a BTreeMap<String, LogState>,
        changes: &'a BTreeMap<String, PolicyRotation>,
        resolves: &'a BTreeMap<String, PolicyResolve>,
    ) -> Self {
        let mut indexes = BTreeMap::new();
        for (person, log) in logs {
            let mut by_id = BTreeMap::new();
            let mut by_slot: BTreeMap<String, Vec<(usize, String)>> = BTreeMap::new();
            for (at, verified) in log.entries.iter().enumerate() {
                if let Some(anchors) = &verified.entry.anchors {
                    for a in anchors {
                        by_id.insert(a.id.clone(), (at, a.slot.clone()));
                        by_slot
                            .entry(a.slot.clone())
                            .or_default()
                            .push((at, a.id.clone()));
                    }
                }
            }
            indexes.insert(person.clone(), AnchorIndex { by_id, by_slot });
        }
        let mut slots = BTreeMap::new();
        for (id, change) in changes {
            slots.insert(id.clone(), slot_of_rotation(change));
        }
        for (id, resolve) in resolves {
            slots.insert(id.clone(), slot_of_resolve(resolve));
        }
        Self {
            project,
            branch,
            logs,
            changes,
            resolves,
            indexes,
            slots,
        }
    }

    fn slot(&self, id: &str) -> &str {
        self.slots.get(id).map(String::as_str).unwrap()
    }
}

enum OwnerJoin {
    Ready(Devices, BTreeMap<String, String>),
    CannotVerify(String, Vec<Need>),
}

fn check_owner_join(s: &Session<'_>, change: &PolicyRotation, person: &str) -> OwnerJoin {
    let Some(log) = s.logs.get(person) else {
        return OwnerJoin::CannotVerify(
            format!("The reader does not have the key log of the new owner {person}."),
            vec![Need::Keylog {
                person: person.to_owned(),
                after: None,
            }],
        );
    };
    let joins: Vec<&Join> = change.joins.iter().filter(|j| j.person == person).collect();
    let head_id = &joins[0].keylog;
    let Some(head) = log.entries.iter().find(|e| &e.id == head_id) else {
        return OwnerJoin::CannotVerify(
            format!(
                "A join names a head of the key log of {person} that this reader does not have."
            ),
            vec![Need::Keylog {
                person: person.to_owned(),
                after: Some(log.head.clone()),
            }],
        );
    };
    let bytes = join_bytes(change).expect("join bytes encode");
    let mut devices = Devices::default();
    for suite in head
        .entry
        .suites
        .iter()
        .chain(change.next.required_suites.iter().flatten())
    {
        devices.require(suite);
    }
    // A join is permanent at its declared head. Later removals do not undo it.
    let mut unchecked = BTreeMap::new();
    for join in joins {
        if !head.entry.devices.contains(&join.key) {
            continue;
        }
        let Ok(pk) = read_public_key(&join.key) else {
            continue;
        };
        let policy = SshSigPolicy::xpscapes(ROTATION_NAMESPACE, pk.blob);
        match verify_signature(&join.signature, &bytes, &policy) {
            SshSigResult::Valid { .. } => devices.record(&join.key),
            SshSigResult::Unsupported(reason) => {
                unchecked.entry(pk.key_type).or_insert(reason);
            }
            SshSigResult::Invalid(_) => {}
        }
    }
    OwnerJoin::Ready(devices, unchecked)
}

fn resolve_approvals(
    s: &Session<'_>,
    rid: &str,
    slot: &str,
    policy: &PolicyContent,
) -> ApprovalSummary {
    let mut result = ApprovalSummary::default();
    let owners: BTreeSet<&str> = policy.owners.iter().map(String::as_str).collect();
    for owner in owners {
        let log = s.logs.get(owner);
        if policy.forbid_guardians != Some(false) && log.is_some_and(LogState::has_guardian_history)
        {
            result.guardian_disqualified = true;
            continue;
        }
        let item = s.indexes.get(owner).and_then(|idx| idx.by_id.get(rid));
        if let Some((_, item_slot)) = item {
            if item_slot == slot {
                result.count += 1;
                continue;
            }
        }
        result.missing.push(owner.to_owned());
        result.need.push(Need::Keylog {
            person: owner.to_owned(),
            after: log.map(|l| l.head.clone()),
        });
    }
    result
}

fn excuse_gap(s: &Session<'_>, rid: &str, resolve: &PolicyResolve) -> (bool, Vec<Need>) {
    let mut stable = true;
    let mut need = Vec::new();
    let slot = s.slot(rid);
    for did in &resolve.drop {
        let Some(change) = s.changes.get(did) else {
            stable = false;
            need.push(Need::Record { id: did.clone() });
            continue;
        };
        let approvals = resolve_approvals(s, rid, slot, &change.next);
        if (approvals.count as i64) < change.next.threshold {
            stable = false;
            need.extend(approvals.need);
        }
    }
    (stable, need)
}

fn excuses_for(
    s: &Session<'_>,
    index: &AnchorIndex,
    before: &Step,
) -> BTreeMap<String, Vec<usize>> {
    let mut map: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (rid, resolve) in s.resolves {
        let Some((at, item_slot)) = index.by_id.get(rid) else {
            continue;
        };
        if resolve.version != before.version + 1 || resolve.previous_policy != before.policy.id {
            continue;
        }
        if item_slot != s.slot(rid) {
            continue;
        }
        if !matches!(
            resolve_check_inner(s, rid, resolve, before, Level::Plain),
            ResolveCheck::Valid { .. }
        ) {
            continue;
        }
        if !excuse_gap(s, rid, resolve).0 {
            continue;
        }
        for dropped in &resolve.drop {
            map.entry(dropped.clone()).or_default().push(*at);
        }
    }
    map
}

#[derive(Default)]
struct ApprovalSummary {
    count: usize,
    guardian_disqualified: bool,
    missing: Vec<String>,
    burned: Vec<(String, String)>,
    need: Vec<Need>,
}

impl ApprovalSummary {
    // A missing log might still provide an approval. A known guardian
    // history cannot be erased by a later update to the same log.
    fn blocked_by_guardians(&self, threshold: i64) -> bool {
        self.guardian_disqualified && ((self.count + self.missing.len()) as i64) < threshold
    }
}

fn check_approvals(
    s: &Session<'_>,
    id: &str,
    change: &PolicyRotation,
    before: &Step,
    level: Level,
) -> ApprovalSummary {
    let slot_of_change = s.slot(id);
    let resolve_slot = slot_hash(
        "policy-resolve",
        &change.project,
        &change.branch,
        &change.chain,
        change.version,
        Some(&before.policy.id),
    );
    let mut count = 0usize;
    let mut guardian_disqualified = false;
    let mut missing = Vec::new();
    let mut burned = Vec::new();
    let mut need = Vec::new();

    let owners: BTreeSet<&str> = before
        .policy
        .content
        .owners
        .iter()
        .map(String::as_str)
        .collect();
    for owner in owners {
        let Some(log) = s.logs.get(owner) else {
            missing.push(owner.to_owned());
            need.push(Need::Keylog {
                person: owner.to_owned(),
                after: None,
            });
            continue;
        };
        if before.policy.content.forbid_guardians != Some(false) && log.has_guardian_history() {
            guardian_disqualified = true;
            continue;
        }
        let index = s.indexes.get(owner).unwrap();
        let Some((item_at, item_slot)) = index.by_id.get(id) else {
            missing.push(owner.to_owned());
            need.push(Need::Keylog {
                person: owner.to_owned(),
                after: Some(log.head.clone()),
            });
            continue;
        };
        if item_slot != slot_of_change {
            missing.push(owner.to_owned());
            need.push(Need::Keylog {
                person: owner.to_owned(),
                after: Some(log.head.clone()),
            });
            continue;
        }

        let mut owner_excuses: Option<BTreeMap<String, Vec<usize>>> = None;
        let mut first_other: Option<(usize, &str)> = None;
        if let Some(slot_items) = index.by_slot.get(slot_of_change) {
            for (other_at, other_id) in slot_items {
                if other_at > item_at {
                    break;
                }
                if other_id == id {
                    continue;
                }
                let excused = if level == Level::Full {
                    let exc = owner_excuses.get_or_insert_with(|| excuses_for(s, index, before));
                    exc.get(other_id)
                        .is_some_and(|ms| ms.iter().any(|&m| m > *other_at && m <= *item_at))
                } else {
                    false
                };
                if !excused {
                    first_other = Some((*other_at, other_id.as_str()));
                    break;
                }
            }
        }

        let Some((first_at, first_id)) = first_other else {
            count += 1;
            continue;
        };
        burned.push((owner.to_owned(), first_id.to_owned()));
        if let Some(between_items) = index.by_slot.get(&resolve_slot) {
            for (between_at, between_id) in between_items {
                if *between_at <= first_at || *between_at > *item_at {
                    continue;
                }
                let Some(held) = s.resolves.get(between_id) else {
                    need.push(Need::Record {
                        id: between_id.clone(),
                    });
                    continue;
                };
                if level != Level::Full || !held.drop.iter().any(|d| d == first_id) {
                    continue;
                }
                if s.slot(between_id) != resolve_slot {
                    continue;
                }
                if !matches!(
                    resolve_check_inner(s, between_id, held, before, Level::Plain),
                    ResolveCheck::Valid { .. }
                ) {
                    continue;
                }
                need.extend(excuse_gap(s, between_id, held).1);
            }
        }
    }

    ApprovalSummary {
        count,
        guardian_disqualified,
        missing,
        burned,
        need,
    }
}

fn rotation_check_inner(
    s: &Session<'_>,
    id: &str,
    change: &PolicyRotation,
    before: &Step,
    level: Level,
) -> RotationCheck {
    if change.project != s.project {
        return RotationCheck::Invalid {
            reason: "The change of owners is for another project.".into(),
        };
    }
    if change.branch != s.branch {
        return RotationCheck::Invalid {
            reason: "The change of owners is not for this branch.".into(),
        };
    }
    if change.chain != chain_of(before) {
        return RotationCheck::Invalid {
            reason: "The change of owners is for another chain of policies.".into(),
        };
    }
    if change.version != before.version + 1
        || change.previous_policy != before.policy.id
        || change.previous_rotation != before.rotation
    {
        return RotationCheck::Invalid {
            reason: "The change of owners does not come after the policy that this reader holds."
                .into(),
        };
    }
    let warnings = match policy_step(&before.policy.content, &change.next) {
        Ok(w) => w,
        Err(reason) => return RotationCheck::Invalid { reason },
    };

    let added: BTreeSet<&str> = change
        .next
        .owners
        .iter()
        .filter(|o| !before.policy.content.owners.contains(o))
        .map(String::as_str)
        .collect();
    if change
        .joins
        .iter()
        .any(|j| !added.contains(j.person.as_str()))
    {
        return RotationCheck::Invalid {
            reason: "The change has a signature of a person who is not a new owner.".into(),
        };
    }
    for &p in &added {
        if !change.joins.iter().any(|j| j.person == p) {
            return RotationCheck::Invalid {
                reason: format!("The new owner {p} did not join the change."),
            };
        }
    }

    let mut waiting = BTreeMap::new();
    let mut candidates = BTreeMap::new();
    let mut unsupported = BTreeMap::new();
    for &person in &added {
        match check_owner_join(s, change, person) {
            OwnerJoin::Ready(devices, unchecked) => {
                candidates.insert(person.to_owned(), devices);
                unsupported.insert(person, unchecked);
            }
            OwnerJoin::CannotVerify(reason, need) => {
                waiting.insert(person, (reason, need));
            }
        }
    }
    let approved = independent(&candidates);
    for (person, devices) in &candidates {
        for suite in approved.missing(devices) {
            let Some(reason) = unsupported[person.as_str()].get(suite) else {
                let mut reasons = approved.warnings("new owners");
                reasons.push(format!(
                    "The new owner {person} did not sign the change with a device for each suite."
                ));
                return RotationCheck::Invalid {
                    reason: reasons.join(" "),
                };
            };
            waiting
                .entry(person.as_str())
                .or_insert_with(|| (reason.clone(), Vec::new()));
        }
        if change.next.require_attested != Some(true) || waiting.contains_key(person.as_str()) {
            continue;
        }
        match device_evidence(&s.logs[person], &approved, devices) {
            DeviceEvidence::Attested => {}
            DeviceEvidence::UnrecognizedRoot => {
                waiting.insert(person.as_str(), (format!(
                    "This reader does not recognize the hardware attestation root of the new owner {person}."
                ), Vec::new()));
            }
            DeviceEvidence::Unattested => {
                let mut reasons = approved.warnings("new owners");
                reasons.push(format!(
                    "The new owner {person} did not join the change with an attested hardware device."
                ));
                return RotationCheck::Invalid {
                    reason: reasons.join(" "),
                };
            }
        }
    }
    if !waiting.is_empty() {
        let (reasons, needs): (Vec<_>, Vec<_>) = waiting.into_values().unzip();
        return RotationCheck::CannotVerify {
            reason: reasons.join(" "),
            need: dedup_needs(needs.into_iter().flatten().collect()),
        };
    }

    if change.next.forbid_guardians != Some(false) {
        for owner in &change.next.owners {
            if s.logs
                .get(owner)
                .is_some_and(LogState::has_guardian_history)
            {
                return RotationCheck::Invalid {
                    reason: format!(
                        "The policy forbids guardians, and owner {owner} has guardian history."
                    ),
                };
            }
        }
    }
    let approvals = check_approvals(s, id, change, before, level);
    let threshold = before.policy.content.threshold;
    let count = approvals.count;
    if (count as i64) < threshold {
        if approvals.blocked_by_guardians(threshold) {
            return RotationCheck::Invalid {
                reason: format!("{count} of {threshold} eligible owners of the policy before approved the change because the policy forbids guardians."),
            };
        }
        let ApprovalSummary {
            missing,
            burned,
            need,
            ..
        } = approvals;
        let mut reason = format!(
            "{count} of {threshold} owners of the policy before approved the change in their key logs."
        );
        if !missing.is_empty() {
            reason.push_str(&format!(
                " The reader needs newer key logs of: {}.",
                missing.join(", ")
            ));
        }
        for (owner, other) in burned {
            reason.push_str(&format!(
                " {owner} approved another change for version {} first: {other}. That approval counts, not this one.",
                change.version
            ));
        }
        return RotationCheck::CannotVerify {
            reason,
            need: dedup_needs(need),
        };
    }

    let next_id = policy_id(&change.next).expect("valid policy encodes");
    let step = Step {
        version: change.version,
        policy: OwnerPolicy {
            id: next_id,
            content: change.next.clone(),
        },
        rotation: Some(id.to_owned()),
        cut: Some(Cut {
            effective_after: change.effective_after.clone(),
            from: change.from,
        }),
        warnings,
    };
    RotationCheck::Valid {
        id: id.to_owned(),
        record: Box::new(change.clone()),
        step: Box::new(step),
    }
}

fn excluded_by(s: &Session<'_>, resolve: &PolicyResolve) -> Vec<String> {
    if resolve.keep.is_none() {
        return resolve.drop.clone();
    }
    let mut set: BTreeSet<String> = resolve.drop.iter().cloned().collect();
    for (cid, c) in s.changes {
        if resolve.keep.as_deref() != Some(cid.as_str())
            && c.version == resolve.version
            && c.previous_policy == resolve.previous_policy
        {
            set.insert(cid.clone());
        }
    }
    set.into_iter().collect()
}

fn resolve_check_inner(
    s: &Session<'_>,
    id: &str,
    resolve: &PolicyResolve,
    before: &Step,
    level: Level,
) -> ResolveCheck {
    if resolve.project != s.project
        || resolve.branch != s.branch
        || resolve.chain != chain_of(before)
    {
        return ResolveCheck::Invalid {
            reason: "The resolve record is for another project or branch.".into(),
        };
    }
    if resolve.version != before.version + 1 || resolve.previous_policy != before.policy.id {
        return ResolveCheck::Invalid {
            reason: "The resolve record does not come after the policy that this reader holds."
                .into(),
        };
    }
    if let Some(keep) = &resolve.keep {
        if !s.changes.contains_key(keep) {
            return ResolveCheck::CannotVerify {
                reason: format!(
                    "The reader does not have the change {keep} that the resolve record keeps."
                ),
                need: vec![Need::Record { id: keep.clone() }],
            };
        }
    }
    let excluded = excluded_by(s, resolve);
    let mut groups: Vec<(String, &PolicyContent)> =
        vec![("the policy before".into(), &before.policy.content)];
    if let Some(keep) = &resolve.keep {
        groups.push(("the kept policy".into(), &s.changes.get(keep).unwrap().next));
    }
    for cid in &excluded {
        let Some(change) = s.changes.get(cid) else {
            continue;
        };
        if matches!(
            rotation_check_inner(s, cid, change, before, level),
            RotationCheck::Valid { .. }
        ) {
            groups.push((format!("the policy of change {cid}"), &change.next));
        }
    }
    let slot_of_resolve = s.slot(id);
    for (label, policy) in groups {
        let approvals = resolve_approvals(s, id, slot_of_resolve, policy);
        let count = approvals.count;
        if (count as i64) < policy.threshold {
            if approvals.blocked_by_guardians(policy.threshold) {
                return ResolveCheck::Invalid {
                    reason: format!("{count} of {} eligible owners of {label} approved the resolve record because the policy forbids guardians.", policy.threshold),
                };
            }
            let ApprovalSummary { missing, need, .. } = approvals;
            let mut reason = format!(
                "{count} of {} owners of {label} approved the resolve record.",
                policy.threshold
            );
            if !missing.is_empty() {
                reason.push_str(&format!(
                    " The reader needs newer key logs of: {}.",
                    missing.join(", ")
                ));
            }
            return ResolveCheck::CannotVerify {
                reason,
                need: dedup_needs(need),
            };
        }
    }
    ResolveCheck::Valid {
        id: id.to_owned(),
        version: resolve.version,
        keep: resolve.keep.clone(),
        drop: excluded,
    }
}

/// A head can refer to an alternative that the walk did not take.
/// Ask only for evidence which can still bring that change to threshold.
pub(crate) fn pending_change(
    id: &str,
    before: &Step,
    logs: &BTreeMap<String, LogState>,
    changes: &BTreeMap<String, PolicyRotation>,
    resolves: &BTreeMap<String, PolicyResolve>,
) -> Vec<Need> {
    let Some(change) = changes.get(id) else {
        return Vec::new();
    };
    let session = Session::new(&change.project, &change.branch, logs, changes, resolves);
    let RotationCheck::CannotVerify { need, .. } =
        rotation_check_inner(&session, id, change, before, Level::Full)
    else {
        return Vec::new();
    };
    if !need.is_empty() && need.iter().all(|item| matches!(item, Need::Keylog { .. })) {
        let count = check_approvals(&session, id, change, before, Level::Full).count;
        let people: BTreeSet<_> = need
            .iter()
            .filter_map(|item| match item {
                Need::Keylog { person, .. } => Some(person),
                _ => None,
            })
            .collect();
        if count + people.len() < before.policy.content.threshold as usize {
            return Vec::new();
        }
    }
    need
}

pub fn check_rotation(
    bytes: &[u8],
    project: &str,
    branch: &str,
    before: &Step,
    logs: &BTreeMap<String, LogState>,
    changes: &BTreeMap<String, PolicyRotation>,
    resolves: &BTreeMap<String, PolicyResolve>,
) -> RotationCheck {
    let change = match decode_rotation(bytes) {
        Ok(c) => c,
        Err(reason) => return RotationCheck::Invalid { reason },
    };
    let id = statement_id(bytes);
    let mut changes_with = changes.clone();
    changes_with
        .entry(id.clone())
        .or_insert_with(|| change.clone());
    let s = Session::new(project, branch, logs, &changes_with, resolves);
    rotation_check_inner(&s, &id, &change, before, Level::Full)
}

pub fn check_resolve(
    bytes: &[u8],
    project: &str,
    branch: &str,
    before: &Step,
    logs: &BTreeMap<String, LogState>,
    changes: &BTreeMap<String, PolicyRotation>,
    resolves: &BTreeMap<String, PolicyResolve>,
) -> ResolveCheck {
    let resolve = match decode_resolve(bytes) {
        Ok(r) => r,
        Err(reason) => return ResolveCheck::Invalid { reason },
    };
    let id = statement_id(bytes);
    let mut resolves_with = resolves.clone();
    resolves_with
        .entry(id.clone())
        .or_insert_with(|| resolve.clone());
    let s = Session::new(project, branch, logs, changes, &resolves_with);
    resolve_check_inner(&s, &id, &resolve, before, Level::Full)
}

fn validate_follow(follow: &[String]) -> bool {
    follow.len() <= MAX_FOLLOW
        && follow.iter().all(|id| is_valid_stmt_id(id))
        && strictly_ascending(follow)
}

fn validate_logs(logs: &BTreeMap<String, LogState>) -> bool {
    for (person, state) in logs {
        if &state.person != person
            || state.entries.is_empty()
            || state.entries.len() > MAX_LOG_ENTRIES
            || state.head != state.entries.last().unwrap().id
        {
            return false;
        }
        for e in &state.entries {
            if let Some(anchors) = &e.entry.anchors {
                if anchors.is_empty() || anchors.len() > MAX_ANCHORS {
                    return false;
                }
            }
        }
    }
    true
}

pub struct FollowInput<'a> {
    pub first: &'a OwnerPolicy,
    pub records: &'a [&'a [u8]],
    pub logs: &'a BTreeMap<String, LogState>,
    pub project: &'a str,
    pub branch: &'a str,
    pub follow: &'a [String],
    pub trust_follow: Option<&'a [String]>,
    pub checkpoint: Option<&'a RotationCheckpoint>,
}

/// Pure-Rust implementation of `rotation.ts` `followPolicy`.
pub fn follow_policy(input: FollowInput<'_>) -> Walk {
    if input.first.content.version.is_some() {
        return Walk::Invalid {
            reason: "The walk starts at the first policy of the project.".into(),
        };
    }
    if let Some(problem) = policy_problem(&input.first.content) {
        return Walk::Invalid {
            reason: format!("The first policy is not valid. {problem}"),
        };
    }
    if policy_id(&input.first.content).ok().as_deref() != Some(input.first.id.as_str()) {
        return Walk::Invalid {
            reason: "The first policy does not have the ID of its content.".into(),
        };
    }
    if !validate_follow(input.follow) {
        return Walk::Invalid {
            reason: "The list follow is not valid.".into(),
        };
    }
    if let Some(tf) = input.trust_follow {
        if !validate_follow(tf) {
            return Walk::Invalid {
                reason: "The list follow of the trust file is not valid.".into(),
            };
        }
    }
    if input.checkpoint.is_some_and(|cp| !cp.plain()) {
        return Walk::Invalid {
            reason: crate::release_policy::BAD_CHECKPOINT.into(),
        };
    }
    if !validate_logs(input.logs) {
        return Walk::Invalid {
            reason: "The key logs of the reader are not a map of each person to their key log."
                .into(),
        };
    }
    if !is_valid_name(input.project) || !is_valid_name(input.branch) {
        return Walk::Invalid {
            reason: "The project or the branch of the reader is not a name in the form NFC.".into(),
        };
    }
    if input.records.len() > MAX_RECORDS {
        return Walk::CannotVerify {
            reason: format!(
                "The reader got more than {MAX_RECORDS} records of changes of owners. This is the limit. Remove the owners files that do not belong."
            ),
            need: Vec::new(),
            reset: None,
        };
    }

    let mut changes: BTreeMap<String, PolicyRotation> = BTreeMap::new();
    let mut resolves: BTreeMap<String, PolicyResolve> = BTreeMap::new();
    for &bytes in input.records {
        if bytes.len() > MAX_ROTATION_BYTES.max(MAX_RESOLVE_BYTES) {
            continue;
        }
        let Ok(val) = decode_canonical(bytes) else {
            continue;
        };
        let Ok(rec) = read_canonical_record(&val, Some("map@1")) else {
            continue;
        };
        match rec.fields.get("kind") {
            Some(CanonicalValue::Str(k)) if k == "policy-rotate" => {
                if let Ok(change) = parse_rotation_from_value(&val) {
                    if change.project == input.project
                        && change.branch == input.branch
                        && change.chain == input.first.id
                        && encode_rotation(&change).ok().as_deref() == Some(bytes)
                    {
                        changes.insert(statement_id(bytes), change);
                    }
                }
            }
            Some(CanonicalValue::Str(k)) if k == "policy-resolve" => {
                if let Ok(resolve) = parse_resolve_from_value(&val) {
                    if resolve.project == input.project
                        && resolve.branch == input.branch
                        && resolve.chain == input.first.id
                        && encode_resolve(&resolve).ok().as_deref() == Some(bytes)
                    {
                        resolves.insert(statement_id(bytes), resolve);
                    }
                }
            }
            _ => {}
        }
    }

    if changes.len() + resolves.len() > MAX_CHANGES {
        return Walk::CannotVerify {
            reason: format!(
                "The reader got more than {MAX_CHANGES} changes of owners for branch {}. This is the limit. Remove the owners files that do not belong.",
                input.branch
            ),
            need: Vec::new(),
            reset: None,
        };
    }

    let s = Session::new(input.project, input.branch, input.logs, &changes, &resolves);
    let chosen: BTreeSet<&str> = input.follow.iter().map(String::as_str).collect();
    let by_trust: BTreeSet<&str> = input
        .trust_follow
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    let follow_text = |version: i64, rivals: &[String], pick: &str| -> String {
        format!(
            "{} changes of owners have version {version}: {}. You follow {pick} because {}.",
            rivals.len(),
            rivals.join(", "),
            if by_trust.contains(pick) {
                "your trust file chooses it"
            } else {
                "you chose it"
            }
        )
    };

    let mut steps: Vec<Step> = vec![Step {
        version: 1,
        policy: input.first.clone(),
        rotation: None,
        cut: None,
        warnings: Vec::new(),
    }];
    let mut pending: Vec<Need> = Vec::new();
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut picks: Vec<(i64, String, Vec<String>)> = Vec::new();
    let mut dropped: BTreeSet<String> = BTreeSet::new();

    struct ValidResolve {
        id: String,
        keep: Option<String>,
        drop: Vec<String>,
    }

    let disagree = |list: &[&ValidResolve]| -> bool {
        let keeps: BTreeSet<&str> = list.iter().filter_map(|r| r.keep.as_deref()).collect();
        let drops: BTreeSet<&str> = list
            .iter()
            .flat_map(|r| r.drop.iter().map(String::as_str))
            .collect();
        keeps.len() >= 2 || keeps.iter().any(|k| drops.contains(k))
    };

    loop {
        let cur = steps.last().unwrap().clone();
        let v = cur.version + 1;

        let mut valid_resolves: Vec<ValidResolve> = Vec::new();
        for (rid, resolve) in &resolves {
            if resolve.version != v || resolve.previous_policy != cur.policy.id {
                continue;
            }
            match resolve_check_inner(&s, rid, resolve, &cur, Level::Full) {
                ResolveCheck::Valid { id, keep, drop, .. } => {
                    valid_resolves.push(ValidResolve { id, keep, drop });
                }
                ResolveCheck::CannotVerify { need, .. } => pending.extend(need),
                ResolveCheck::Invalid { .. } => {}
            }
        }

        let mut contested: Vec<String> = Vec::new();
        let all_dropped_here: BTreeSet<&str> = valid_resolves
            .iter()
            .flat_map(|r| r.drop.iter().map(String::as_str))
            .collect();
        for did in all_dropped_here {
            let Some(change) = changes.get(did) else {
                continue;
            };
            let RotationCheck::Valid { step: step_did, .. } =
                rotation_check_inner(&s, did, change, &cur, Level::Full)
            else {
                continue;
            };
            for (nid, next) in &changes {
                if next.previous_rotation.as_deref() != Some(did) {
                    continue;
                }
                if matches!(
                    rotation_check_inner(&s, nid, next, &step_did, Level::Full),
                    RotationCheck::Valid { .. }
                ) {
                    contested.push(did.to_owned());
                    break;
                }
            }
        }

        let all_refs: Vec<&ValidResolve> = valid_resolves.iter().collect();
        let mut use_refs: Vec<&ValidResolve> = all_refs.clone();
        let mut warning: Option<String> = None;

        if disagree(&all_refs) || !contested.is_empty() {
            let mut rival_set: BTreeSet<String> =
                valid_resolves.iter().map(|r| r.id.clone()).collect();
            for c in &contested {
                rival_set.insert(c.clone());
            }
            let rivals: Vec<String> = rival_set.into_iter().collect();
            let picked: Vec<&String> = rivals
                .iter()
                .filter(|rid| chosen.contains(rid.as_str()))
                .collect();
            let conflict_walk = |rivals: Vec<String>| {
                Walk::Conflict {
                version: v,
                reason: format!(
                    "Resolve records decide version {v} in different ways, or drop a change after which another change comes: {}. No record can end this conflict. Choose one: xpscapes owners follow <id>.",
                    rivals.join(", ")
                ),
                ids: rivals,
            }
            };
            if picked.len() != 1 {
                return conflict_walk(rivals);
            }
            let pick = picked[0].clone();
            use_refs = if contested.contains(&pick) {
                valid_resolves
                    .iter()
                    .filter(|r| !r.drop.contains(&pick))
                    .collect()
            } else {
                valid_resolves.iter().filter(|r| r.id == pick).collect()
            };
            if disagree(&use_refs) {
                return conflict_walk(rivals);
            }
            warning = Some(follow_text(v, &rivals, &pick));
            picks.push((v, pick, rivals));
        }

        let drop_set: BTreeSet<String> = use_refs
            .iter()
            .flat_map(|r| r.drop.iter().cloned())
            .collect();
        for did in &drop_set {
            dropped.insert(did.clone());
        }

        let mut found: Vec<(String, Step)> = Vec::new();
        let mut waiting: Vec<Need> = Vec::new();
        let mut waiting_candidates: Vec<Candidate> = Vec::new();

        for (cid, change) in &changes {
            if change.version != v || drop_set.contains(cid) {
                continue;
            }
            match rotation_check_inner(&s, cid, change, &cur, Level::Full) {
                RotationCheck::Valid { step, .. } => {
                    let before_cut = cut_of(&cur);
                    let cut = step.cut.as_ref().unwrap();
                    if cut.from < before_cut.from
                        || (cut.from == before_cut.from
                            && cut.effective_after != before_cut.effective_after)
                    {
                        continue;
                    }
                    found.push((cid.clone(), *step));
                }
                RotationCheck::CannotVerify { need, .. } => {
                    waiting.extend(need);
                    waiting_candidates.push(Candidate {
                        id: cid.clone(),
                        version: v,
                        from: change.from,
                    });
                }
                RotationCheck::Invalid { .. } => {}
            }
        }

        if found.is_empty() {
            pending.extend(waiting);
            candidates.extend(waiting_candidates);
            break;
        }

        if found.len() >= 2 {
            let rivals: Vec<String> = found.iter().map(|(id, _)| id.clone()).collect();
            let picked: Vec<&String> = rivals
                .iter()
                .filter(|cid| chosen.contains(cid.as_str()))
                .collect();
            if picked.len() != 1 {
                return Walk::Conflict {
                    version: v,
                    reason: format!(
                        "{} changes of owners have version {v} for branch {}: {}. Choose the one you accept: xpscapes owners follow <id>. If the owners of both changes agree, one resolve record can also decide. Do not trust a release under either change until then.",
                        rivals.len(),
                        input.branch,
                        rivals.join(", ")
                    ),
                    ids: rivals,
                };
            }
            let pick = picked[0].clone();
            let mut step = found.into_iter().find(|(id, _)| id == &pick).unwrap().1;
            if let Some(w) = warning {
                step.warnings.push(w);
            }
            step.warnings.push(follow_text(v, &rivals, &pick));
            steps.push(step);
            picks.push((v, pick, rivals));
        } else {
            let mut step = found.into_iter().next().unwrap().1;
            if let Some(w) = warning {
                step.warnings.push(w);
            }
            steps.push(step);
        }

        if steps.len() > MAX_CHANGES {
            break;
        }
    }

    // Step 5: checkpoint's rotation is no longer on the walk.
    if let Some(cp) = input.checkpoint {
        if let Some(cp_rot) = &cp.rotation {
            let on_walk: BTreeSet<&str> = steps
                .iter()
                .filter_map(|st| st.rotation.as_deref())
                .collect();
            if !on_walk.contains(cp_rot.as_str()) {
                let mut chain: Vec<String> = Vec::new();
                let mut at: Option<String> = Some(cp_rot.clone());
                while let Some(cur_id) = at {
                    if on_walk.contains(cur_id.as_str()) {
                        break;
                    }
                    let Some(change) = changes.get(&cur_id) else {
                        return Walk::CannotVerify {
                            reason: "The change of owners of the last accepted release is not on the chain that you hold. Give the changes of owners from the first policy.".into(),
                            need: vec![Need::Record { id: cur_id }],
                            reset: None,
                        };
                    };
                    if chain.len() >= MAX_CHANGES {
                        return Walk::CannotVerify {
                            reason: "The change of owners of the last accepted release is not on the chain that you hold. Give the changes of owners from the first policy.".into(),
                            need: vec![Need::Record { id: cur_id }],
                            reset: None,
                        };
                    }
                    chain.push(cur_id);
                    at = change.previous_rotation.clone();
                }
                let cid = chain.last().unwrap();
                let change = changes.get(cid).unwrap();
                let mine = Cut {
                    effective_after: change.effective_after.clone(),
                    from: change.from,
                };
                let theirs = steps
                    .iter()
                    .find(|st| st.version == change.version)
                    .map(cut_of);
                let low = match theirs {
                    Some(t) if t.from < mine.from => t,
                    _ => mine,
                };
                let reset_cp = low.effective_after.as_ref().map(|eff| RotationCheckpoint {
                    id: eff.clone(),
                    sequence: low.from - 1,
                    rotation: change.previous_rotation.clone(),
                    segment: None,
                });
                let last = low.effective_after.as_deref().unwrap_or("none");
                let tail = format!(
                    " Releases after release {last} are not valid. Run xpscapes verify --reset to go back to release {last}."
                );
                if chain.iter().any(|c| dropped.contains(c)) {
                    return Walk::CannotVerify {
                        reason: format!(
                            "A resolve record drops the change of owners {cid} that you accepted.{tail}"
                        ),
                        need: Vec::new(),
                        reset: Some(reset_cp),
                    };
                }
                if let Some((_, pick, _)) = picks
                    .iter()
                    .find(|(ver, p, rivs)| *ver == change.version && rivs.contains(cid) && p != cid)
                {
                    return Walk::CannotVerify {
                        reason: format!(
                            "You accepted a release under the change of owners {cid}, but you chose to follow {pick}.{tail}"
                        ),
                        need: Vec::new(),
                        reset: Some(reset_cp),
                    };
                }
                return Walk::CannotVerify {
                    reason: format!(
                        "The change of owners {cid} that you accepted no longer counts here.{tail}"
                    ),
                    need: Vec::new(),
                    reset: Some(reset_cp),
                };
            }
        }
    }

    candidates.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));
    let _ = step_key(&steps[0]);
    Walk::Valid {
        steps,
        pending: dedup_needs(pending),
        candidates,
    }
}

/// Stale checkpoint report matching `rotation.ts` `StaleCheckpoint` (row 7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaleCheckpoint {
    pub reason: String,
    pub reset: Option<RotationCheckpoint>,
}

/// The one rule of 2.5 row 7: the checkpoint sits on a step of the walk, and its sequence
/// is at or past the `from` of the next step.
pub fn stale_checkpoint(
    steps: &[Step],
    checkpoint: Option<&RotationCheckpoint>,
) -> Option<StaleCheckpoint> {
    let cp = checkpoint?;
    let c = steps.iter().position(|st| st.rotation == cp.rotation)?;
    let cut = steps.get(c + 1)?.cut.as_ref()?;
    if cp.sequence < cut.from {
        return None;
    }
    let last = cut.effective_after.as_deref().unwrap_or("none");
    Some(StaleCheckpoint {
        reason: format!(
            "This reader accepted release {} under the policy before, but the owners changed the policy at release {}. That release is not valid. Run xpscapes verify --reset to go back to release {}.",
            cp.sequence, cut.from, last
        ),
        reset: cut.effective_after.as_ref().map(|eff| RotationCheckpoint {
            id: eff.clone(),
            sequence: cut.from - 1,
            rotation: steps[c].rotation.clone(),
            segment: None,
        }),
    })
}

#[cfg(test)]
mod delegation_tests {
    use super::*;
    use crate::sha256::keylog_id;

    fn owners(person: &[u8]) -> OwnerPolicy {
        let content = PolicyContent {
            owners: vec![keylog_id(person)],
            threshold: 1,
            head_signers: None,
            version: None,
            chain: None,
            required_suites: None,
            require_attested: None,
            require_source_tree: None,
            forbid_guardians: None,
        };
        OwnerPolicy {
            id: policy_id(&content).unwrap(),
            content,
        }
    }

    fn change(first: &OwnerPolicy) -> PolicyRotation {
        let next = PolicyContent {
            version: Some(2),
            chain: Some(first.id.clone()),
            ..owners(b"second").content
        };
        PolicyRotation {
            v: 1,
            kind: "policy-rotate".into(),
            project: "demo".into(),
            branch: "main".into(),
            chain: first.id.clone(),
            version: 2,
            previous_policy: first.id.clone(),
            previous_rotation: None,
            effective_after: None,
            from: 0,
            joins: vec![],
            next,
            carry_delegations: vec![],
        }
    }

    fn resolve(change: &PolicyRotation) -> PolicyResolve {
        PolicyResolve {
            v: 1,
            kind: "policy-resolve".into(),
            project: change.project.clone(),
            branch: change.branch.clone(),
            chain: change.chain.clone(),
            version: 2,
            previous_policy: change.previous_policy.clone(),
            keep: None,
            drop: vec![statement_id(&encode_rotation(change).unwrap())],
        }
    }

    fn carry(project: &str, branch: &str) -> CarryDelegation {
        CarryDelegation {
            project: project.into(),
            branch: branch.into(),
            tip: statement_id(b"grant"),
        }
    }

    #[test]
    fn guardian_history_only_blocks_a_threshold_that_cannot_be_reached() {
        let mut approvals = ApprovalSummary {
            count: 1,
            missing: vec![keylog_id(b"unseen")],
            guardian_disqualified: true,
            ..ApprovalSummary::default()
        };
        assert!(!approvals.blocked_by_guardians(2));
        assert!(approvals.blocked_by_guardians(3));
        approvals.guardian_disqualified = false;
        assert!(!approvals.blocked_by_guardians(3));
    }

    #[test]
    fn carries_are_required_and_covered_by_joins() {
        let mut ch = change(&owners(b"first"));
        let empty = join_bytes(&ch).unwrap();
        let encoded = decode_canonical(&empty).unwrap();
        let fields = read_canonical_record(&encoded, Some("map@1"))
            .unwrap()
            .fields;
        assert_eq!(fields.len(), 13);
        let old = c_record(
            "map@1",
            fields
                .into_iter()
                .filter(|(k, _)| *k != "carryDelegations")
                .map(|(k, v)| (k, v.clone())),
        )
        .unwrap();
        assert_eq!(
            decode_rotation(&encode_canonical(&old).unwrap()).unwrap_err(),
            ROTATION_FORM
        );

        ch.carry_delegations = (0..MAX_CARRIES)
            .map(|i| carry("software:xp-cli", &format!("release/{i:02}")))
            .collect();
        let filled = join_bytes(&ch).unwrap();
        assert_ne!(empty, filled);
        assert_eq!(decode_rotation(&filled).unwrap(), ch);
        ch.carry_delegations[0].tip = statement_id(b"later");
        assert_ne!(join_bytes(&ch).unwrap(), filled);
        ch.carry_delegations
            .push(carry("software:xp-cli", "release/99"));
        assert_eq!(
            decode_rotation(&encode_rotation(&ch).unwrap()).unwrap_err(),
            ROTATION_FORM
        );
    }

    #[test]
    fn carries_use_one_tip_per_place_in_byte_order() {
        let mut ch = change(&owners(b"first"));
        let a = carry("registry:docs", "z");
        let b = carry("software:xp-cli", "a");
        let c = carry("software:xp-cli", "é");
        ch.carry_delegations = vec![a.clone(), b.clone(), c.clone()];
        assert_eq!(decode_rotation(&encode_rotation(&ch).unwrap()).unwrap(), ch);
        let other_tip = CarryDelegation {
            tip: statement_id(b"other"),
            ..b.clone()
        };
        for invalid in [
            vec![b.clone(), a],
            vec![c, b.clone()],
            vec![b.clone(), other_tip],
            vec![carry("demo", "main")],
            vec![carry("registry:.hidden", "main")],
            vec![carry("software:Upper", "main")],
            vec![carry(&format!("software:{}", "x".repeat(65)), "main")],
            vec![carry("software:xp-cli", "")],
            vec![carry("software:xp-cli", "e\u{301}")],
            vec![carry("software:xp-cli", "a\n")],
            vec![carry("software:xp-cli", &"x".repeat(513))],
            vec![CarryDelegation {
                tip: ch.chain.clone(),
                ..b
            }],
        ] {
            ch.carry_delegations = invalid;
            assert_eq!(
                decode_rotation(&encode_rotation(&ch).unwrap()).unwrap_err(),
                ROTATION_FORM
            );
        }
    }

    #[test]
    fn needs_preserve_the_root_place_and_position() {
        let a = RootRef {
            project: "root one".into(),
            branch: "two".into(),
            chain: "first".into(),
        };
        let b = RootRef {
            project: "root".into(),
            branch: "one two".into(),
            chain: "first".into(),
        };
        let grant = |root: &RootRef, after: Option<&str>| Need::Grant {
            root: root.clone(),
            project: "software:cli".into(),
            branch: "main".into(),
            after: after.map(str::to_owned),
        };
        assert_eq!(
            need_key(&grant(&a, None)),
            "grant\troot one\ttwo\tfirst\tsoftware:cli\tmain\t"
        );
        assert_eq!(
            need_key(&Need::Head { root: b.clone() }),
            "head\troot\tone two\tfirst"
        );
        assert_eq!(
            need_key(&Need::Keylog {
                person: "owner".into(),
                after: None
            }),
            "keylog\towner\t"
        );
        assert_eq!(need_key(&Need::Change { version: 10 }), "change\t10");
        assert_eq!(
            need_key(&Need::Record {
                id: "record-id".into()
            }),
            "record\trecord-id"
        );
        let needs = vec![
            Need::Head { root: a.clone() },
            Need::Head { root: b.clone() },
            grant(&a, None),
            grant(&b, None),
            grant(&a, Some("second")),
            grant(&a, None),
            Need::Change { version: 2 },
        ];
        let once = dedup_needs(needs.clone());
        assert_eq!(once.len(), 6);
        assert_eq!(once, dedup_needs(needs.into_iter().rev().collect()));
    }

    #[test]
    fn approval_slots_and_change_limits_belong_to_one_chain() {
        let first = owners(b"first");
        let local = change(&first);
        let old = change(&owners(b"other"));
        assert_ne!(slot_of_rotation(&local), slot_of_rotation(&old));
        let mut alternate = resolve(&local);
        alternate.chain = old.chain.clone();
        assert_ne!(
            slot_of_resolve(&resolve(&local)),
            slot_of_resolve(&alternate)
        );

        let walk = |bytes: &[Vec<u8>]| {
            let records: Vec<&[u8]> = bytes.iter().map(Vec::as_slice).collect();
            follow_policy(FollowInput {
                first: &first,
                records: &records,
                logs: &BTreeMap::new(),
                project: &local.project,
                branch: &local.branch,
                follow: &[],
                trust_follow: None,
                checkpoint: None,
            })
        };
        let baseline = walk(&[]);
        assert!(matches!(baseline, Walk::Valid { .. }));
        let mut rotations = Vec::new();
        let mut resolves = Vec::new();
        for i in 0..=MAX_CHANGES {
            let mut record = old.clone();
            record
                .carry_delegations
                .push(carry("registry:docs", &i.to_string()));
            let r = encode_rotation(&record).unwrap();
            let s = encode_resolve(&resolve(&record)).unwrap();
            assert!(decode_rotation(&r).is_ok() && decode_resolve(&s).is_ok());
            rotations.push(r);
            resolves.push(s);
        }
        assert_eq!(walk(&rotations), baseline);
        assert_eq!(walk(&resolves), baseline);
        // The total input limit still applies across chains.
        assert!(matches!(
            walk(&vec![rotations[0].clone(); MAX_RECORDS + 1]),
            Walk::CannotVerify { .. }
        ));
    }
}
