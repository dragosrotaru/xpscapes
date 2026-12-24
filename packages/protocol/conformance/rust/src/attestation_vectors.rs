//! Read public attestation cases from the repository the caller selected.
//! The expected decisions never supply verification options.
use std::{fs, path::Path};
use xpscapes_verifier::attestation::{
    verify_sk_attestation, AttestationOptions, AttestationResult, AttestationRoot,
    ClientDataHashMode,
};
use xpscapes_verifier::codec::{decode_base64, parse_json, JsonValue};

fn field<'a>(item: &'a JsonValue, name: &str) -> Result<&'a JsonValue, String> {
    item.get(name).ok_or_else(|| format!("missing {name}"))
}

fn text<'a>(item: &'a JsonValue, name: &str) -> Result<&'a str, String> {
    field(item, name)?
        .as_str()
        .ok_or_else(|| format!("expected text for {name}"))
}

pub fn roots(vectors: &JsonValue) -> Result<Vec<AttestationRoot>, String> {
    field(vectors, "roots")?
        .as_array()
        .ok_or("missing attestation roots")?
        .iter()
        .map(|root| {
            Ok(AttestationRoot {
                name: text(root, "name")?.to_owned(),
                der: decode_base64(text(root, "derBase64")?)?,
            })
        })
        .collect()
}

pub fn options<'a>(
    case: &'a JsonValue,
    roots: &'a [AttestationRoot],
) -> Result<AttestationOptions<'a>, String> {
    Ok(AttestationOptions {
        previous_entry_id: match field(case, "previousEntryId")? {
            JsonValue::Null => None,
            value => Some(value.as_str().ok_or("expected previous entry ID")?),
        },
        application: text(case, "application")?,
        client_data_hash_mode: match text(case, "clientDataHashMode")? {
            "raw" => ClientDataHashMode::Raw,
            "sha256" => ClientDataHashMode::Sha256,
            _ => return Err("unexpected client data hash mode".into()),
        },
        strict_root_policy: field(case, "strictRootPolicy")?
            .as_bool()
            .ok_or("expected strict root policy")?,
        roots,
    })
}

pub fn run(root: &Path) -> Result<[usize; 3], String> {
    let path = root.join("packages/protocol/test-vectors/attestation-v1.json");
    let vectors =
        parse_json(&fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?)?;
    if field(&vectors, "version")?.as_f64() != Some(1.0) {
        return Err("unexpected attestation example version".into());
    }
    let pins = roots(&vectors)?;
    let mut counts = [0; 3];
    for case in field(&vectors, "cases")?
        .as_array()
        .ok_or("missing cases")?
    {
        let name = text(case, "name")?;
        let result = verify_sk_attestation(field(case, "item")?, &options(case, &pins)?);
        let expected = field(case, "expected")?;
        let index = match (text(expected, "status")?, result) {
            (
                "valid",
                AttestationResult::Valid {
                    aaguid,
                    format,
                    root_name,
                },
            ) if aaguid == text(expected, "aaguid")?
                && format == text(expected, "format")?
                && root_name == text(expected, "rootName")? =>
            {
                0
            }
            ("unrecognized-root", AttestationResult::UnrecognizedRoot { aaguid })
                if aaguid == text(expected, "aaguid")? =>
            {
                1
            }
            ("invalid", AttestationResult::Invalid { .. }) => 2,
            _ => {
                return Err(format!(
                    "wrong attestation decision or device details for {name}"
                ))
            }
        };
        counts[index] += 1;
    }
    if counts
        .iter()
        .zip([13, 2, 37])
        .any(|(n, minimum)| *n < minimum)
    {
        return Err("incomplete attestation examples".into());
    }
    Ok(counts)
}
