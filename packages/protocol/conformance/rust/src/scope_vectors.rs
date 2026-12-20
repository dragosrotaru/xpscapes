//! Compare public, signed examples with the independent reader. Verify the
//! histories once, then use only the labels each example actually supplies.
use super::{
    checkpoint, count, field, list, log_entries, need_of, nullable, optional_text, signed_policy,
};
use std::collections::{BTreeMap, BTreeSet};
use xpscapes_verifier::{
    codec::JsonValue as Json,
    release_policy::{
        verify_log, Checkpoint, ExpectedRelease, LogState, ReleaseCommit, ReleaseSignature,
    },
    rotation::Need,
    scope::counted_signers,
    scope::{
        format_scope_time, load_bootstrap, parse_scope_time, Accepted, CheckOptions, Expiry,
        Failure, HeadFile, Role, ScopeInput, ScopeReader, ScopeWalk,
    },
    sha256::{from_hex, statement_id},
};

type ResultOf<T> = Result<T, String>;

fn get<'a>(v: &'a Json, key: &str) -> ResultOf<&'a Json> {
    v.get(key).ok_or_else(|| format!("missing {key}"))
}

fn same(matches: bool, part: &str) -> ResultOf<()> {
    if matches {
        Ok(())
    } else {
        Err(format!("different {part}"))
    }
}

fn fields(v: &Json, expected: &[&str]) -> ResultOf<()> {
    let object = v.as_object().ok_or("expected an object")?;
    same(
        object.len() == expected.len() && expected.iter().all(|name| v.get(name).is_some()),
        "response fields",
    )
}

fn distinct_keys(v: &Json) -> ResultOf<()> {
    match v {
        Json::Object(pairs) => {
            let mut seen = BTreeSet::new();
            for (k, item) in pairs {
                if !seen.insert(k) {
                    return Err("duplicate JSON field".into());
                }
                distinct_keys(item)?;
            }
        }
        Json::Array(items) => {
            for item in items {
                distinct_keys(item)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn evidence(v: &Json) -> ResultOf<Need> {
    let need = need_of(v)?;
    match &need {
        Need::Record { .. } => fields(v, &["kind", "id"])?,
        Need::Change { .. } => fields(v, &["kind", "version"])?,
        Need::Keylog { after, .. } => {
            if after.is_some() {
                fields(v, &["kind", "person", "after"])?;
            } else {
                fields(v, &["kind", "person"])?;
            }
        }
        Need::Head { .. } | Need::Grant { .. } => {
            fields(get(v, "root")?, &["project", "branch", "chain"])?;
            if matches!(need, Need::Grant { .. }) {
                fields(v, &["kind", "root", "project", "branch", "after"])?;
            } else {
                fields(v, &["kind", "root"])?;
            }
        }
    }
    Ok(need)
}

fn hex_list(v: &Json, key: &str) -> ResultOf<Vec<Vec<u8>>> {
    list(v, key)?
        .iter()
        .map(|s| from_hex(s.as_str().ok_or("expected hex list")?))
        .collect()
}

fn check_kept(
    row: &Json,
    reader: &ScopeReader<'_>,
    input: &ScopeInput<'_>,
    now: i64,
) -> ResultOf<()> {
    use xpscapes_verifier::scope::{HeadRetention, Holder};
    let holder = match row.get("holder") {
        None => Holder::Reader,
        Some(value) if value.as_str() == Some("node") => Holder::Node,
        _ => return Err("unknown scope holder".into()),
    };
    let expected = list(row, "keptHeads")?;
    let (group, kept) = match reader.head_retention(now, holder) {
        HeadRetention::Counted(group, kept) => (group, kept),
        HeadRetention::Unchanged => {
            return same(
                expected == list(row, "heads")?,
                "unchanged heads under a disputed root",
            )
        }
        HeadRetention::Empty => {
            return same(expected.is_empty(), "retained heads without root signers")
        }
    };
    same(expected.len() == kept.len(), "retained head count")?;
    for (wanted, copy) in expected.iter().zip(kept) {
        fields(wanted, &["bytes", "signatures"])?;
        let bytes = from_hex(field(wanted, "bytes")?)?;
        same(
            input.heads.iter().any(|h| h.bytes == bytes) && statement_id(&bytes) == copy.head.id,
            "retained head bytes or order",
        )?;
        let proof = signatures(wanted)?;
        same(proof == copy.signatures, "retained signatures or order")?;
        let reopened = counted_signers(&bytes, &proof, input.logs, &group)?;
        same(
            reopened.counted == copy.counted && reopened.signatures == proof,
            "reopened head",
        )?;
    }
    Ok(())
}

fn texts(v: &Json, k: &str) -> ResultOf<Vec<String>> {
    list(v, k)?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .ok_or_else(|| format!("expected text in {k}"))
        })
        .collect()
}

fn signatures(v: &Json) -> ResultOf<Vec<ReleaseSignature>> {
    list(v, "signatures")?
        .iter()
        .map(|sig| {
            fields(sig, &["person", "key", "signature"])?;
            Ok(ReleaseSignature {
                person: field(sig, "person")?.into(),
                key: field(sig, "key")?.into(),
                signature: field(sig, "signature")?.into(),
            })
        })
        .collect()
}

fn deadline(ms: Option<i64>) -> ResultOf<Option<String>> {
    ms.map(format_scope_time).transpose().map_err(str::to_owned)
}

fn check_expiry(want: &Json, actual: &Expiry) -> ResultOf<()> {
    fields(
        want,
        &[
            "role",
            "project",
            "branch",
            "root",
            "expiredAt",
            "checkpoint",
        ],
    )?;
    let role = match actual.role {
        Role::Software => "software",
        Role::Registry => "registry",
    };
    let root = get(want, "root")?;
    fields(root, &["project", "branch", "chain"])?;
    same(
        field(want, "role")? == role
            && field(want, "project")? == actual.project
            && field(want, "branch")? == actual.branch
            && field(root, "project")? == actual.root.project
            && field(root, "branch")? == actual.root.branch
            && field(root, "chain")? == actual.root.chain
            && nullable(want, "expiredAt")? == deadline(actual.expired_at)?
            && checkpoint(want)? == actual.checkpoint,
        "expiry",
    )
}

fn check_failure(want: &Json, actual: &Failure) -> ResultOf<()> {
    let mut keys = vec!["status", "code", "reason"];
    if let Failure::Invalid {
        reset: Some(point), ..
    }
    | Failure::CannotVerify {
        reset: Some(point), ..
    } = actual
    {
        keys.push("reset");
        let expected = match get(want, "reset")? {
            Json::Null => None,
            other => Some(Checkpoint::from_json(other)?),
        };
        same(point.as_deref() == expected.as_ref(), "reset checkpoint")?;
    }
    let (status, code, reason) = match actual {
        Failure::Invalid { code, reason, .. } => ("invalid", code, reason),
        Failure::CannotVerify {
            code,
            reason,
            need,
            expiry,
            ..
        } => {
            keys.push("need");
            let expected = list(want, "need")?
                .iter()
                .map(evidence)
                .collect::<ResultOf<Vec<_>>>()?;
            same(*need == expected, "missing evidence")?;
            if let Some(end) = expiry {
                keys.push("expiry");
                check_expiry(get(want, "expiry")?, end)?;
            }
            ("cannot-verify", code, reason)
        }
        Failure::Conflict { code, reason, ids } => {
            keys.push("ids");
            same(texts(want, "ids")? == *ids, "conflicting IDs")?;
            ("conflict", code, reason)
        }
    };
    fields(want, &keys)?;
    same(field(want, "status")? == status, "status")?;
    same(field(want, "code")? == *code, "refusal code")?;
    same(field(want, "reason")? == reason, "refusal text")
}

fn check_accepted(want: &Json, actual: &Accepted) -> ResultOf<()> {
    fields(
        want,
        &[
            "status",
            "freshness",
            "checkpoint",
            "usableUntil",
            "policy",
            "warnings",
        ],
    )?;
    same(field(want, "status")? == "verified", "status")?;
    same(
        field(want, "freshness")? == actual.freshness.as_str(),
        "freshness",
    )?;
    same(
        checkpoint(want)?.as_ref() == Some(&actual.checkpoint),
        "accepted checkpoint",
    )?;
    same(
        nullable(want, "usableUntil")? == deadline(actual.usable_until)?,
        "release deadline",
    )?;
    let policy = get(want, "policy")?;
    same(
        policy.get("record").is_none() && signed_policy(policy)? == actual.policy,
        "verified policy",
    )?;
    same(texts(want, "warnings")? == actual.warnings, "warnings")
}

fn check_walk(want: &Json, actual: &ScopeWalk) -> ResultOf<()> {
    fields(
        want,
        &["status", "chain", "kept", "ended", "dropped", "pending"],
    )?;
    same(field(want, "status")? == "valid", "walk status")?;
    same(texts(want, "chain")? == actual.chain, "grant chain")?;
    same(
        texts(want, "kept")?.iter().eq(actual.kept.iter()),
        "kept grants",
    )?;
    same(nullable(want, "ended")? == actual.ended, "ending change")?;
    let dropped = get(want, "dropped")?
        .as_object()
        .ok_or("expected dropped records")?;
    same(
        dropped.len() == actual.dropped.len()
            && dropped.iter().all(|(id, value)| {
                actual
                    .dropped
                    .get(id)
                    .is_some_and(|found| value.as_str() == Some(found))
            }),
        "dropped records",
    )?;
    let pending = list(want, "pending")?
        .iter()
        .map(evidence)
        .collect::<ResultOf<Vec<_>>>()?;
    same(pending == actual.pending, "pending evidence")
}

fn check_one(row: &Json, people: &BTreeMap<String, LogState>) -> ResultOf<()> {
    let pin = match get(row, "pin")? {
        Json::Null => None,
        Json::String(raw) => Some(load_bootstrap(&from_hex(raw)?)?),
        _ => return Err("invalid pin".into()),
    };
    let mut logs = BTreeMap::new();
    for name in texts(row, "logs")? {
        let state = people.get(&name).ok_or("unknown key history")?;
        if logs.insert(state.person.clone(), state.clone()).is_some() {
            return Err("multiple histories for one person in a single case".into());
        }
    }
    let records = hex_list(row, "records")?;
    let heads = list(row, "heads")?
        .iter()
        .map(|h| {
            fields(h, &["bytes", "signatures"])?;
            // A malformed list makes the whole file unusable. Keep the file
            // in the input count so it still contributes to the size limit.
            let items = xpscapes_verifier::scope::head_signatures(get(h, "signatures")?)
                .unwrap_or_default();
            Ok((from_hex(field(h, "bytes")?)?, items))
        })
        .collect::<ResultOf<Vec<_>>>()?;
    let files: Vec<_> = heads
        .iter()
        .map(|(bytes, signatures)| HeadFile { bytes, signatures })
        .collect();
    let slices: Vec<_> = records.iter().map(Vec::as_slice).collect();
    let follow = texts(row, "follow")?;
    let input = ScopeInput {
        pin: pin.as_ref(),
        logs: &logs,
        records: &slices,
        heads: &files,
        follow: &follow,
        project: field(row, "project")?,
        branch: field(row, "branch")?,
    };
    let now_ms = parse_scope_time(field(row, "now")?)?;
    let walk = get(row, "walk")?;
    let reader = ScopeReader::new(input);
    match reader.walk() {
        Ok(actual) => check_walk(walk, actual)?,
        Err(failure) => check_failure(walk, failure)?,
    }
    check_kept(row, &reader, &input, now_ms)?;
    let release = get(row, "release")?;
    let record = from_hex(field(release, "record")?)?;
    let proof = signatures(release)?;
    let held = hex_list(row, "held")?;
    let held_slices: Vec<_> = held.iter().map(Vec::as_slice).collect();
    let later = hex_list(row, "later")?;
    let later_slices: Vec<_> = later.iter().map(Vec::as_slice).collect();
    fields(release, &["record", "signatures"])?;
    if let Some(expected) = row.get("expected") {
        let allowed = ["project", "branch", "manifest", "sourceTree", "commit"];
        same(
            expected
                .as_object()
                .is_some_and(|items| items.iter().all(|(k, _)| allowed.contains(&k.as_str()))),
            "expected release fields",
        )?;
    }
    let commit = row
        .get("expected")
        .and_then(|e| e.get("commit"))
        .map(|c| -> ResultOf<_> {
            fields(c, &["algorithm", "id"])?;
            Ok(ReleaseCommit {
                algorithm: field(c, "algorithm")?.into(),
                id: field(c, "id")?.into(),
            })
        })
        .transpose()?;
    let expected = row
        .get("expected")
        .map(|e| -> ResultOf<_> {
            Ok(ExpectedRelease {
                project: optional_text(e, "project")?,
                branch: optional_text(e, "branch")?,
                manifest: optional_text(e, "manifest")?,
                commit: commit.as_ref(),
                source_tree: optional_text(e, "sourceTree")?,
            })
        })
        .transpose()?;
    let check = get(row, "check")?;
    let options = CheckOptions {
        now_ms,
        checkpoint: row
            .get("checkpoint")
            .map(xpscapes_verifier::scope::SavedCheckpoint::Json),
        held: &held_slices,
        later: &later_slices,
        expected: expected.as_ref(),
    };
    match reader.verify(&record, &proof, options) {
        Ok(actual) => check_accepted(check, &actual),
        Err(failure) => check_failure(check, &failure),
    }
}

/// Match both the decision and the reason. A rejected form never
/// contributes a derived ID, slot or first policy.
pub(super) fn check_forms(doc: &Json) -> ResultOf<usize> {
    use xpscapes_verifier::scope::{decode_grant, decode_head, decode_revoke, head_signatures};
    distinct_keys(doc)?;
    let mut total = 0;
    for kind in ["grants", "revokes", "heads", "bootstraps"] {
        let rows = list(doc, kind)?;
        let mut seen = BTreeSet::new();
        if rows.is_empty() {
            return Err(format!("missing {kind} examples"));
        }
        for row in rows {
            let name = field(row, "name")?;
            if !seen.insert(name) {
                return Err(format!("duplicate {kind} name"));
            }
            let bytes = from_hex(field(row, "bytes")?)?;
            let mut keys = vec!["name", "bytes", "refusal"];
            let result = match kind {
                "grants" | "revokes" => {
                    let form = if kind == "grants" {
                        decode_grant(&bytes)
                    } else {
                        decode_revoke(&bytes)
                    };
                    form.map(|r| vec![("slot", r.slot()), ("id", r.id)])
                }
                "heads" => {
                    keys.push("signatures");
                    head_signatures(row.get("signatures").ok_or("missing signature list")?)
                        .and_then(|items| decode_head(&bytes, &items))
                        .map(|h| vec![("id", h.id)])
                }
                "bootstraps" => load_bootstrap(&bytes).map(|pin| vec![("chain", pin.first.id)]),
                _ => unreachable!(),
            };
            match (result, nullable(row, "refusal")?) {
                (Ok(derived), None) => {
                    for (key, actual) in derived {
                        keys.push(key);
                        if field(row, key)? != actual {
                            return Err(format!("{kind} {name}: different {key}"));
                        }
                    }
                }
                (Err(actual), Some(want)) if actual == want => {}
                _ => return Err(format!("{kind} {name}: different form decision or refusal")),
            }
            fields(row, &keys)?;
            total += 1;
        }
    }
    Ok(total)
}

pub fn check_scope_walks(doc: &Json) -> ResultOf<usize> {
    distinct_keys(doc)?;
    same(count(doc, "version")? == 1, "scope walk example version")?;
    let mut people = BTreeMap::new();
    for (label, row) in get(doc, "people")?
        .as_object()
        .ok_or("invalid list of people")?
    {
        let state = verify_log(&log_entries(row, "entries")?)?;
        same(
            state.person == field(row, "person")?,
            "owner in key history",
        )?;
        if people.insert(label.clone(), state).is_some() {
            return Err("duplicate label".into());
        }
    }
    let cases = list(doc, "cases")?;
    if cases.is_empty() {
        return Err("missing scope walk examples".into());
    }
    let mut seen = BTreeSet::new();
    for row in cases {
        let name = field(row, "name")?;
        if !seen.insert(name) {
            return Err("duplicate scope example".into());
        }
        check_one(row, &people).map_err(|why| format!("{name}: {why}"))?;
    }
    Ok(cases.len())
}
