//! Shared by the standalone example reader and integration tests.
use std::{fs, path::Path};
use xpscapes_verifier::codec::{decode_base64, parse_json, JsonValue as Json};
use xpscapes_verifier::sshsig::{
    key_line, read_public_key, signature_form, verify_signature, verify_signature_with_rp_ids,
    SshSigPolicy, SshSigResult, KEY_TYPES, WEBAUTHN_SK_P256, XPS_MLDSA65_ED25519,
    XPS_SLHDSA_SHAKE_192S,
};

fn text<'a>(row: &'a Json, key: &str) -> Result<&'a str, String> {
    row.get(key)
        .and_then(Json::as_str)
        .ok_or_else(|| format!("missing {key}"))
}
fn number(value: &Json) -> Result<u32, String> {
    let n = value.as_f64().ok_or("expected number")?;
    if n != (n as u32) as f64 {
        return Err("expected u32".into());
    }
    Ok(n as u32)
}
fn size(row: &Json, key: &str) -> Result<u32, String> {
    number(row.get(key).ok_or_else(|| format!("missing {key}"))?)
}
fn check_sizes(
    row: &Json,
    signature: &str,
    key_bytes: usize,
    namespace: &str,
) -> Result<(), String> {
    let sizes = row.get("sizes").ok_or("missing sizes")?;
    let encoded: String = signature
        .lines()
        .skip(1)
        .take_while(|s| !s.starts_with('-'))
        .collect();
    let blob = decode_base64(&encoded)?;
    // Magic, version, five string lengths, key, namespace, reserved and hash name.
    let inner = blob
        .len()
        .checked_sub(10 + 5 * 4 + key_bytes + namespace.len() + b"sha512".len())
        .ok_or("short envelope")?;
    for (key, n) in [
        ("publicKeyBlob", key_bytes),
        ("armoredChars", signature.len()),
        ("outerBlob", blob.len()),
        ("innerSignature", inner),
    ] {
        if size(sizes, key)? as usize != n {
            return Err(format!("wrong {key}"));
        }
    }
    Ok(())
}

fn check_signature(row: &Json, web: bool, accept: bool) -> Result<(), String> {
    let public = text(row, "publicKey")?;
    let key = read_public_key(public)?;
    let message = decode_base64(text(row, "message")?)?;
    let signature = text(row, "signature")?;
    let namespace = text(row, "namespace")?;
    let mut policy = SshSigPolicy::xpscapes(namespace, key.blob);
    policy.counter_above = row.get("counterAbove").map(number).transpose()?;
    let ids: Vec<_> = match row.get("allowedWebAuthnRpIds") {
        None | Some(Json::Null) => Vec::new(),
        Some(ids) => ids
            .as_array()
            .ok_or("expected RP IDs")?
            .iter()
            .map(|s| s.as_str().ok_or("bad RP ID"))
            .collect::<Result<_, _>>()?,
    };
    let (form, wanted) = if accept {
        let suite = text(row, "suite")?;
        if key.key_type != suite || key_line(public)? != public || KEY_TYPES.contains(&suite) {
            return Err("wrong key suite or spelling".into());
        }
        let (flags, counter) = if web {
            if suite != WEBAUTHN_SK_P256 {
                return Err("expected WebAuthn".into());
            }
            let denied = SshSigResult::Invalid(format!(
                "The WebAuthn RP ID ({}) is not allowed.",
                text(row, "rpId")?
            ));
            if verify_signature(signature, &message, &policy) != denied
                || verify_signature_with_rp_ids(signature, &message, &policy, &[]) != denied
            {
                return Err("incorrect default relying party policy".into());
            }
            (
                Some(size(row, "flags")?.try_into().map_err(|_| "bad flags")?),
                Some(size(row, "counter")?),
            )
        } else {
            if !matches!(suite, XPS_MLDSA65_ED25519 | XPS_SLHDSA_SHAKE_192S) {
                return Err("unexpected suite".into());
            }
            check_sizes(row, signature, policy.key.len(), namespace)?;
            (None, None)
        };
        (
            true,
            SshSigResult::Valid {
                key_type: suite.to_owned(),
                flags,
                counter,
            },
        )
    } else {
        (
            row.get("formValid")
                .and_then(Json::as_bool)
                .ok_or("missing form decision")?,
            SshSigResult::Invalid(text(row, "reason")?.into()),
        )
    };
    if signature_form(signature) != form {
        return Err("wrong signature form decision".into());
    }
    if verify_signature_with_rp_ids(signature, &message, &policy, &ids) != wanted {
        return Err("wrong signature decision".into());
    }
    Ok(())
}

fn check(path: &Path, web: bool, minimum: [usize; 3]) -> Result<usize, String> {
    let doc =
        parse_json(&fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?)?;
    if size(&doc, "version")? != 1 {
        return Err("unexpected signature file version".into());
    }
    let mut count = 0;
    for (group, low) in ["vectors", "refusedKeys", "refusedSignatures"]
        .into_iter()
        .zip(minimum)
    {
        let rows = doc
            .get(group)
            .and_then(Json::as_array)
            .ok_or_else(|| format!("missing {group}"))?;
        if rows.len() < low {
            return Err(format!("incomplete {group}"));
        }
        for row in rows {
            let name = text(row, "name")?;
            if group == "refusedKeys" {
                let line = text(row, "publicKey")?;
                let reason = Some(text(row, "reason")?);
                if key_line(line).err().as_deref() != reason
                    || read_public_key(line).err().as_deref() != reason
                {
                    return Err(format!("{name}: wrong public key refusal"));
                }
            } else {
                check_signature(row, web, group == "vectors")
                    .map_err(|why| format!("{name}: {why}"))?;
            }
            count += 1;
        }
    }
    Ok(count)
}

pub fn run(root: &Path) -> Result<(usize, usize), String> {
    let dir = root.join("packages/protocol/test-vectors");
    Ok((
        check(&dir.join("sshsig-pq-v1.json"), false, [4, 21, 28])?,
        check(&dir.join("sshsig-webauthn-v1.json"), true, [4, 16, 51])?,
    ))
}
