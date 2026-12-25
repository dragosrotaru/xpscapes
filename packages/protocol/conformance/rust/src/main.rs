//! Run the public XP Scapes test vectors with the independent Rust reader.
//!
//! Usage:
//!   xpscapes-verifier [repo_root]

mod attestation_vectors;
mod guardian_vectors;
mod reader_vectors;
mod signature_vectors;
mod suite_vectors;
mod tree_vectors;

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

use xpscapes_verifier::closure2::{independent_faults, verify_closure2_bytes};
use xpscapes_verifier::codec::{decode_base64, parse_conformance_suite, parse_json, JsonValue};
use xpscapes_verifier::csexp1::{decode_canonical, read_canonical_record};
use xpscapes_verifier::pal::{canonical_form, parse};
use xpscapes_verifier::release_policy::{
    chain_after, decode_policy_record, decode_release, encode_release, evaluate_freshness,
    merge_logs, parse_policy_content_json, parse_release_json, policy_id, policy_problem_json,
    policy_record, verify_key_order_record, verify_log, verify_release, LogState, OfferedLog,
    OwnerPolicy, PolicyContent, ReleaseSignature,
};
use xpscapes_verifier::rotation::{
    check_resolve, check_rotation, decode_resolve, decode_rotation, follow_policy, slot_of_resolve,
    slot_of_rotation, Candidate, Cut, FollowInput, Need, PolicyResolve, PolicyRotation,
    ResolveCheck, RotationCheck, Step, Walk,
};
use xpscapes_verifier::sha256::{from_hex, statement_id, to_hex};
use xpscapes_verifier::sshsig::{
    read_public_key, verify_signature, SshSigPolicy, SshSigResult, MLDSA44_ED25519,
    XPSCAPES_APPLICATION,
};

fn resolve_repo_root() -> PathBuf {
    env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../.."))
}

fn verify_closure_suite(root: &Path) -> Result<(usize, usize), String> {
    let path = root.join("packages/scape-core/conformance/closure/vectors.json");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let (vectors, relations) = parse_conformance_suite(&text)?;

    let mut by_name = BTreeMap::new();
    for vector in &vectors {
        let faults = independent_faults(vector);
        if !faults.is_empty() {
            return Err(format!(
                "closure vector '{}': {}",
                vector.name,
                faults.join("; ")
            ));
        }
        let raw = from_hex(&vector.bytes_hex)?;
        let rec = verify_closure2_bytes(&raw).map_err(|f| f.join("; "))?;
        if rec.encode_bytes().map_err(|e| e.to_string())? != raw
            || rec.compute_id().map_err(|e| e.to_string())? != vector.closure2
        {
            return Err(format!(
                "closure vector '{}': round-trip mismatch",
                vector.name
            ));
        }
        by_name.insert(vector.name.as_str(), vector);
    }

    for rel in &relations {
        let a = by_name
            .get(rel.a.as_str())
            .ok_or_else(|| format!("missing vector {}", rel.a))?;
        let b = by_name
            .get(rel.b.as_str())
            .ok_or_else(|| format!("missing vector {}", rel.b))?;
        if (a.closure2 == b.closure2) != rel.closure2_equal {
            return Err(format!("closure relation ({}, {}) mismatch", rel.a, rel.b));
        }
    }
    Ok((vectors.len(), relations.len()))
}

fn verify_pal_suites(root: &Path) -> Result<(usize, usize), String> {
    let conf_path = root.join("packages/scape-core/test-vectors/conformance-v1.json");
    let conf_text =
        fs::read_to_string(&conf_path).map_err(|e| format!("{}: {e}", conf_path.display()))?;
    let conf_val = parse_json(&conf_text)?;
    let conf_arr = conf_val.as_array().ok_or("conformance-v1.json not array")?;
    for item in conf_arr {
        let name = item
            .get("name")
            .and_then(JsonValue::as_str)
            .ok_or("missing name")?;
        let input = item
            .get("input")
            .and_then(JsonValue::as_str)
            .ok_or("missing input")?;
        if name.starts_with("n_") {
            if parse(input).is_ok() {
                return Err(format!("Pal negative vector '{name}' unexpectedly parsed"));
            }
        } else {
            let ast = parse(input).map_err(|e| format!("Pal vector '{name}': {e}"))?;
            let printed = canonical_form(input).map_err(|e| format!("Pal print '{name}': {e}"))?;
            let reparsed = parse(&printed).map_err(|e| format!("Pal reparse '{name}': {e}"))?;
            if ast != reparsed {
                return Err(format!("Pal vector '{name}' print/parse mismatch"));
            }
        }
    }

    let corpus_path = root.join("packages/scape-core/test-vectors/pal-corpus-v1.json");
    let corpus_text =
        fs::read_to_string(&corpus_path).map_err(|e| format!("{}: {e}", corpus_path.display()))?;
    let corpus_val = parse_json(&corpus_text)?;
    let blobs = corpus_val
        .get("blobs")
        .and_then(JsonValue::as_object)
        .ok_or("pal-corpus-v1.json missing 'blobs'")?;
    for (hash, blob_val) in blobs {
        let src = blob_val
            .as_str()
            .ok_or_else(|| format!("blob {hash} not string"))?;
        let ast = parse(src).map_err(|e| format!("corpus blob {hash}: {e}"))?;
        let printed = canonical_form(src).map_err(|e| format!("corpus print {hash}: {e}"))?;
        let reparsed = parse(&printed).map_err(|e| format!("corpus reparse {hash}: {e}"))?;
        if ast != reparsed {
            return Err(format!("corpus blob {hash} round-trip mismatch"));
        }
    }

    Ok((conf_arr.len(), blobs.len()))
}

fn verify_release_policy_suite(root: &Path) -> Result<usize, String> {
    let path = root.join("packages/protocol/test-vectors/release-policy-v1.json");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let doc = parse_json(&text)?;
    let mut checks = 0usize;

    let policies = doc
        .get("policies")
        .and_then(JsonValue::as_array)
        .ok_or("missing policies")?;
    let mut policies_by_name: BTreeMap<String, OwnerPolicy> = BTreeMap::new();
    for item in policies {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let content_json = item.get("content").unwrap();
        let expected_hex = item.get("record").and_then(JsonValue::as_str).unwrap();
        let expected_id = item.get("id").and_then(JsonValue::as_str).unwrap();

        let content =
            parse_policy_content_json(content_json).map_err(|e| format!("policy '{name}': {e}"))?;
        let encoded = policy_record(&content).map_err(|e| e.to_string())?;
        if to_hex(&encoded) != expected_hex {
            return Err(format!("policy '{name}': record hex mismatch"));
        }
        let computed_id = policy_id(&content).map_err(|e| e.to_string())?;
        if computed_id != expected_id {
            return Err(format!("policy '{name}': policy1 ID mismatch"));
        }
        let decoded = decode_policy_record(&encoded)?;
        if decoded != content {
            return Err(format!("policy '{name}': decoded content mismatch"));
        }
        policies_by_name.insert(
            name.to_owned(),
            OwnerPolicy {
                id: expected_id.to_owned(),
                content,
            },
        );
        checks += 1;
    }

    let problems = doc
        .get("policyProblems")
        .and_then(JsonValue::as_array)
        .ok_or("missing policyProblems")?;
    for item in problems {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let content_json = item.get("content").unwrap();
        let expected_reason = item.get("reason").and_then(JsonValue::as_str).unwrap();
        let got = policy_problem_json(content_json);
        if got.as_deref() != Some(expected_reason) {
            return Err(format!(
                "policyProblem '{name}': expected {:?}, got {:?}",
                expected_reason, got
            ));
        }
        checks += 1;
    }

    let releases = doc
        .get("releases")
        .and_then(JsonValue::as_array)
        .ok_or("missing releases")?;
    let mut release_bytes_by_name: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    for item in releases {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let fields = item.get("fields").unwrap();
        let expected_hex = item.get("record").and_then(JsonValue::as_str).unwrap();
        let expected_id = item.get("id").and_then(JsonValue::as_str).unwrap();

        let rel = parse_release_json(fields).map_err(|e| format!("release '{name}': {e}"))?;
        let encoded = encode_release(&rel).map_err(|e| e.to_string())?;
        if to_hex(&encoded) != expected_hex {
            return Err(format!("release '{name}': record hex mismatch"));
        }
        if statement_id(&encoded) != expected_id {
            return Err(format!("release '{name}': stmt1 ID mismatch"));
        }
        let decoded = decode_release(&encoded).map_err(|e| format!("release '{name}': {e}"))?;
        if decoded != rel {
            return Err(format!("release '{name}': decoded struct mismatch"));
        }
        release_bytes_by_name.insert(name.to_owned(), encoded);
        checks += 1;
    }

    let refused = doc
        .get("refusedReleases")
        .and_then(JsonValue::as_array)
        .ok_or("missing refusedReleases")?;
    for item in refused {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let rec_hex = item.get("record").and_then(JsonValue::as_str).unwrap();
        let expected_reason = item.get("reason").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(rec_hex)?;
        match decode_release(&raw) {
            Ok(_) => return Err(format!("refusedRelease '{name}' unexpectedly passed")),
            Err(err) if err != expected_reason => {
                return Err(format!(
                    "refusedRelease '{name}': expected '{expected_reason}', got '{err}'"
                ));
            }
            Err(_) => {}
        }
        checks += 1;
    }

    let freshness = doc.get("freshness").ok_or("missing freshness")?;
    let f_records = freshness
        .get("records")
        .and_then(JsonValue::as_object)
        .ok_or("missing freshness.records")?;
    let mut parsed_f_records = BTreeMap::new();
    for (name, obj) in f_records {
        let raw = from_hex(obj.get("record").and_then(JsonValue::as_str).unwrap())?;
        let expected_id = obj.get("id").and_then(JsonValue::as_str).unwrap();
        if statement_id(&raw) != expected_id {
            return Err(format!("freshness record '{name}': ID mismatch"));
        }
        let rel = decode_release(&raw)?;
        parsed_f_records.insert(name.as_str(), (expected_id.to_owned(), rel));
        checks += 1;
    }
    let f_cases = freshness
        .get("cases")
        .and_then(JsonValue::as_array)
        .ok_or("missing freshness.cases")?;
    for case in f_cases {
        let name = case.get("name").and_then(JsonValue::as_str).unwrap();
        let rel_name = case.get("release").and_then(JsonValue::as_str).unwrap();
        let expected = case.get("freshness").and_then(JsonValue::as_str).unwrap();
        let cp = reader_vectors::checkpoint(case)?;
        let (id, rel) = &parsed_f_records[rel_name];
        let (got, _) = evaluate_freshness(id, rel, cp.as_ref());
        if got.as_str() != expected {
            return Err(format!(
                "freshness case '{name}': expected {expected}, got {}",
                got.as_str()
            ));
        }
        checks += 1;
    }

    checks += reader_vectors::check_cases(&doc, &policies_by_name, &release_bytes_by_name)?;

    let key_order = doc.get("keyOrder").ok_or("missing keyOrder")?;
    for item in key_order
        .get("records")
        .and_then(JsonValue::as_array)
        .ok_or("missing keyOrder.records")?
    {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(item.get("record").and_then(JsonValue::as_str).unwrap())?;
        let expected_id = item.get("id").and_then(JsonValue::as_str).unwrap();
        let expected_keys: Vec<String> = item
            .get("keysInOrder")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let (keys, id) =
            verify_key_order_record(&raw).map_err(|e| format!("keyOrder '{name}': {e}"))?;
        if keys != expected_keys || id != expected_id {
            return Err(format!("keyOrder '{name}': keys/ID mismatch"));
        }
        checks += 1;
    }
    for item in key_order
        .get("refused")
        .and_then(JsonValue::as_array)
        .ok_or("missing keyOrder.refused")?
    {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(item.get("record").and_then(JsonValue::as_str).unwrap())?;
        let val = decode_canonical(&raw).map_err(|e| e.to_string())?;
        if read_canonical_record(&val, Some("map@1")).is_ok() {
            return Err(format!("keyOrder refused '{name}' unexpectedly passed"));
        }
        checks += 1;
    }

    Ok(checks)
}

fn verify_kept_chain_suite(root: &Path) -> Result<usize, String> {
    let path = root.join("packages/protocol/test-vectors/kept-chain-v1.json");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let doc = parse_json(&text)?;
    let mut checks = 0usize;

    let expected_person = doc.get("person").and_then(JsonValue::as_str).unwrap();
    let project = doc.get("project").and_then(JsonValue::as_str).unwrap();
    let branch = doc.get("branch").and_then(JsonValue::as_str).unwrap();

    let signed_entries = reader_vectors::log_entries(&doc, "keylog")?;
    let log_state = verify_log(&signed_entries)?;
    if log_state.person != expected_person {
        return Err("kept-chain: keylog person ID mismatch".into());
    }
    checks += signed_entries.len();

    let policy_obj = doc.get("policy").unwrap();
    let pol_id = policy_obj.get("id").and_then(JsonValue::as_str).unwrap();
    let pol_content_json = JsonValue::Object(
        policy_obj
            .as_object()
            .unwrap()
            .iter()
            .filter(|(k, _)| k != "id")
            .cloned()
            .collect(),
    );
    let pol_content = parse_policy_content_json(&pol_content_json)?;
    if policy_id(&pol_content).map_err(|e| e.to_string())? != pol_id {
        return Err("kept-chain: policy ID mismatch".into());
    }
    let owner_policy = OwnerPolicy {
        id: pol_id.to_owned(),
        content: pol_content,
    };
    checks += 1;

    let mut releases_by_name: BTreeMap<String, (Vec<u8>, String, Vec<ReleaseSignature>)> =
        BTreeMap::new();
    for r in doc.get("releases").and_then(JsonValue::as_array).unwrap() {
        let name = r.get("name").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(r.get("record").and_then(JsonValue::as_str).unwrap())?;
        let expected_id = r.get("id").and_then(JsonValue::as_str).unwrap();
        let _decoded = decode_release(&raw)?;
        if statement_id(&raw) != expected_id {
            return Err(format!("kept-chain release '{name}': stmt1 ID mismatch"));
        }
        let sigs: Vec<ReleaseSignature> = r
            .get("signatures")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|s| ReleaseSignature {
                person: s
                    .get("person")
                    .and_then(JsonValue::as_str)
                    .unwrap()
                    .to_owned(),
                key: s.get("key").and_then(JsonValue::as_str).unwrap().to_owned(),
                signature: s
                    .get("signature")
                    .and_then(JsonValue::as_str)
                    .unwrap()
                    .to_owned(),
            })
            .collect();
        releases_by_name.insert(name.to_owned(), (raw, expected_id.to_owned(), sigs));
        checks += 1;
    }

    let mut logs = BTreeMap::new();
    logs.insert(log_state.person.clone(), log_state);

    for case in doc.get("cases").and_then(JsonValue::as_array).unwrap() {
        let name = case.get("name").and_then(JsonValue::as_str).unwrap();
        let rel_name = case.get("release").and_then(JsonValue::as_str).unwrap();
        let expected_status = case.get("status").and_then(JsonValue::as_str).unwrap();
        let (raw, expected_id, sigs) = &releases_by_name[rel_name];
        let later_vecs: Option<Vec<&[u8]>> = case.get("later").map(|v| {
            v.as_array()
                .unwrap()
                .iter()
                .map(|n| releases_by_name[n.as_str().unwrap()].0.as_slice())
                .collect()
        });
        let result = verify_release(raw, sigs, &logs, &owner_policy, None, later_vecs.as_deref());
        if result.status != expected_status || result.id.as_deref() != Some(expected_id.as_str()) {
            return Err(format!(
                "kept-chain case '{name}': expected {expected_status}, got {:?}",
                result
            ));
        }
        checks += 1;
    }

    for ca in doc.get("chainAfter").and_then(JsonValue::as_array).unwrap() {
        let name = ca.get("name").and_then(JsonValue::as_str).unwrap();
        let rel_name = ca.get("release").and_then(JsonValue::as_str).unwrap();
        let seq = ca.get("sequence").and_then(JsonValue::as_f64).unwrap() as i64;
        let later: Vec<&[u8]> = ca
            .get("later")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|n| releases_by_name[n.as_str().unwrap()].0.as_slice())
            .collect();
        let expected: BTreeSet<String> = ca
            .get("follows")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|n| releases_by_name[n.as_str().unwrap()].1.clone())
            .collect();
        let got = chain_after(&releases_by_name[rel_name].1, project, branch, seq, &later);
        if got != expected {
            return Err(format!(
                "kept-chain chainAfter '{name}': expected {expected:?}, got {got:?}"
            ));
        }
        checks += 1;
    }

    Ok(checks)
}

fn verify_sshsig_suite(root: &Path) -> Result<(usize, usize), String> {
    let path = root.join("packages/protocol/test-vectors/sshsig-v1.json");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let doc = parse_json(&text)?;
    let vectors = doc.get("vectors").and_then(JsonValue::as_array).unwrap();

    for v in vectors {
        let name = v.get("name").and_then(JsonValue::as_str).unwrap();
        let pk_line = v.get("publicKey").and_then(JsonValue::as_str).unwrap();
        let ns = v.get("namespace").and_then(JsonValue::as_str).unwrap();
        let msg = decode_base64(v.get("message").and_then(JsonValue::as_str).unwrap())?;
        let sig = v.get("signature").and_then(JsonValue::as_str).unwrap();
        let pk = read_public_key(pk_line)?;

        let default_policy = SshSigPolicy::xpscapes(ns, pk.blob.clone());
        let res = verify_signature(sig, &msg, &default_policy);

        if name == "ed25519: good" || name.ends_with("touch and PIN") {
            if !matches!(res, SshSigResult::Valid { .. }) {
                return Err(format!("sshsig '{name}': expected Valid, got {res:?}"));
            }
        } else if name == "mldsa44-ed25519: good" {
            if pk.key_type != MLDSA44_ED25519 || !matches!(res, SshSigResult::Valid { .. }) {
                return Err(format!(
                    "sshsig '{name}': expected both halves valid, got {res:?}"
                ));
            }
        } else if name.ends_with("touch only") {
            if !matches!(res, SshSigResult::Invalid(_)) {
                return Err(format!("sshsig '{name}': expected Invalid under UV=true"));
            }
            let relaxed = SshSigPolicy {
                verified: false,
                ..default_policy
            };
            if !matches!(
                verify_signature(sig, &msg, &relaxed),
                SshSigResult::Valid { .. }
            ) {
                return Err(format!("sshsig '{name}': expected Valid under UV=false"));
            }
        } else if name.ends_with("no touch") {
            if !matches!(res, SshSigResult::Invalid(_)) {
                return Err(format!("sshsig '{name}': expected Invalid under UP=true"));
            }
            let relaxed = SshSigPolicy {
                present: false,
                verified: false,
                ..default_policy
            };
            if !matches!(
                verify_signature(sig, &msg, &relaxed),
                SshSigResult::Valid { .. }
            ) {
                return Err(format!("sshsig '{name}': expected Valid under UP=false"));
            }
        } else if name.ends_with("another application") {
            if !matches!(res, SshSigResult::Invalid(_)) {
                return Err(format!(
                    "sshsig '{name}': expected Invalid for {XPSCAPES_APPLICATION}"
                ));
            }
            let explicit = SshSigPolicy {
                application: "ssh:elsewhere".to_owned(),
                ..default_policy
            };
            if !matches!(
                verify_signature(sig, &msg, &explicit),
                SshSigResult::Valid { .. }
            ) {
                return Err(format!(
                    "sshsig '{name}': expected Valid under explicit application ssh:elsewhere"
                ));
            }
        }
    }

    Ok((vectors.len(), reader_vectors::check_signature_forms(&doc)?))
}

fn verify_scope_walk_suite(root: &Path) -> Result<usize, String> {
    let text = fs::read_to_string(root.join("packages/protocol/test-vectors/scope-walk-v1.json"))
        .map_err(|e| e.to_string())?;
    reader_vectors::check_scope_walks(&parse_json(&text)?)
}

fn verify_scope_suite(root: &Path) -> Result<(usize, usize, usize, usize, usize), String> {
    let text = fs::read_to_string(root.join("packages/protocol/test-vectors/scope-v1.json"))
        .map_err(|e| e.to_string())?;
    reader_vectors::check_scope(&parse_json(&text)?)
}

fn verify_signed_releases(root: &Path) -> Result<usize, String> {
    let text =
        fs::read_to_string(root.join("packages/protocol/test-vectors/release-signed-v1.json"))
            .map_err(|e| e.to_string())?;
    reader_vectors::check_signed_releases(&parse_json(&text)?)
}

fn json_eq_unordered(a: &JsonValue, b: &JsonValue) -> bool {
    match (a, b) {
        (JsonValue::Null, JsonValue::Null) => true,
        (JsonValue::Bool(x), JsonValue::Bool(y)) => x == y,
        (JsonValue::Number(x), JsonValue::Number(y)) => x == y,
        (JsonValue::String(x), JsonValue::String(y)) => x == y,
        (JsonValue::Array(xs), JsonValue::Array(ys)) => {
            xs.len() == ys.len()
                && xs
                    .iter()
                    .zip(ys.iter())
                    .all(|(x, y)| json_eq_unordered(x, y))
        }
        (JsonValue::Object(xs), JsonValue::Object(ys)) => {
            if xs.len() != ys.len() {
                return false;
            }
            let xm: BTreeMap<&str, &JsonValue> = xs.iter().map(|(k, v)| (k.as_str(), v)).collect();
            let ym: BTreeMap<&str, &JsonValue> = ys.iter().map(|(k, v)| (k.as_str(), v)).collect();
            xm.len() == ym.len()
                && xm
                    .iter()
                    .all(|(k, xv)| ym.get(k).is_some_and(|yv| json_eq_unordered(xv, yv)))
        }
        _ => false,
    }
}

fn policy_content_to_json(c: &PolicyContent) -> Vec<(String, JsonValue)> {
    let mut fields = vec![
        (
            "owners".into(),
            JsonValue::Array(
                c.owners
                    .iter()
                    .map(|s| JsonValue::String(s.clone()))
                    .collect(),
            ),
        ),
        ("threshold".into(), JsonValue::Number(c.threshold as f64)),
    ];
    if let Some(head) = &c.head_signers {
        fields.push((
            "headSigners".into(),
            JsonValue::Object(vec![
                (
                    "owners".into(),
                    JsonValue::Array(head.owners.iter().cloned().map(JsonValue::String).collect()),
                ),
                ("threshold".into(), JsonValue::Number(head.threshold as f64)),
            ]),
        ));
    }
    if let Some(v) = c.version {
        fields.push(("version".into(), JsonValue::Number(v as f64)));
    }
    if let Some(ch) = &c.chain {
        fields.push(("chain".into(), JsonValue::String(ch.clone())));
    }
    if let Some(s) = &c.required_suites {
        fields.push((
            "requiredSuites".into(),
            JsonValue::Array(s.iter().map(|x| JsonValue::String(x.clone())).collect()),
        ));
    }
    if let Some(b) = c.require_attested {
        fields.push(("requireAttested".into(), JsonValue::Bool(b)));
    }
    if let Some(b) = c.require_source_tree {
        fields.push(("requireSourceTree".into(), JsonValue::Bool(b)));
    }
    if let Some(b) = c.forbid_guardians {
        fields.push(("forbidGuardians".into(), JsonValue::Bool(b)));
    }
    fields
}

fn owner_policy_to_json(p: &OwnerPolicy) -> JsonValue {
    let mut fields = vec![("id".into(), JsonValue::String(p.id.clone()))];
    fields.extend(policy_content_to_json(&p.content));
    JsonValue::Object(fields)
}

fn step_to_json(st: &Step) -> JsonValue {
    let cut_json = match &st.cut {
        None => JsonValue::Null,
        Some(c) => JsonValue::Object(vec![
            (
                "effectiveAfter".into(),
                match &c.effective_after {
                    Some(s) => JsonValue::String(s.clone()),
                    None => JsonValue::Null,
                },
            ),
            ("from".into(), JsonValue::Number(c.from as f64)),
        ]),
    };
    JsonValue::Object(vec![
        ("version".into(), JsonValue::Number(st.version as f64)),
        ("policy".into(), owner_policy_to_json(&st.policy)),
        (
            "rotation".into(),
            match &st.rotation {
                Some(r) => JsonValue::String(r.clone()),
                None => JsonValue::Null,
            },
        ),
        ("cut".into(), cut_json),
        (
            "warnings".into(),
            JsonValue::Array(
                st.warnings
                    .iter()
                    .map(|w| JsonValue::String(w.clone()))
                    .collect(),
            ),
        ),
    ])
}

fn need_to_json(n: &Need) -> JsonValue {
    let root_ref = |root: &xpscapes_verifier::scope::RootRef| {
        JsonValue::Object(vec![
            ("project".into(), JsonValue::String(root.project.clone())),
            ("branch".into(), JsonValue::String(root.branch.clone())),
            ("chain".into(), JsonValue::String(root.chain.clone())),
        ])
    };
    match n {
        Need::Head { root } => JsonValue::Object(vec![
            ("kind".into(), JsonValue::String("head".into())),
            ("root".into(), root_ref(root)),
        ]),
        Need::Grant {
            root,
            project,
            branch,
            after,
        } => JsonValue::Object(vec![
            ("kind".into(), JsonValue::String("grant".into())),
            ("root".into(), root_ref(root)),
            ("project".into(), JsonValue::String(project.clone())),
            ("branch".into(), JsonValue::String(branch.clone())),
            (
                "after".into(),
                after.clone().map_or(JsonValue::Null, JsonValue::String),
            ),
        ]),
        Need::Keylog { person, after } => {
            let mut fields = vec![
                ("kind".into(), JsonValue::String("keylog".into())),
                ("person".into(), JsonValue::String(person.clone())),
            ];
            if let Some(a) = after {
                fields.push(("after".into(), JsonValue::String(a.clone())));
            }
            JsonValue::Object(fields)
        }
        Need::Change { version } => JsonValue::Object(vec![
            ("kind".into(), JsonValue::String("change".into())),
            ("version".into(), JsonValue::Number(*version as f64)),
        ]),
        Need::Record { id } => JsonValue::Object(vec![
            ("kind".into(), JsonValue::String("record".into())),
            ("id".into(), JsonValue::String(id.clone())),
        ]),
    }
}

fn candidate_to_json(c: &Candidate) -> JsonValue {
    JsonValue::Object(vec![
        ("id".into(), JsonValue::String(c.id.clone())),
        ("version".into(), JsonValue::Number(c.version as f64)),
        ("from".into(), JsonValue::Number(c.from as f64)),
    ])
}

fn walk_to_json(walk: &Walk) -> JsonValue {
    match walk {
        Walk::Valid {
            steps,
            pending,
            candidates,
        } => JsonValue::Object(vec![
            ("status".into(), JsonValue::String("valid".into())),
            (
                "steps".into(),
                JsonValue::Array(steps.iter().map(step_to_json).collect()),
            ),
            (
                "pending".into(),
                JsonValue::Array(pending.iter().map(need_to_json).collect()),
            ),
            (
                "candidates".into(),
                JsonValue::Array(candidates.iter().map(candidate_to_json).collect()),
            ),
        ]),
        Walk::Conflict {
            version,
            ids,
            reason,
        } => JsonValue::Object(vec![
            ("status".into(), JsonValue::String("conflict".into())),
            ("version".into(), JsonValue::Number(*version as f64)),
            (
                "ids".into(),
                JsonValue::Array(ids.iter().map(|s| JsonValue::String(s.clone())).collect()),
            ),
            ("reason".into(), JsonValue::String(reason.clone())),
        ]),
        Walk::CannotVerify {
            reason,
            need,
            reset,
        } => {
            let mut fields = vec![
                ("status".into(), JsonValue::String("cannot-verify".into())),
                ("reason".into(), JsonValue::String(reason.clone())),
                (
                    "need".into(),
                    JsonValue::Array(need.iter().map(need_to_json).collect()),
                ),
            ];
            if let Some(r) = reset {
                let rj = match r {
                    None => JsonValue::Null,
                    Some(cp) => JsonValue::Object(vec![
                        ("id".into(), JsonValue::String(cp.id.clone())),
                        ("sequence".into(), JsonValue::Number(cp.sequence as f64)),
                        (
                            "rotation".into(),
                            match &cp.rotation {
                                Some(rot) => JsonValue::String(rot.clone()),
                                None => JsonValue::Null,
                            },
                        ),
                        (
                            "segment".into(),
                            cp.segment
                                .clone()
                                .map_or(JsonValue::Null, JsonValue::String),
                        ),
                    ]),
                };
                fields.push(("reset".into(), rj));
            }
            JsonValue::Object(fields)
        }
        Walk::Invalid { reason } => JsonValue::Object(vec![
            ("status".into(), JsonValue::String("invalid".into())),
            ("reason".into(), JsonValue::String(reason.clone())),
        ]),
    }
}

fn rotation_record_to_json(r: &PolicyRotation) -> JsonValue {
    JsonValue::Object(vec![
        ("v".into(), JsonValue::Number(r.v as f64)),
        ("kind".into(), JsonValue::String(r.kind.clone())),
        ("project".into(), JsonValue::String(r.project.clone())),
        ("branch".into(), JsonValue::String(r.branch.clone())),
        (
            "effectiveAfter".into(),
            match &r.effective_after {
                Some(s) => JsonValue::String(s.clone()),
                None => JsonValue::Null,
            },
        ),
        ("from".into(), JsonValue::Number(r.from as f64)),
        ("chain".into(), JsonValue::String(r.chain.clone())),
        ("version".into(), JsonValue::Number(r.version as f64)),
        (
            "previousRotation".into(),
            match &r.previous_rotation {
                Some(s) => JsonValue::String(s.clone()),
                None => JsonValue::Null,
            },
        ),
        (
            "previousPolicy".into(),
            JsonValue::String(r.previous_policy.clone()),
        ),
        (
            "next".into(),
            JsonValue::Object(policy_content_to_json(&r.next)),
        ),
        (
            "carryDelegations".into(),
            JsonValue::Array(
                r.carry_delegations
                    .iter()
                    .map(|c| {
                        JsonValue::Object(vec![
                            ("project".into(), JsonValue::String(c.project.clone())),
                            ("branch".into(), JsonValue::String(c.branch.clone())),
                            ("tip".into(), JsonValue::String(c.tip.clone())),
                        ])
                    })
                    .collect(),
            ),
        ),
        (
            "joins".into(),
            JsonValue::Array(
                r.joins
                    .iter()
                    .map(|j| {
                        JsonValue::Object(vec![
                            ("person".into(), JsonValue::String(j.person.clone())),
                            ("keylog".into(), JsonValue::String(j.keylog.clone())),
                            ("key".into(), JsonValue::String(j.key.clone())),
                            ("signature".into(), JsonValue::String(j.signature.clone())),
                        ])
                    })
                    .collect(),
            ),
        ),
    ])
}

fn parse_step_json(v: &JsonValue) -> Result<Step, String> {
    let version = v.get("version").and_then(JsonValue::as_f64).unwrap() as i64;
    let policy = reader_vectors::rotation_policy(v.get("policy").unwrap())?;
    let rotation = v
        .get("rotation")
        .and_then(JsonValue::as_str)
        .map(str::to_owned);
    let cut = match v.get("cut") {
        Some(JsonValue::Null) | None => None,
        Some(c) => Some(Cut {
            effective_after: c
                .get("effectiveAfter")
                .and_then(JsonValue::as_str)
                .map(str::to_owned),
            from: c.get("from").and_then(JsonValue::as_f64).unwrap() as i64,
        }),
    };
    let warnings = v
        .get("warnings")
        .and_then(JsonValue::as_array)
        .unwrap()
        .iter()
        .map(|w| w.as_str().unwrap().to_owned())
        .collect();
    Ok(Step {
        version,
        policy,
        rotation,
        cut,
        warnings,
    })
}

fn verify_policy_rotation_suite(root: &Path) -> Result<(usize, usize, usize, usize), String> {
    let path = root.join("packages/protocol/test-vectors/policy-rotation-v1.json");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let doc = parse_json(&text)?;

    let project = doc.get("project").and_then(JsonValue::as_str).unwrap();
    let branch = doc.get("branch").and_then(JsonValue::as_str).unwrap();

    // 1. Verify all key logs (with anchors support)
    let logs_obj = doc.get("logs").and_then(JsonValue::as_object).unwrap();
    let mut verified_logs: BTreeMap<String, LogState> = BTreeMap::new();
    for (name, val) in logs_obj {
        let expected_person = val.get("person").and_then(JsonValue::as_str).unwrap();
        let entries = reader_vectors::log_entries(val, "entries")?;
        let state = verify_log(&entries).map_err(|err| format!("log '{name}': {err}"))?;
        if state.person != expected_person {
            return Err(format!(
                "log '{name}': person mismatch (expected {expected_person}, got {})",
                state.person
            ));
        }
        verified_logs.insert(name.clone(), state);
    }

    // 2. Verify all rotation & resolve records (IDs, decode, and slot1:)
    let records_obj = doc.get("records").and_then(JsonValue::as_object).unwrap();
    let mut record_bytes: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut record_ids: BTreeMap<String, String> = BTreeMap::new();
    for (name, val) in records_obj {
        let expected_id = val.get("id").and_then(JsonValue::as_str).unwrap();
        let expected_slot = val.get("slot").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(val.get("bytes").and_then(JsonValue::as_str).unwrap())?;
        let computed_id = statement_id(&raw);
        if computed_id != expected_id {
            return Err(format!(
                "record '{name}': stmt1 ID mismatch (expected {expected_id}, got {computed_id})"
            ));
        }
        let computed_slot = match decode_rotation(&raw) {
            Ok(rot) => slot_of_rotation(&rot),
            Err(_) => {
                let res = decode_resolve(&raw)
                    .map_err(|e| format!("record '{name}' failed both rotation & resolve: {e}"))?;
                slot_of_resolve(&res)
            }
        };
        if computed_slot != expected_slot {
            return Err(format!(
                "record '{name}': slot1 mismatch (expected {expected_slot}, got {computed_slot})"
            ));
        }
        record_bytes.insert(name.clone(), raw);
        record_ids.insert(name.clone(), computed_id);
    }

    // 3. Parse policies
    let policies_obj = doc.get("policies").and_then(JsonValue::as_object).unwrap();
    let mut policies: BTreeMap<String, OwnerPolicy> = BTreeMap::new();
    for (name, val) in policies_obj {
        policies.insert(name.clone(), reader_vectors::rotation_policy(val)?);
    }

    // 4. Verify every case (forward & reversed order of offered logs and records!)
    let cases = doc.get("cases").and_then(JsonValue::as_array).unwrap();
    let empty_names: BTreeMap<String, String> = BTreeMap::new();
    for c in cases {
        let name = c.get("name").and_then(JsonValue::as_str).unwrap();
        let input = c.get("input").unwrap();
        let policy_name = input.get("policy").and_then(JsonValue::as_str).unwrap();
        let first = &policies[policy_name];

        let mut trusted: BTreeMap<String, LogState> = BTreeMap::new();
        for t in input.get("trusted").and_then(JsonValue::as_array).unwrap() {
            let log_name = t.as_str().unwrap();
            let state = verified_logs[log_name].clone();
            trusted.insert(state.person.clone(), state);
        }
        let offered: Vec<OfferedLog> = input
            .get("offered")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|o| OfferedLog {
                state: verified_logs[o.get("log").and_then(JsonValue::as_str).unwrap()].clone(),
                source: o
                    .get("source")
                    .and_then(JsonValue::as_str)
                    .unwrap()
                    .to_owned(),
            })
            .collect();
        let mut offered_rev = offered.clone();
        offered_rev.reverse();

        let expected_merge = c.get("mergeLogs").unwrap();
        for (dir, list) in [("forward", &offered), ("reverse", &offered_rev)] {
            let merged = merge_logs(&trusted, list, &empty_names)
                .map_err(|e| format!("case '{name}' mergeLogs ({dir}): {e}"))?;
            let got_merge = JsonValue::Object(vec![
                (
                    "logs".into(),
                    JsonValue::Object(
                        merged
                            .logs
                            .iter()
                            .map(|(p, st)| (p.clone(), JsonValue::String(st.head.clone())))
                            .collect(),
                    ),
                ),
                (
                    "forked".into(),
                    JsonValue::Array(
                        merged
                            .forked
                            .iter()
                            .map(|f| {
                                JsonValue::Object(vec![
                                    ("person".into(), JsonValue::String(f.person.clone())),
                                    ("at".into(), JsonValue::Number(f.at as f64)),
                                    ("kept".into(), JsonValue::Bool(f.kept)),
                                    (
                                        "sources".into(),
                                        JsonValue::Array(
                                            f.sources
                                                .iter()
                                                .map(|s| JsonValue::String(s.clone()))
                                                .collect(),
                                        ),
                                    ),
                                    ("reason".into(), JsonValue::String(f.reason.clone())),
                                ])
                            })
                            .collect(),
                    ),
                ),
            ]);
            if !json_eq_unordered(&got_merge, expected_merge) {
                return Err(format!(
                    "case '{name}' mergeLogs ({dir}) mismatch:\n  expected: {expected_merge:?}\n  got:      {got_merge:?}"
                ));
            }
        }

        let merged = merge_logs(&trusted, &offered, &empty_names)?;
        let rec_names: Vec<&str> = input
            .get("records")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|r| r.as_str().unwrap())
            .collect();
        let rec_slices: Vec<&[u8]> = rec_names
            .iter()
            .map(|rn| record_bytes[*rn].as_slice())
            .collect();
        let mut rec_slices_rev = rec_slices.clone();
        rec_slices_rev.reverse();

        let follow: Vec<String> = input
            .get("follow")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|f| f.as_str().unwrap().to_owned())
            .collect();

        let expected_walk = c.get("followPolicy").unwrap();
        for (dir, recs) in [("forward", &rec_slices), ("reverse", &rec_slices_rev)] {
            let walk = reader_vectors::walk_with_checkpoint(input, |checkpoint| {
                follow_policy(FollowInput {
                    first,
                    records: recs,
                    logs: &merged.logs,
                    project,
                    branch,
                    follow: &follow,
                    trust_follow: None,
                    checkpoint,
                })
            });
            let got_walk = walk_to_json(&walk);
            if !json_eq_unordered(&got_walk, expected_walk) {
                return Err(format!(
                    "case '{name}' followPolicy ({dir}) mismatch:\n  expected: {expected_walk:?}\n  got:      {got_walk:?}"
                ));
            }
        }

        if let Some(chk) = c.get("check") {
            let kind = chk.get("kind").and_then(JsonValue::as_str).unwrap();
            let rec_name = chk.get("record").and_then(JsonValue::as_str).unwrap();
            let before = parse_step_json(chk.get("before").unwrap())?;
            let mut held_changes: BTreeMap<String, PolicyRotation> = BTreeMap::new();
            let mut held_resolves: BTreeMap<String, PolicyResolve> = BTreeMap::new();
            for h in chk.get("held").and_then(JsonValue::as_array).unwrap() {
                let hname = h.as_str().unwrap();
                let hid = record_ids[hname].clone();
                let hbytes = &record_bytes[hname];
                if let Ok(rot) = decode_rotation(hbytes) {
                    held_changes.insert(hid, rot);
                } else if let Ok(res) = decode_resolve(hbytes) {
                    held_resolves.insert(hid, res);
                }
            }
            let expected_ans = chk.get("answer").unwrap();
            let got_ans = if kind == "rotation" {
                match check_rotation(
                    &record_bytes[rec_name],
                    project,
                    branch,
                    &before,
                    &merged.logs,
                    &held_changes,
                    &held_resolves,
                ) {
                    RotationCheck::Valid { id, record, step } => JsonValue::Object(vec![
                        ("status".into(), JsonValue::String("valid".into())),
                        ("id".into(), JsonValue::String(id)),
                        ("record".into(), rotation_record_to_json(&record)),
                        ("step".into(), step_to_json(&step)),
                    ]),
                    RotationCheck::Invalid { reason } => JsonValue::Object(vec![
                        ("status".into(), JsonValue::String("invalid".into())),
                        ("reason".into(), JsonValue::String(reason)),
                    ]),
                    RotationCheck::CannotVerify { reason, need } => JsonValue::Object(vec![
                        ("status".into(), JsonValue::String("cannot-verify".into())),
                        ("reason".into(), JsonValue::String(reason)),
                        (
                            "need".into(),
                            JsonValue::Array(need.iter().map(need_to_json).collect()),
                        ),
                    ]),
                }
            } else {
                match check_resolve(
                    &record_bytes[rec_name],
                    project,
                    branch,
                    &before,
                    &merged.logs,
                    &held_changes,
                    &held_resolves,
                ) {
                    ResolveCheck::Valid {
                        id,
                        version,
                        keep,
                        drop,
                    } => JsonValue::Object(vec![
                        ("status".into(), JsonValue::String("valid".into())),
                        ("id".into(), JsonValue::String(id)),
                        ("version".into(), JsonValue::Number(version as f64)),
                        (
                            "keep".into(),
                            match keep {
                                Some(k) => JsonValue::String(k),
                                None => JsonValue::Null,
                            },
                        ),
                        (
                            "drop".into(),
                            JsonValue::Array(drop.into_iter().map(JsonValue::String).collect()),
                        ),
                    ]),
                    ResolveCheck::Invalid { reason } => JsonValue::Object(vec![
                        ("status".into(), JsonValue::String("invalid".into())),
                        ("reason".into(), JsonValue::String(reason)),
                    ]),
                    ResolveCheck::CannotVerify { reason, need } => JsonValue::Object(vec![
                        ("status".into(), JsonValue::String("cannot-verify".into())),
                        ("reason".into(), JsonValue::String(reason)),
                        (
                            "need".into(),
                            JsonValue::Array(need.iter().map(need_to_json).collect()),
                        ),
                    ]),
                }
            };
            if !json_eq_unordered(&got_ans, expected_ans) {
                return Err(format!(
                    "case '{name}' check({kind}) mismatch:\n  expected: {expected_ans:?}\n  got:      {got_ans:?}"
                ));
            }
        }
    }

    let refused = reader_vectors::check_refused_logs(&doc)?;
    Ok((
        verified_logs.len(),
        record_bytes.len(),
        cases.len(),
        refused,
    ))
}

fn main() -> ExitCode {
    let root = resolve_repo_root();
    let started = Instant::now();

    let closure = match verify_closure_suite(&root) {
        Ok(counts) => counts,
        Err(err) => {
            eprintln!("FAIL closure suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let pal = match verify_pal_suites(&root) {
        Ok(counts) => counts,
        Err(err) => {
            eprintln!("FAIL Pal Language 2 suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let rp = match verify_release_policy_suite(&root) {
        Ok(count) => count,
        Err(err) => {
            eprintln!("FAIL release-policy-v1 suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let kc = match verify_kept_chain_suite(&root) {
        Ok(count) => count,
        Err(err) => {
            eprintln!("FAIL kept-chain-v1 suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let signed = match verify_signed_releases(&root) {
        Ok(count) => count,
        Err(err) => {
            eprintln!("FAIL release-signed-v1 suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let sig = match verify_sshsig_suite(&root) {
        Ok(count) => count,
        Err(err) => {
            eprintln!("FAIL sshsig-v1 suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let scope = match verify_scope_suite(&root) {
        Ok(counts) => counts,
        Err(err) => {
            eprintln!("FAIL scope-v1 suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let walks = match verify_scope_walk_suite(&root) {
        Ok(n) => n,
        Err(err) => {
            eprintln!("FAIL scope-walk-v1 suite: {err}");
            return ExitCode::FAILURE;
        }
    };
    let pr = match verify_policy_rotation_suite(&root) {
        Ok(counts) => counts,
        Err(err) => {
            eprintln!("FAIL policy-rotation-v1 suite: {err}");
            return ExitCode::FAILURE;
        }
    };

    if let Err(err) = tree_vectors::run(&root) {
        eprintln!("FAIL tree1-v1 suite: {err}");
        return ExitCode::FAILURE;
    }
    let (pq, web) = match signature_vectors::run(&root) {
        Ok(count) => count,
        Err(why) => {
            eprintln!("FAIL signature examples: {why}");
            return ExitCode::FAILURE;
        }
    };
    let [valid, unrecognized, invalid] = match attestation_vectors::run(&root) {
        Ok(counts) => counts,
        Err(why) => {
            eprintln!("FAIL attestation-v1: {why}");
            return ExitCode::FAILURE;
        }
    };
    let guardians = match guardian_vectors::run(&root) {
        Ok(n) => n,
        Err(why) => {
            eprintln!("FAIL guardian-rotation-v1: {why}");
            return ExitCode::FAILURE;
        }
    };
    let suites = match suite_vectors::run(&root) {
        Ok(count) => count,
        Err(why) => {
            eprintln!("FAIL suites-v1: {why}");
            return ExitCode::FAILURE;
        }
    };
    let elapsed_us = started.elapsed().as_micros();
    println!(
        "PASS closure2 ({} vectors, {} relations) | pal-v2 ({} conformance, {} corpus blobs) | release-policy-v1 ({} checks) | kept-chain-v1 ({} checks) | release-signed-v1 ({} checks) | sshsig-v1 ({} vectors, {} refusal checks) | policy-rotation-v1 ({} logs, {} records, {} cases, {} refused logs) | scope-v1 ({} folders, {} roles, {} checkpoint moves, {} registry deadlines, {} record forms) | scope-walk-v1 ({} cases) | suites-v1 ({suites} cases) | guardian-rotation-v1 ({guardians} cases) | sshsig-pq-v1 ({pq} cases) | sshsig-webauthn-v1 ({web} cases) | attestation-v1 ({valid} valid, {unrecognized} unknown roots, {invalid} invalid) in {} us",
        closure.0, closure.1, pal.0, pal.1, rp, kc, signed, sig.0, sig.1, pr.0, pr.1, pr.2, pr.3, scope.0, scope.1, scope.2, scope.3, scope.4, walks, elapsed_us
    );
    ExitCode::SUCCESS
}
