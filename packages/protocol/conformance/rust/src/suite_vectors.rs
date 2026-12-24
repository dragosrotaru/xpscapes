//! Compare the independent registry with the public examples. The expected
//! answers never supply a suite, a custody rule or a challenge to the reader.
use std::collections::BTreeSet;
use std::path::Path;
use xpscapes_verifier::codec::{parse_json, JsonValue as Json};
use xpscapes_verifier::sha256::to_hex;
use xpscapes_verifier::suites::{
    attestation_challenge, challenge_bytes, has_hardware, has_post_quantum, meets_human_custody,
    suite_info, Status, Suite, REGISTRY,
};

fn get<'a>(row: &'a Json, field: &str) -> Result<&'a Json, String> {
    row.get(field).ok_or_else(|| format!("missing {field}"))
}

fn text(value: &Json) -> Result<&str, String> {
    value.as_str().ok_or_else(|| "expected text".into())
}

fn matches_field(row: &Json, name: &str, actual: Json) -> Result<(), String> {
    if get(row, name)? != &actual {
        return Err(format!("different {name}"));
    }
    Ok(())
}

fn flags(row: &Json, values: &[(&str, bool)]) -> Result<(), String> {
    for &(name, value) in values {
        matches_field(row, name, Json::Bool(value))?;
    }
    Ok(())
}

fn common(row: &Json, info: Suite, attested: bool) -> Result<(), String> {
    let status = match info.status {
        Status::Active => "active",
        Status::Reserved => "reserved",
    };
    matches_field(row, "id", Json::String(info.id.into()))?;
    matches_field(row, "status", Json::String(status.into()))?;
    matches_field(
        row,
        "custodyTier",
        Json::Number(info.custody_tier(attested).into()),
    )?;
    matches_field(row, "pqLevel", Json::Number(info.pq_level.into()))?;
    matches_field(
        row,
        "latticeIndependent",
        Json::Bool(info.lattice_independent),
    )
}

fn descriptor(row: &Json, info: Suite) -> Result<(), String> {
    common(row, info, false)?;
    flags(
        row,
        &[
            ("attestedCapable", info.is_hardware()),
            ("requiresApplication", info.requires_application()),
            ("allowsRecovery", info.allows_recovery()),
            ("allowsRootOrRoleScope", info.allows_root_or_role_scope),
            ("allowsPolicyRotation", info.allows_policy_rotation()),
            ("allowsAnchors", info.allows_anchors()),
            ("allowsAgent", info.allows_agent()),
            ("isHardware", info.is_hardware()),
            ("isPasskey", info.is_passkey()),
            ("isCoSignPq", info.is_co_sign_pq()),
        ],
    )
}

fn parse(row: &Json) -> Result<(), String> {
    let info = suite_info(text(get(row, "input")?)?);
    matches_field(
        row,
        "suite",
        info.map_or(Json::Null, |s| Json::String(s.id.into())),
    )?;
    flags(
        row,
        &[
            ("isHardware", info.is_some_and(Suite::is_hardware)),
            ("isPasskey", info.is_some_and(Suite::is_passkey)),
            ("isPostQuantum", info.is_some_and(Suite::is_co_sign_pq)),
            (
                "isLatticeIndependentPq",
                info.is_some_and(|s| s.lattice_independent),
            ),
        ],
    )
}

fn strength(row: &Json) -> Result<(), String> {
    let attested = match get(row, "attested")? {
        Json::Null => false,
        Json::Bool(value) => *value,
        _ => return Err("invalid attestation flag".into()),
    };
    let Some(info) = suite_info(text(get(row, "input")?)?) else {
        return matches_field(row, "expected", Json::Null);
    };
    let expected = get(row, "expected")?;
    common(expected, info, attested)?;
    matches_field(
        expected,
        "attested",
        Json::Bool(info.custody_tier(attested) == 3),
    )
}

fn custody(row: &Json) -> Result<(), String> {
    let devices = get(row, "devices")?
        .as_array()
        .ok_or("missing devices")?
        .iter()
        .map(|d| text(d).map(str::to_owned))
        .collect::<Result<Vec<_>, _>>()?;
    let hardware = has_hardware(&devices);
    flags(
        row,
        &[
            ("headHasHardwareDevice", hardware),
            ("hasHardwareSuite", hardware),
            ("hasPostQuantumSuite", has_post_quantum(&devices)),
            (
                "meetsHumanCustody",
                meets_human_custody(&devices, text(get(row, "keyOrSuite")?)?),
            ),
        ],
    )
}

fn challenge(row: &Json) -> Result<(), String> {
    let previous = match get(row, "previousEntryId")? {
        Json::Null => None,
        value => Some(text(value)?),
    };
    let input = challenge_bytes(previous);
    matches_field(row, "valid", Json::Bool(input.is_ok()))?;
    if let Ok(bytes) = input {
        matches_field(row, "inputHex", Json::String(to_hex(&bytes)))?;
        matches_field(
            row,
            "sha256Hex",
            Json::String(to_hex(&attestation_challenge(previous)?)),
        )?;
    }
    Ok(())
}

fn cases(doc: &Json, group: &str, check: fn(&Json) -> Result<(), String>) -> Result<usize, String> {
    let rows = get(doc, group)?.as_array().ok_or("expected a list")?;
    if rows.is_empty() {
        return Err(format!("missing examples in {group}"));
    }
    let mut names = BTreeSet::new();
    for (i, row) in rows.iter().enumerate() {
        if !names.insert(text(get(row, "name")?)?) {
            return Err(format!("duplicate example in {group}"));
        }
        check(row).map_err(|reason| format!("{group} example {}: {reason}", i + 1))?;
    }
    Ok(rows.len())
}

pub fn run(root: &Path) -> Result<usize, String> {
    let path = root.join("packages/protocol/test-vectors/suites-v1.json");
    let doc = parse_json(&std::fs::read_to_string(path).map_err(|e| e.to_string())?)?;
    matches_field(&doc, "version", Json::Number(1.0))?;
    let rows = get(&doc, "suites")?
        .as_array()
        .ok_or("expected the suite list")?;
    if rows.len() != REGISTRY.len() {
        return Err("different suite count".into());
    }
    for (row, info) in rows.iter().zip(REGISTRY) {
        descriptor(row, info).map_err(|why| format!("{}: {why}", info.id))?;
    }
    Ok(rows.len()
        + cases(&doc, "parseCases", parse)?
        + cases(&doc, "strengthCases", strength)?
        + cases(&doc, "custodyCases", custody)?
        + cases(&doc, "attestationChallengeCases", challenge)?)
}
