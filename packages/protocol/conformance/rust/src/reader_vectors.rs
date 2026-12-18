//! Conformance checks for the version, signing policy, change and checkpoint of a release.
//! The fixtures describe the reader's chosen path. No approval is supplied here. Signed
//! releases are exercised separately with the public kept-chain examples.
use std::collections::{BTreeMap, BTreeSet};
use xpscapes_verifier::codec::JsonValue;
use xpscapes_verifier::release_policy::{
    check_release_history, decode_release, verify_log, OwnerPolicy, PolicyContent,
    SignedKeylogEntry,
};
use xpscapes_verifier::rotation::{Cut, Need, RotationCheckpoint, Step};
use xpscapes_verifier::sha256::{from_hex, statement_id};

fn field<'a>(value: &'a JsonValue, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(JsonValue::as_str)
        .ok_or_else(|| format!("expected text for {key}"))
}

pub fn log_entries(value: &JsonValue, key: &str) -> Result<Vec<SignedKeylogEntry>, String> {
    let entries = value
        .get(key)
        .and_then(JsonValue::as_array)
        .ok_or("expected a signed history")?;
    entries
        .iter()
        .map(|entry| {
            let bytes = from_hex(field(entry, "bytes")?)?;
            let signatures = entry
                .get("signatures")
                .and_then(JsonValue::as_array)
                .ok_or("expected signature list")?
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .ok_or("expected signature text")
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(SignedKeylogEntry { bytes, signatures })
        })
        .collect()
}

/// A refusal is a match only if it explains the same error as the reference reader.
pub fn check_refused_logs(doc: &JsonValue) -> Result<usize, String> {
    let cases = doc
        .get("refusedLogs")
        .and_then(JsonValue::as_array)
        .filter(|v| !v.is_empty())
        .ok_or("missing key history refusal cases")?;
    for case in cases {
        let name = field(case, "name")?;
        let expected = field(case, "reason")?;
        match verify_log(&log_entries(case, "log")?) {
            Err(reason) if reason == expected => {}
            Err(reason) => {
                return Err(format!(
                    "key history '{name}': refused for a different reason: {reason}"
                ))
            }
            Ok(_) => return Err(format!("key history '{name}': accepted an invalid history")),
        }
    }
    Ok(cases.len())
}

fn count(value: &JsonValue, key: &str) -> Result<i64, String> {
    value
        .get(key)
        .and_then(JsonValue::as_f64)
        .filter(|n| (0.0..=9_007_199_254_740_991.0).contains(n) && n.fract() == 0.0)
        .map(|n| n as i64)
        .ok_or_else(|| format!("expected a nonnegative integer for {key}"))
}

fn nullable(value: &JsonValue, key: &str) -> Result<Option<String>, String> {
    match value.get(key) {
        Some(JsonValue::Null) => Ok(None),
        _ => Ok(Some(field(value, key)?.to_owned())),
    }
}

fn step_of(value: &JsonValue, policies: &BTreeMap<String, OwnerPolicy>) -> Result<Step, String> {
    let name = field(value, "policy")?;
    let template = policies
        .get(name)
        .ok_or_else(|| format!("unknown policy {name}"))?;
    let cut = match value.get("cut") {
        Some(JsonValue::Null) => None,
        Some(cut) => Some(Cut {
            effective_after: nullable(cut, "effectiveAfter")?,
            from: count(cut, "from")?,
        }),
        None => return Err("missing cut".into()),
    };
    let warnings = match value.get("warnings") {
        None => vec![],
        Some(list) => list
            .as_array()
            .ok_or("expected a list of warnings")?
            .iter()
            .map(|item| item.as_str().map(str::to_owned).ok_or("expected a warning"))
            .collect::<Result<Vec<_>, _>>()?,
    };
    // The release-policy suite assigns the reader as the only owner of every step.
    // Keep the named policy's ID and lineage. The policy bytes are checked separately.
    let policy = OwnerPolicy {
        id: template.id.clone(),
        content: PolicyContent {
            owners: vec![format!("keylog1:{}", "9".repeat(64))],
            threshold: 1,
            chain: template.content.chain.clone(),
            version: template.content.version,
            required_suites: None,
            require_attested: None,
            require_source_tree: None,
            forbid_guardians: None,
        },
    };
    Ok(Step {
        version: count(value, "version")?,
        policy,
        rotation: nullable(value, "rotation")?,
        cut,
        warnings,
    })
}

fn need_of(item: &JsonValue) -> Result<Need, String> {
    match field(item, "kind")? {
        "change" => Ok(Need::Change {
            version: count(item, "version")?,
        }),
        "record" => Ok(Need::Record {
            id: field(item, "id")?.to_owned(),
        }),
        "keylog" => Ok(Need::Keylog {
            person: field(item, "person")?.to_owned(),
            after: item
                .get("after")
                .and_then(JsonValue::as_str)
                .map(str::to_owned),
        }),
        other => Err(format!("unknown kind of missing evidence {other}")),
    }
}

pub fn check_cases(
    doc: &JsonValue,
    policies: &BTreeMap<String, OwnerPolicy>,
    releases: &BTreeMap<String, Vec<u8>>,
) -> Result<usize, String> {
    let walks = doc
        .get("readers")
        .and_then(|v| v.get("steps"))
        .and_then(JsonValue::as_object)
        .ok_or("missing readers.steps")?;
    let cases = doc
        .get("policyVersions")
        .and_then(JsonValue::as_array)
        .ok_or("missing policyVersions")?;
    let mut seen = BTreeSet::new();
    for case in cases {
        let name = field(case, "name")?;
        let reader = field(case, "reader")?;
        let walk = walks
            .iter()
            .find(|(key, _)| key == reader)
            .and_then(|(_, v)| v.as_array())
            .ok_or_else(|| format!("{name}: unknown reader {reader}"))?;
        seen.insert(reader);
        let steps = walk
            .iter()
            .map(|v| step_of(v, policies))
            .collect::<Result<Vec<_>, _>>()?;
        let checkpoint = match case.get("checkpoint") {
            None | Some(JsonValue::Null) => None,
            Some(cp) => Some(RotationCheckpoint {
                id: field(cp, "id")?.to_owned(),
                sequence: count(cp, "sequence")?,
                rotation: nullable(cp, "rotation")?,
            }),
        };
        let raw = releases
            .get(field(case, "release")?)
            .ok_or_else(|| format!("{name}: unknown release"))?;
        let release = decode_release(raw)?;
        let answer =
            check_release_history(&statement_id(raw), &release, &steps, checkpoint.as_ref());
        let need = match case.get("need") {
            None => None,
            Some(required) => Some(
                required
                    .as_array()
                    .ok_or("expected needs")?
                    .iter()
                    .map(need_of)
                    .collect::<Result<Vec<_>, _>>()?,
            ),
        };
        if answer.status != field(case, "status")?
            || answer.reason.as_deref() != Some(field(case, "reason")?)
            || (case.get("freshness").is_some()
                && field(case, "freshness")? != answer.freshness.as_str())
            || answer.need != need
        {
            return Err(format!("release history mismatch for {name}: {answer:?}"));
        }
    }
    if seen.len() != walks.len() || seen.is_empty() {
        return Err("each reader must have an example".into());
    }
    Ok(cases.len())
}
