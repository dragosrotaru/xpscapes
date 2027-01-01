//! Read the fixed first policy and its signed inception records.
//! A caller chooses which root file to trust before passing its bytes here.

use super::{decode_record, fields, reader_of, Reader, ROLE_ERROR};
use crate::codec::decode_base64;
use crate::csexp1::{CanonicalValue as Value, MAX_CANONICAL_BYTES};
use crate::release_policy::{
    is_valid_name, policy_content_from_canonical, policy_id, verify_log, LogState, OwnerPolicy,
    SignedKeylogEntry, MAX_ENTRY_BYTES, MAX_ENTRY_SIGNATURES, MAX_ENTRY_SIGNATURE_CHARS,
};
use crate::sshsig::signature_form;

const ROOT_FORM: &str = "The root file does not have the fields v, project, branch, first and logs, or first is not a first policy.";
const NO_SIGNERS: &str = "The first policy of the root must name head signers.";
const ROOT_LOGS: &str = "The root file must hold the first entry of the key log of each owner and each head signer, once each, sorted.";
const MAX_ROOT_LOGS: usize = 32;

#[derive(Debug, Clone)]
pub struct Bootstrap {
    pub project: String,
    pub branch: String,
    pub first: OwnerPolicy,
    pub logs: Vec<LogState>,
}

fn inception(value: &Value) -> Result<SignedKeylogEntry, &'static str> {
    let row = fields(value, &["bytes", "signatures"], ROOT_LOGS)?;
    let (Value::Str(text), Value::List(items)) = (row["bytes"], row["signatures"]) else {
        return Err(ROOT_LOGS);
    };
    if text.len() > MAX_ENTRY_BYTES.div_ceil(3) * 4
        || !(1..=MAX_ENTRY_SIGNATURES).contains(&items.len())
    {
        return Err(ROOT_LOGS);
    }
    let bytes = decode_base64(text).map_err(|_| ROOT_LOGS)?;
    let mut signatures: Vec<String> = Vec::with_capacity(items.len());
    for item in items {
        let Value::Str(s) = item else {
            return Err(ROOT_LOGS);
        };
        if s.len() > MAX_ENTRY_SIGNATURE_CHARS
            || signatures.last().is_some_and(|prev| prev >= s)
            || !signature_form(s)
        {
            return Err(ROOT_LOGS);
        }
        signatures.push(s.clone());
    }
    Ok(SignedKeylogEntry { bytes, signatures })
}

pub fn load_bootstrap(bytes: &[u8]) -> Result<Bootstrap, &'static str> {
    let raw = decode_record(bytes, MAX_CANONICAL_BYTES, ROOT_FORM)?;
    let root = fields(
        &raw,
        &["branch", "first", "logs", "project", "v"],
        ROOT_FORM,
    )?;
    if !matches!(root["v"], Value::Int(1)) {
        return Err(ROOT_FORM);
    }
    let (Value::Str(project), Value::Str(branch)) = (root["project"], root["branch"]) else {
        return Err(ROOT_FORM);
    };
    if !is_valid_name(project) || !is_valid_name(branch) {
        return Err(ROOT_FORM);
    }
    let content = policy_content_from_canonical(root["first"]).map_err(|_| ROOT_FORM)?;
    if content.version.is_some() || content.chain.is_some() {
        return Err(ROOT_FORM);
    }
    if !matches!(reader_of(project), Reader::Plain) {
        return Err(ROLE_ERROR);
    }
    let heads = content.head_signers.as_ref().ok_or(NO_SIGNERS)?;
    let Value::List(entries) = root["logs"] else {
        return Err(ROOT_LOGS);
    };
    // The policy reader already proved that the two lists are disjoint.
    // Compare the file in its original order with their sorted union.
    let mut expected: Vec<_> = content.owners.iter().chain(&heads.owners).collect();
    if entries.len() != expected.len() || entries.len() > MAX_ROOT_LOGS {
        return Err(ROOT_LOGS);
    }
    expected.sort_unstable();
    let mut logs = Vec::with_capacity(entries.len());
    let signed = entries
        .iter()
        .map(inception)
        .collect::<Result<Vec<_>, _>>()?;
    for (entry, person) in signed.into_iter().zip(expected) {
        let log = verify_log(&[entry]).map_err(|_| ROOT_LOGS)?;
        if log.person != *person
            || (content.forbid_guardians != Some(false) && log.has_guardian_history())
        {
            return Err(ROOT_LOGS);
        }
        logs.push(log);
    }
    let id = policy_id(&content).map_err(|_| ROOT_FORM)?;
    Ok(Bootstrap {
        project: project.clone(),
        branch: branch.clone(),
        first: OwnerPolicy { id, content },
        logs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::csexp1::{c_record, encode_canonical};
    use crate::sha256::keylog_id;

    fn policy(heads: bool) -> Value {
        let group = |name| {
            [
                ("owners", Value::List(vec![Value::Str(keylog_id(name))])),
                ("threshold", Value::Int(1)),
            ]
        };
        let mut fields = group(b"owner").to_vec();
        if heads {
            fields.push(("headSigners", c_record("map@1", group(b"signer")).unwrap()));
        }
        c_record("map@1", fields).unwrap()
    }

    fn root(first: Value) -> Vec<(&'static str, Value)> {
        vec![
            ("v", Value::Int(1)),
            ("project", Value::Str("tools".into())),
            ("branch", Value::Str("main".into())),
            ("first", first),
            ("logs", Value::List(vec![])),
        ]
    }

    fn refusal(fields: Vec<(&str, Value)>) -> &'static str {
        let record = c_record("map@1", fields).unwrap();
        load_bootstrap(&encode_canonical(&record).unwrap())
            .err()
            .unwrap()
    }

    #[test]
    fn root_has_one_shape_and_no_scope_prefix() {
        let mut missing = root(policy(true));
        missing.pop();
        assert_eq!(refusal(missing), ROOT_FORM);
        let mut extra = root(policy(true));
        extra.push(("seed", Value::Null));
        assert_eq!(refusal(extra), ROOT_FORM);
        assert_eq!(refusal(root(Value::Null)), ROOT_FORM);
        for name in ["registry:nodes", "software:cli", "software:"] {
            let mut scoped = root(policy(true));
            scoped[1].1 = Value::Str(name.into());
            assert_eq!(refusal(scoped), ROLE_ERROR);
        }
    }

    #[test]
    fn inception_requires_strict_signature_order_before_verification() {
        use crate::codec::parse_json;
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/test-vectors/policy-rotation-v1.json");
        let doc = parse_json(&std::fs::read_to_string(path).unwrap()).unwrap();
        let log = doc
            .get("logs")
            .unwrap()
            .get("limit: 16 device keys and 16 signatures")
            .unwrap();
        let first = &log.get("entries").unwrap().as_array().unwrap()[0];
        let mut proofs: Vec<_> = first
            .get("signatures")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap())
            .collect();
        proofs.sort_unstable();
        // Only the form is checked here. The signatures cannot verify an empty message.
        let read = |a: &str, b: &str| {
            let entry = c_record(
                "map@1",
                [
                    ("bytes", Value::Str(String::new())),
                    (
                        "signatures",
                        Value::List(vec![Value::Str(a.into()), Value::Str(b.into())]),
                    ),
                ],
            )
            .unwrap();
            inception(&entry)
        };
        let (a, b) = (proofs[0], proofs[1]);
        assert!(read(a, b).is_ok());
        assert_eq!(read(b, a).err(), Some(ROOT_LOGS));
        assert_eq!(read(a, a).err(), Some(ROOT_LOGS));
    }

    #[test]
    fn every_owner_and_head_signer_needs_a_signed_inception() {
        assert_eq!(refusal(root(policy(false))), NO_SIGNERS);
        assert_eq!(refusal(root(policy(true))), ROOT_LOGS);
        let empty = c_record(
            "map@1",
            [
                ("bytes", Value::Str(String::new())),
                ("signatures", Value::List(vec![])),
            ],
        )
        .unwrap();
        for n in [1, 2, MAX_ROOT_LOGS + 1] {
            let mut unsigned = root(policy(true));
            unsigned[4].1 = Value::List(vec![empty.clone(); n]);
            assert_eq!(refusal(unsigned), ROOT_LOGS);
        }
    }
}
