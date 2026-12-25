//! Replay the public recovery and fork examples in the standalone reader and tests.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};
use xpscapes_verifier::codec::{decode_base64, parse_json, JsonValue as Json};
use xpscapes_verifier::keylog::{
    verify_log_with_options, KeylogError, LogState, SignedKeylogEntry, VerifyLogOptions,
    GUARDIAN_RECOVER_NAMESPACE,
};
use xpscapes_verifier::release_policy::{merge_logs, OfferedLog, KEYLOG_NAMESPACE};
use xpscapes_verifier::sha256::is_valid_keylog_id;
use xpscapes_verifier::suites::suite_info;

fn text<'a>(row: &'a Json, field: &str) -> Result<&'a str, String> {
    row.get(field)
        .and_then(Json::as_str)
        .ok_or_else(|| format!("expected {field} text"))
}
fn list<'a>(row: &'a Json, field: &str) -> Result<&'a [Json], String> {
    row.get(field)
        .and_then(Json::as_array)
        .ok_or_else(|| format!("expected {field} list"))
}
fn count(row: &Json, field: &str) -> Result<usize, String> {
    let n = row
        .get(field)
        .and_then(Json::as_f64)
        .ok_or_else(|| format!("expected {field} count"))?;
    if n != n as usize as f64 {
        return Err(format!("invalid {field}"));
    }
    Ok(n as usize)
}
fn strings<'a>(row: &'a Json, field: &str) -> Result<Vec<&'a str>, String> {
    list(row, field)?
        .iter()
        .map(|s| {
            s.as_str()
                .ok_or_else(|| format!("expected texts in {field}"))
        })
        .collect()
}

fn signed(values: &[Json]) -> Result<Vec<SignedKeylogEntry>, String> {
    values
        .iter()
        .map(|v| {
            Ok(SignedKeylogEntry {
                bytes: decode_base64(text(v, "bytesBase64")?)?,
                signatures: strings(v, "signatures")?
                    .into_iter()
                    .map(str::to_owned)
                    .collect(),
            })
        })
        .collect()
}

fn check_reason(expected: &Json, reason: &str) -> Result<(), String> {
    let parts = strings(expected, "reasonContains")?;
    if parts.is_empty() || parts.iter().any(|s| s.is_empty() || !reason.contains(s)) {
        return Err("wrong explanation".into());
    }
    Ok(())
}

fn checked(log: &[Json], options: &VerifyLogOptions<'_>) -> Result<LogState, String> {
    verify_log_with_options(&signed(log)?, options)
        .map_err(|e| format!("failed to verify input log: {}", e.reason()))
}

fn check_merge(row: &Json, expected: &Json, options: &VerifyLogOptions<'_>) -> Result<(), String> {
    let original = checked(list(row, "trusted")?, options)?;
    let person = text(expected, "person")?;
    if original.person != person {
        return Err("wrong person".into());
    }
    let trusted = BTreeMap::from([(original.person.clone(), original)]);
    let mut offers = list(row, "offered")?
        .iter()
        .map(|item| {
            Ok(OfferedLog {
                source: text(item, "source")?.into(),
                state: checked(list(item, "log")?, options)?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    for _ in 0..2 {
        let result = merge_logs(&trusted, &offers, &BTreeMap::new())?;
        let kept = result.logs.get(person).ok_or("no retained history")?;
        if kept.head != text(expected, "keptHead")?
            || kept.entries.len() != count(expected, "keptEntries")?
            || result.forked.len() != count(expected, "forkedCount")?
        {
            return Err("wrong retained history or number of forks".into());
        }
        let fork = result.forked.first().ok_or("missing conflict")?;
        if !fork.kept || fork.person != person || fork.at != count(expected, "at")? {
            return Err("wrong conflict".into());
        }
        check_reason(expected, &fork.reason)?;
        offers.reverse();
    }
    Ok(())
}

fn check_row(row: &Json) -> Result<(), String> {
    let expected = row.get("expected").ok_or("missing expected outcome")?;
    let category = text(row, "category")?;
    let ids = if row.get("allowedWebAuthnRpIds").is_some() {
        strings(row, "allowedWebAuthnRpIds")?
    } else {
        vec![]
    };
    let unsupported = if row.get("unsupportedSuites").is_some() {
        strings(row, "unsupportedSuites")?
    } else {
        vec![]
    };
    if row.get("guardianLogsPreVerified").is_some() {
        return Err("guardian examples must supply verifiable histories".into());
    }
    if !unsupported.is_empty() && category != "cannot-verify" {
        return Err("unsupported suite fixture must require cannot-verify".into());
    }
    let mut options = VerifyLogOptions {
        allowed_webauthn_rp_ids: &ids,
        ..Default::default()
    };
    let mut logs = BTreeMap::new();
    let rows = row
        .get("guardianLogs")
        .and_then(Json::as_object)
        .ok_or("missing guardian logs")?;
    for (person, value) in rows {
        let entries = value.as_array().ok_or("invalid guardian log")?;
        let state = checked(entries, &options)?;
        if state.person != *person || logs.insert(person.clone(), state).is_some() {
            return Err("wrong guardian map".into());
        }
    }
    options.guardian_logs = Some(&logs);
    for &name in &unsupported {
        if suite_info(name).is_none_or(|suite| suite.id != name)
            || !logs
                .values()
                .flat_map(|log| &log.entries)
                .any(|item| item.entry.suites.iter().any(|s| s == name))
        {
            return Err("fixture must name a known suite in a guardian log".into());
        }
    }
    if category == "merge" {
        return check_merge(row, expected, &options);
    }
    if category != text(expected, "status")? {
        return Err("case category and status disagree".into());
    }
    let mut entries = signed(list(row, "log")?)?;
    if !unsupported.is_empty() {
        // An otherwise valid recovery must stop only because the reader lacks a suite.
        // The guardian histories above always use the full verifier.
        verify_log_with_options(&entries, &options)
            .map_err(|_| "recovery failed with all suites available")?;
        options.unsupported_guardian_suites = &unsupported;
    }
    let verdict = verify_log_with_options(&entries, &options);
    match (category, verdict) {
        ("valid", Ok(state))
            if Some(state.has_guardian_history())
                == expected.get("everHadGuardians").and_then(Json::as_bool) =>
        {
            for entry in &mut entries {
                entry.signatures.reverse()
            }
            let reversed = verify_log_with_options(&entries, &options)
                .map_err(|_| "signature order changed verification")?;
            if reversed.head != state.head {
                return Err("signature order changed the head".into());
            }
            Ok(())
        }
        ("invalid", Err(KeylogError::Invalid { at, reason })) if at == count(expected, "at")? => {
            check_reason(expected, &reason)
        }
        (
            "cannot-verify",
            Err(KeylogError::CannotVerify {
                at,
                reason,
                missing_guardians,
            }),
        ) if at == count(expected, "at")? => {
            check_reason(expected, &reason)?;
            // The public examples list missing people in order among the reason fragments.
            let missing = if expected.get("missingGuardians").is_some() {
                strings(expected, "missingGuardians")?
            } else {
                strings(expected, "reasonContains")?
                    .into_iter()
                    .filter(|id| is_valid_keylog_id(id))
                    .collect()
            };
            if missing_guardians != missing {
                return Err("wrong missing guardians or order".into());
            }
            Ok(())
        }
        _ => Err("wrong outcome or entry number".into()),
    }
}

pub fn run(root: &Path) -> Result<usize, String> {
    let file = root.join("packages/protocol/test-vectors/guardian-rotation-v1.json");
    let doc = parse_json(&fs::read_to_string(file).map_err(|e| e.to_string())?)?;
    let bounds = doc.get("rosterBounds").ok_or("missing roster bounds")?;
    if count(&doc, "version")? != 1
        || text(&doc, "namespace")? != GUARDIAN_RECOVER_NAMESPACE
        || text(&doc, "keylogNamespace")? != KEYLOG_NAMESPACE
        || count(bounds, "minMembers")? != 2
        || count(bounds, "maxMembers")? != 16
        || count(bounds, "minThreshold")? != 2
    {
        return Err("unexpected guardian protocol parameters".into());
    }
    let rows = list(&doc, "cases")?;
    let mut numbers = BTreeSet::new();
    let mut ids = BTreeSet::new();
    for row in rows {
        let id = text(row, "id")?;
        if !ids.insert(id) {
            return Err("duplicate recovery case".into());
        }
        numbers.insert(count(row, "number")?);
        check_row(row).map_err(|e| format!("{id}: {e}"))?;
    }
    if rows.len() < 49 || !(1..=25).all(|n| numbers.contains(&n)) {
        return Err("incomplete guardian examples".into());
    }
    Ok(rows.len())
}
