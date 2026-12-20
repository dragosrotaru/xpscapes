//! Conformance checks for the version, signing policy, change and checkpoint of a release.
//! Compare the public examples and decisions with the independent Rust reader.
#[path = "scope_vectors.rs"]
mod scope_vectors;
pub use scope_vectors::check_scope_walks;
use std::collections::{BTreeMap, BTreeSet};
use xpscapes_verifier::codec::{decode_base64, JsonValue};
use xpscapes_verifier::release_policy::{
    check_release_history, decode_release, parse_head_signers_json, parse_policy_content_json,
    policy_id, policy_record, verify_log, verify_release_with_history, ExpectedRelease,
    OwnerPolicy, PolicyContent, ReleaseReader, ReleaseSignature, SignedKeylogEntry,
};
use xpscapes_verifier::rotation::{Cut, Need, RotationCheckpoint, Step, Walk};
use xpscapes_verifier::sha256::{from_hex, statement_id};
use xpscapes_verifier::sshsig::{
    read_public_key, signature_form, verify_signature, SshSigPolicy, SshSigResult, SIGNATURE_FORM,
};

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

// The two plain readers treat both an omitted checkpoint and an explicit null
// as no saved release. A present record must have all four fields.
pub fn checkpoint(row: &JsonValue) -> Result<Option<RotationCheckpoint>, String> {
    match row.get("checkpoint") {
        None | Some(JsonValue::Null) => Ok(None),
        Some(cp) => RotationCheckpoint::from_json(cp).map(Some),
    }
}

/// A malformed saved position rejects the request before the walk starts.
/// Do not turn it into an absent checkpoint or stop checking the other rows.
pub fn walk_with_checkpoint(
    row: &JsonValue,
    follow: impl FnOnce(Option<&RotationCheckpoint>) -> Walk,
) -> Walk {
    match checkpoint(row) {
        Ok(saved) => follow(saved.as_ref()),
        Err(reason) => Walk::Invalid { reason },
    }
}

/// Compare the folder names, project roles and save decisions and deadlines with the shared examples.
pub fn check_scope(doc: &JsonValue) -> Result<(usize, usize, usize, usize, usize), String> {
    use xpscapes_verifier::release_policy::{checkpoint_moves, Checkpoint};
    use xpscapes_verifier::scope::{
        effective_registry_deadline, folder_name, reader_of, Reader, Role,
    };

    if count(doc, "version")? != 1 {
        return Err("unexpected scope example version".into());
    }
    let group = |name: &str| {
        doc.get(name)
            .and_then(JsonValue::as_array)
            .filter(|rows| !rows.is_empty())
            .ok_or_else(|| format!("missing scope examples for {name}"))
    };
    let folders = group("folders")?;
    for (index, row) in folders.iter().enumerate() {
        if folder_name(field(row, "id")?) != field(row, "folder")? {
            return Err(format!("different folder for example {index}"));
        }
    }
    let roles = group("roles")?;
    for (index, row) in roles.iter().enumerate() {
        let role = match reader_of(field(row, "project")?) {
            Reader::Scoped(Role::Software) => Some("software"),
            Reader::Scoped(Role::Registry) => Some("registry"),
            Reader::Plain | Reader::Bad => None,
        };
        if role != nullable(row, "role")?.as_deref() {
            return Err(format!("different role for example {index}"));
        }
    }
    let moves = group("checkpointMoves")?;
    for row in moves {
        let name = field(row, "name")?;
        let stored = match row.get("stored").ok_or("missing stored checkpoint")? {
            JsonValue::Null => None,
            v => Some(Checkpoint::from_json(v)?),
        };
        let next = Checkpoint::from_json(row.get("next").ok_or("missing next checkpoint")?)?;
        if checkpoint_moves(stored.as_ref(), &next) != nullable(row, "refusal")? {
            return Err(format!("different checkpoint decision for {name}"));
        }
    }
    let deadlines = group("deadlines")?;
    for row in deadlines {
        let name = field(row, "name")?;
        let registry = row.get("registry").ok_or("missing registry")?;
        let entry = match row.get("entry").ok_or("missing registry entry")? {
            JsonValue::Null => None,
            value => Some(field(value, "expires")?),
        };
        let deadline = effective_registry_deadline(
            nullable(row, "usableUntil")?.as_deref(),
            field(registry, "expires")?,
            entry,
        )?;
        if row.get("deadline").and_then(JsonValue::as_f64) != Some(deadline as f64) {
            return Err(format!("different registry deadline for {name}"));
        }
    }
    Ok((
        folders.len(),
        roles.len(),
        moves.len(),
        deadlines.len(),
        scope_vectors::check_forms(doc)?,
    ))
}

fn step_of(value: &JsonValue, policies: &BTreeMap<String, OwnerPolicy>) -> Result<Step, String> {
    let name = field(value, "policy")?;
    let template = policies
        .get(name)
        .ok_or_else(|| format!("unknown policy {name}"))?;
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
            head_signers: template.content.head_signers.clone(),
        },
    };
    step_with_policy(value, policy)
}

fn step_with_policy(value: &JsonValue, policy: OwnerPolicy) -> Result<Step, String> {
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
    Ok(Step {
        version: count(value, "version")?,
        policy,
        rotation: nullable(value, "rotation")?,
        cut,
        warnings,
    })
}

fn need_of(item: &JsonValue) -> Result<Need, String> {
    let root = || -> Result<_, String> {
        let r = item.get("root").ok_or("missing root in need")?;
        Ok(xpscapes_verifier::scope::RootRef {
            project: field(r, "project")?.to_owned(),
            branch: field(r, "branch")?.to_owned(),
            chain: field(r, "chain")?.to_owned(),
        })
    };
    match field(item, "kind")? {
        "head" => Ok(Need::Head { root: root()? }),
        "grant" => Ok(Need::Grant {
            root: root()?,
            project: field(item, "project")?.into(),
            branch: field(item, "branch")?.into(),
            after: nullable(item, "after")?,
        }),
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
        let raw = releases
            .get(field(case, "release")?)
            .ok_or_else(|| format!("{name}: unknown release"))?;
        let release = decode_release(raw)?;
        let (status, reason, freshness, got_need) = match checkpoint(case) {
            Ok(saved) => {
                let answer =
                    check_release_history(&statement_id(raw), &release, &steps, saved.as_ref());
                (
                    answer.status,
                    answer.reason,
                    answer.freshness.as_str(),
                    answer.need,
                )
            }
            Err(reason) => ("invalid", Some(reason), "unknown", None),
        };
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
        if status != field(case, "status")?
            || reason.as_deref() != Some(field(case, "reason")?)
            || (case.get("freshness").is_some() && field(case, "freshness")? != freshness)
            || got_need != need
        {
            return Err(format!(
                "release history mismatch for {name}: {status} ({freshness}), {reason:?}"
            ));
        }
    }
    if seen.len() != walks.len() || seen.is_empty() {
        return Err("each reader must have an example".into());
    }
    Ok(cases.len())
}

fn optional_text<'a>(row: &'a JsonValue, key: &str) -> Result<Option<&'a str>, String> {
    row.get(key).map(|_| field(row, key)).transpose()
}

fn list<'a>(value: &'a JsonValue, key: &str) -> Result<&'a [JsonValue], String> {
    value
        .get(key)
        .and_then(JsonValue::as_array)
        .ok_or_else(|| format!("expected list for {key}"))
}

/// Check the format separately from the signature decision. The error for a
/// rejected text must be the same even for a suite we cannot verify in full.
pub fn check_signature_forms(doc: &JsonValue) -> Result<usize, String> {
    let vectors = list(doc, "vectors")?;
    let refused_keys = list(doc, "refusedKeys")?;
    if refused_keys.is_empty() {
        return Err("missing public key refusal examples".into());
    }
    for row in refused_keys {
        let reason = field(row, "reason")?;
        if read_public_key(field(row, "publicKey")?).err().as_deref() != Some(reason) {
            return Err(format!(
                "wrong public key decision in {}",
                field(row, "name")?
            ));
        }
    }
    let forms = doc.get("forms").ok_or("missing signature forms")?;
    let reason = field(forms, "text")?;
    if reason != SIGNATURE_FORM || vectors.is_empty() {
        return Err("signature examples or rejection text changed".into());
    }
    for example in vectors {
        if !signature_form(field(example, "signature")?) {
            return Err(format!(
                "wrong signature form in {}",
                field(example, "name")?
            ));
        }
    }
    let refused = list(forms, "refused")?;
    let later = list(forms, "later")?;
    if later.is_empty() {
        return Err("missing cases that pass the signature format check".into());
    }
    let mut seen = BTreeSet::new();
    for (case, valid_form) in refused
        .iter()
        .map(|c| (c, false))
        .chain(later.iter().map(|c| (c, true)))
    {
        let from = field(case, "from")?;
        let source = vectors
            .iter()
            .find(|v| field(v, "name") == Ok(from))
            .ok_or_else(|| format!("unknown signature example {from}"))?;
        let key = read_public_key(field(source, "publicKey")?)?;
        let expected = if valid_form {
            field(case, "reason")?
        } else {
            seen.insert(from);
            reason
        };
        let policy = SshSigPolicy::xpscapes(field(source, "namespace")?, key.blob);
        let message = decode_base64(field(source, "message")?)?;
        let text = field(case, "signature")?;
        if signature_form(text) != valid_form
            || verify_signature(text, &message, &policy) != SshSigResult::Invalid(expected.into())
        {
            return Err(format!(
                "wrong signature refusal for {}",
                field(case, "name")?
            ));
        }
    }
    let sources = BTreeSet::from([
        "ed25519: good",
        "sk-ed25519: touch and PIN",
        "sk-p256: touch and PIN",
        "mldsa44-ed25519: good",
    ]);
    if seen != sources {
        return Err("expected refusals for each of the four approved signature examples".into());
    }
    Ok(refused_keys.len() + refused.len() + later.len())
}

// Some walk fixtures deliberately use an invalid threshold. Parse their
// fields here and leave policy validity and ID checks to follow_policy.
pub fn rotation_policy(row: &JsonValue) -> Result<OwnerPolicy, String> {
    let strings = |name: &str| -> Result<Vec<String>, String> {
        row.get(name)
            .and_then(JsonValue::as_array)
            .ok_or_else(|| format!("expected a list for {name}"))?
            .iter()
            .map(|x| {
                x.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| format!("expected text in {name}"))
            })
            .collect()
    };
    let flag = |name: &str| {
        row.get(name)
            .map(|v| {
                v.as_bool()
                    .ok_or_else(|| format!("expected a boolean for {name}"))
            })
            .transpose()
    };
    Ok(OwnerPolicy {
        id: field(row, "id")?.to_owned(),
        content: PolicyContent {
            owners: strings("owners")?,
            threshold: count(row, "threshold")?,
            head_signers: row
                .get("headSigners")
                .map(parse_head_signers_json)
                .transpose()?,
            version: row
                .get("version")
                .map(|_| count(row, "version"))
                .transpose()?,
            chain: row
                .get("chain")
                .map(|_| field(row, "chain").map(str::to_owned))
                .transpose()?,
            required_suites: row
                .get("requiredSuites")
                .map(|_| strings("requiredSuites"))
                .transpose()?,
            require_attested: flag("requireAttested")?,
            require_source_tree: flag("requireSourceTree")?,
            forbid_guardians: flag("forbidGuardians")?,
        },
    })
}

fn signed_policy(row: &JsonValue) -> Result<OwnerPolicy, String> {
    let fields = row.as_object().ok_or("expected a policy")?;
    let value = JsonValue::Object(
        fields
            .iter()
            .filter(|(key, _)| !matches!(key.as_str(), "id" | "record"))
            .cloned()
            .collect(),
    );
    let content = parse_policy_content_json(&value)?;
    let id = policy_id(&content).map_err(|e| e.to_string())?;
    if id != field(row, "id")? {
        return Err("owner policy ID mismatch".into());
    }
    Ok(OwnerPolicy { id, content })
}

/// Use the actual owners and their signed histories. Dropping an unavailable
/// history or using a synthetic owner here would change the expected answer.
pub fn check_signed_releases(doc: &JsonValue) -> Result<usize, String> {
    let mut histories = BTreeMap::new();
    for (label, row) in doc
        .get("logs")
        .and_then(JsonValue::as_object)
        .ok_or("missing logs")?
    {
        let state = verify_log(&log_entries(row, "entries")?)?;
        if state.person != field(row, "person")? {
            return Err(format!("wrong owner in log {label}"));
        }
        histories.insert(label.as_str(), state);
    }
    let mut policies = BTreeMap::new();
    for (label, row) in doc
        .get("policies")
        .and_then(JsonValue::as_object)
        .ok_or("missing policies")?
    {
        let policy = signed_policy(row)?;
        if policy_record(&policy.content).map_err(|e| e.to_string())?
            != from_hex(field(row, "record")?)?
        {
            return Err(format!("policy bytes differ for {label}"));
        }
        policies.insert(policy.id.clone(), policy);
    }
    let cases = list(doc, "cases")?;
    if cases.is_empty() {
        return Err("missing signed release cases".into());
    }
    for case in cases {
        let name = field(case, "name")?;
        let raw = from_hex(field(case, "record")?)?;
        if statement_id(&raw) != field(case, "id")? {
            return Err(format!("wrong release ID for {name}"));
        }
        let mut logs = BTreeMap::new();
        for item in list(case, "logs")? {
            let label = item.as_str().ok_or("expected a log name")?;
            let state = histories
                .get(label)
                .ok_or_else(|| format!("unknown log in {name}"))?;
            logs.insert(state.person.clone(), state.clone());
        }
        let mut steps = Vec::new();
        for item in list(case, "steps")? {
            let policy = signed_policy(item.get("policy").ok_or("missing step policy")?)?;
            if policies.get(&policy.id) != Some(&policy) {
                return Err(format!("unknown policy in {name}"));
            }
            steps.push(step_with_policy(item, policy)?);
        }
        let mut signatures = Vec::new();
        for item in list(case, "signatures")? {
            signatures.push(ReleaseSignature {
                person: field(item, "person")?.into(),
                key: field(item, "key")?.into(),
                signature: field(item, "signature")?.into(),
            });
        }
        let expected = case
            .get("options")
            .and_then(|options| options.get("expected"))
            .map(|e| ExpectedRelease {
                project: e.get("project").and_then(JsonValue::as_str),
                branch: e.get("branch").and_then(JsonValue::as_str),
                manifest: e.get("manifest").and_then(JsonValue::as_str),
                ..Default::default()
            });
        let mut reader = ReleaseReader::new(&logs, &steps);
        reader.expected = expected.as_ref();
        let got = verify_release_with_history(&raw, &signatures, reader);
        let check = case.get("check").ok_or("missing release decision")?;
        let warnings = if got.status == "verified" || check.get("warnings").is_some() {
            list(check, "warnings")?
        } else {
            &[]
        };
        let rotation = if got.status == "verified" {
            nullable(check, "rotation")?
        } else {
            optional_text(check, "rotation")?.map(str::to_owned)
        };
        let needs = check
            .get("need")
            .map(|_| {
                list(check, "need")?
                    .iter()
                    .map(need_of)
                    .collect::<Result<Vec<_>, String>>()
            })
            .transpose()?;
        let matches = [
            ("status", got.status == field(check, "status")?),
            (
                "reason",
                got.reason.as_deref() == optional_text(check, "reason")?,
            ),
            ("id", got.id.as_deref() == optional_text(check, "id")?),
            (
                "manifest",
                got.manifest.as_deref() == optional_text(check, "manifest")?,
            ),
            (
                "freshness",
                got.freshness.as_str() == field(check, "freshness")?,
            ),
            (
                "policy",
                got.policy == check.get("policy").map(signed_policy).transpose()?,
            ),
            ("rotation", got.rotation == rotation),
            (
                "warnings",
                warnings
                    .iter()
                    .map(JsonValue::as_str)
                    .eq(got.warnings.iter().map(|s| Some(s.as_str()))),
            ),
            ("need", got.need == needs),
        ];
        if let Some((key, _)) = matches.iter().find(|(_, ok)| !ok) {
            return Err(format!("signed release {name}: {key} differs"));
        }
    }
    Ok(cases.len())
}
