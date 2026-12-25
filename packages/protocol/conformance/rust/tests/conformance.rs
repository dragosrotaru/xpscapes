//! Integration tests for the public XP Scapes examples
//! in pure zero-dependency Rust (`std` only):
//! - `packages/scape-core/conformance/closure/vectors.json` (`closure2:`, Pal Language 2, strict lowercase extensions)
//! - `packages/scape-core/test-vectors/conformance-v1.json` (Pal Language 2 parser vectors)
//! - `packages/scape-core/test-vectors/pal-corpus-v1.json` (386 real Scape `.pal` blobs across 15 branches)
//! - `packages/protocol/test-vectors/release-policy-v1.json` (policies, policyProblems, releases, refusedReleases, freshness, policyVersions, UTF-8 keyOrder)
//! - `packages/protocol/test-vectors/scope-walk-v1.json` (signed grant walks, heads, scope releases and refusals)
//! - `packages/protocol/test-vectors/scope-v1.json` (folders, roles, checkpoints, registry deadlines and record forms)
//! - `packages/protocol/test-vectors/policy-rotation-v1.json` (ownership changes and conflicts)
//! - `packages/protocol/test-vectors/release-signed-v1.json` (multi-owner approvals and reader decisions)
//! - `packages/protocol/test-vectors/kept-chain-v1.json` (keylog + SHA-384 commitment + SK-Ed25519 SSHSIG + kept-chain cases + `chain_after`)
//! - `packages/protocol/test-vectors/sshsig-v1.json` (`sha512`-only, `ssh:xpscapes` application, UP/UV/counter, Ed25519 + SK-Ed25519 + SK-P256 + ML-DSA-44 hybrid)

#[path = "../src/guardian_vectors.rs"]
mod guardian_vectors;

#[test]
fn shared_guardian_recovery_and_merge_examples() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    guardian_vectors::run(&root).unwrap();
}

#[path = "../src/signature_vectors.rs"]
mod signature_vectors;

#[test]
fn post_quantum_and_browser_signatures() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    signature_vectors::run(&root).unwrap();
}

#[path = "../src/reader_vectors.rs"]
mod reader_vectors;
#[path = "../src/suite_vectors.rs"]
mod suite_vectors;

#[test]
fn signature_suite_registry_matches_the_shared_examples() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    assert!(suite_vectors::run(&root).unwrap() >= 100);
}

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use xpscapes_verifier::closure2::{
    independent_faults, verify_closure2_bytes, ClosureFileEntry, ClosureRecord,
    ConformanceRelation, ConformanceVector, VectorFile,
};
use xpscapes_verifier::codec::{decode_base64, parse_conformance_suite, parse_json, JsonValue};
use xpscapes_verifier::csexp1::{
    c_record, decode_canonical, encode_canonical, read_canonical_record, CanonicalValue,
};
use xpscapes_verifier::pal::{canonical_form, parse, PalAst};
use xpscapes_verifier::release_policy::{
    chain_after, decode_policy_record, decode_release, encode_release, evaluate_freshness,
    merge_logs, parse_policy_content_json, parse_release_json, policy_id, policy_problem_json,
    policy_record, verify_key_order_record, verify_log, verify_release, LogState, OfferedLog,
    OwnerPolicy, ReleaseSignature, SignedKeylogEntry,
};
use xpscapes_verifier::rotation::{
    decode_resolve, decode_rotation, encode_resolve, encode_rotation, follow_policy,
    slot_of_resolve, slot_of_rotation, FollowInput, Walk,
};
use xpscapes_verifier::sha256::{
    closure2_id, domain_sha256, from_hex, keylog_id, raw_blob_id, statement_id, to_hex,
};
use xpscapes_verifier::sshsig::{
    armor_signature, fingerprint, read_public_key, verify_signature, SshSigPolicy, SshSigResult,
    XPSCAPES_APPLICATION,
};

fn repo_file(rel: &str) -> PathBuf {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .join(rel);
    assert!(path.is_file(), "Expected repo vector file at {rel}");
    path
}

fn load_closure_suite() -> (Vec<ConformanceVector>, Vec<ConformanceRelation>) {
    let text = fs::read_to_string(repo_file(
        "packages/scape-core/conformance/closure/vectors.json",
    ))
    .expect("read closure vectors.json");
    parse_conformance_suite(&text).expect("parse closure vectors.json")
}

// ============================================================================
// 1. Closure v2 & Pal Language 2 Conformance
// ============================================================================

#[test]
fn verifies_and_recomputes_all_closure2_conformance_vectors() {
    let (vectors, relations) = load_closure_suite();
    assert_eq!(vectors.len(), 15, "Expected 15 closure2 vectors");
    assert_eq!(relations.len(), 6, "Expected 6 closure2 relations");

    for vector in &vectors {
        let faults = independent_faults(vector);
        assert!(
            faults.is_empty(),
            "Vector '{}' failed independent verification: {:?}",
            vector.name,
            faults
        );

        let raw_bytes = from_hex(&vector.bytes_hex).expect("valid hex bytes");
        let record = verify_closure2_bytes(&raw_bytes)
            .unwrap_or_else(|e| panic!("Vector '{}' record check failed: {e:?}", vector.name));

        assert_eq!(record.v, 2, "{}: v must be 2", vector.name);
        assert_eq!(record.rules, 1, "{}: rules must be 1", vector.name);
        assert_eq!(
            record.language, 2,
            "{}: language must strictly be 2",
            vector.name
        );
        assert_eq!(
            record.root, vector.entry,
            "{}: root must equal vector entry",
            vector.name
        );

        let recomputed_bytes = record.encode_bytes().expect("re-encode ClosureRecord");
        assert_eq!(recomputed_bytes, raw_bytes, "{}: bytes differ", vector.name);
        assert_eq!(
            to_hex(&recomputed_bytes),
            vector.bytes_hex,
            "{}: hex differs",
            vector.name
        );

        let recomputed_id = format!(
            "closure2:{}",
            domain_sha256("xpscapes:closure2", &recomputed_bytes)
        );
        assert_eq!(
            recomputed_id, vector.closure2,
            "{}: ID differs",
            vector.name
        );
        assert_eq!(record.compute_id().unwrap(), vector.closure2);
    }
}

#[test]
fn verifies_all_closure2_relations_with_recomputed_ids() {
    let (vectors, relations) = load_closure_suite();
    let by_name: BTreeMap<&str, &ConformanceVector> =
        vectors.iter().map(|v| (v.name.as_str(), v)).collect();

    for rel in &relations {
        let a = by_name[rel.a.as_str()];
        let b = by_name[rel.b.as_str()];

        let a_bytes = from_hex(&a.bytes_hex).unwrap();
        let b_bytes = from_hex(&b.bytes_hex).unwrap();
        let a_id = closure2_id(&a_bytes);
        let b_id = closure2_id(&b_bytes);

        assert_eq!(
            a_id == b_id,
            rel.closure2_equal,
            "Relation ({}, {}) closure2 mismatch",
            rel.a,
            rel.b
        );
        assert_eq!(
            a_bytes == b_bytes,
            rel.closure2_equal,
            "Relation ({}, {}) byte equality mismatch",
            rel.a,
            rel.b
        );
    }
}

#[test]
fn verifies_exact_utf8_nfc_vs_nfd_bytes_without_normalization() {
    let (vectors, _) = load_closure_suite();
    let nfd = vectors.iter().find(|v| v.name == "text-nfd").unwrap();
    let nfc = vectors.iter().find(|v| v.name == "text-nfc").unwrap();

    let nfd_rec = verify_closure2_bytes(&from_hex(&nfd.bytes_hex).unwrap()).unwrap();
    let nfc_rec = verify_closure2_bytes(&from_hex(&nfc.bytes_hex).unwrap()).unwrap();

    let nfd_form = &nfd_rec.entries[0].1;
    let nfc_form = &nfc_rec.entries[0].1;

    assert_eq!(nfd_form.len(), nfc_form.len() + 1);
    assert!(nfd_form.as_bytes().windows(6).any(|w| w == b"Cafe\xcc\x81"));
    assert!(nfc_form.as_bytes().windows(5).any(|w| w == b"Caf\xc3\xa9"));
    assert_ne!(
        nfd_rec.encode_bytes().unwrap(),
        nfc_rec.encode_bytes().unwrap()
    );
    assert_ne!(nfd_rec.compute_id().unwrap(), nfc_rec.compute_id().unwrap());
}

#[test]
fn forward_constructs_language2_closure2_records_from_scratch_and_matches_ts_bytes() {
    let (vectors, _) = load_closure_suite();
    let by_name: BTreeMap<&str, &ConformanceVector> =
        vectors.iter().map(|v| (v.name.as_str(), v)).collect();

    // 1. plain-entry (Language 2)
    let plain = ClosureRecord {
        v: 2,
        rules: 1,
        language: 2,
        root: "control/light".into(),
        capabilities: vec![],
        entries: vec![("control/light".into(), "0.55".into())],
        context: vec![],
        files: vec![],
        signals: vec![],
    };
    let expected_plain = by_name["plain-entry"];
    assert_eq!(
        to_hex(&plain.encode_bytes().unwrap()),
        expected_plain.bytes_hex
    );
    assert_eq!(plain.compute_id().unwrap(), expected_plain.closure2);

    // 2. media-wav & media-mp3
    let wav_vec = by_name["media-wav"];
    let wav_bytes = wav_vec.files["content/assets/horn.wav"].as_bytes();
    let horn_digest = raw_blob_id(wav_bytes);
    assert_eq!(
        horn_digest,
        "sha256:40ca626e0727d63930db8064821ba7aaa9f58e0b705400410176cecae1f23844"
    );

    let wav_rec = ClosureRecord {
        v: 2,
        rules: 1,
        language: 2,
        root: "assets/horn".into(),
        capabilities: vec![],
        entries: vec![],
        context: vec![],
        files: vec![ClosureFileEntry {
            name: "assets/horn".into(),
            extension: "wav".into(),
            digest: Some(horn_digest.clone()),
        }],
        signals: vec![],
    };
    assert_eq!(to_hex(&wav_rec.encode_bytes().unwrap()), wav_vec.bytes_hex);
    assert_eq!(wav_rec.compute_id().unwrap(), wav_vec.closure2);

    let mp3_rec = ClosureRecord {
        files: vec![ClosureFileEntry {
            name: "assets/horn".into(),
            extension: "mp3".into(),
            digest: Some(horn_digest),
        }],
        ..wav_rec
    };
    let mp3_vec = by_name["media-mp3"];
    assert_eq!(to_hex(&mp3_rec.encode_bytes().unwrap()), mp3_vec.bytes_hex);
    assert_eq!(mp3_rec.compute_id().unwrap(), mp3_vec.closure2);

    // 3. cycle-a vs cycle-b
    let cycle_a = ClosureRecord {
        v: 2,
        rules: 1,
        language: 2,
        root: "control/a".into(),
        capabilities: vec![],
        entries: vec![
            ("control/a".into(), "(+ 0.1 control/b)".into()),
            ("control/b".into(), "(* 0.5 control/a)".into()),
        ],
        context: vec![],
        files: vec![],
        signals: vec![],
    };
    assert_eq!(
        to_hex(&cycle_a.encode_bytes().unwrap()),
        by_name["cycle-a"].bytes_hex
    );
    assert_eq!(cycle_a.compute_id().unwrap(), by_name["cycle-a"].closure2);

    let cycle_b = ClosureRecord {
        root: "control/b".into(),
        ..cycle_a
    };
    assert_eq!(
        to_hex(&cycle_b.encode_bytes().unwrap()),
        by_name["cycle-b"].bytes_hex
    );
    assert_eq!(cycle_b.compute_id().unwrap(), by_name["cycle-b"].closure2);

    // 4. number-1.0 and number-1 canonicalize to identical Pal Language 2 form "1"
    let num1 = ClosureRecord {
        v: 2,
        rules: 1,
        language: 2,
        root: "control/light".into(),
        capabilities: vec![],
        entries: vec![("control/light".into(), canonical_form("1.0").unwrap())],
        context: vec![],
        files: vec![],
        signals: vec![],
    };
    assert_eq!(num1.compute_id().unwrap(), by_name["number-1.0"].closure2);
    assert_eq!(num1.compute_id().unwrap(), by_name["number-1"].closure2);
}

#[test]
fn rejects_mutated_bytes_root_and_id_for_every_conformance_vector() {
    let (vectors, _) = load_closure_suite();
    for vector in &vectors {
        let mut bad_bytes = vector.clone();
        let last = &vector.bytes_hex[vector.bytes_hex.len() - 2..];
        let flipped = if last == "29" { "28" } else { "29" };
        bad_bytes.bytes_hex = format!(
            "{}{}",
            &vector.bytes_hex[..vector.bytes_hex.len() - 2],
            flipped
        );
        assert!(!independent_faults(&bad_bytes).is_empty());

        let mut bad_entry = vector.clone();
        bad_entry.entry = format!("{}x", vector.entry);
        let entry_faults = independent_faults(&bad_entry);
        assert!(entry_faults
            .iter()
            .any(|f| f == "The root is not the entry of the vector."));

        let mut bad_id = vector.clone();
        bad_id.closure2 = format!("closure2:{}", "0".repeat(64));
        assert!(!independent_faults(&bad_id).is_empty());

        let mut upper_id = vector.clone();
        let digest = vector.closure2.strip_prefix("closure2:").unwrap();
        upper_id.closure2 = format!("closure2:{}", digest.to_ascii_uppercase());
        assert!(!independent_faults(&upper_id).is_empty());
    }
}

fn raw_atom(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = format!("{}:", 1 + payload.len()).into_bytes();
    out.push(tag);
    out.extend_from_slice(payload);
    out
}

fn raw_field(key: &str, value: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    out.push(b'(');
    out.extend_from_slice(&raw_atom(b'k', key.as_bytes()));
    out.extend_from_slice(value);
    out.push(b')');
    out
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> usize {
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
        .expect("subslice not found")
}

#[test]
fn rejects_malleated_and_legacy_language1_or_uppercase_extension_closure_records() {
    let (vectors, _) = load_closure_suite();
    let plain = vectors.iter().find(|v| v.name == "plain-entry").unwrap();
    let bytes = from_hex(&plain.bytes_hex).unwrap();

    let two = raw_atom(b'i', &2i64.to_be_bytes());
    let at_v = find_subslice(&bytes, b"(2:kv");
    let at_rules = find_subslice(&bytes, b"(6:krules");
    let rules_end = at_rules + find_subslice(&bytes[at_rules..], b")") + 1;

    // 1. Duplicate `v`
    let mut dup_v = bytes[..bytes.len() - 1].to_vec();
    dup_v.extend_from_slice(&raw_field("v", &two));
    dup_v.push(b')');
    let dup_v_vec = ConformanceVector {
        bytes_hex: to_hex(&dup_v),
        closure2: closure2_id(&dup_v),
        ..plain.clone()
    };
    assert!(independent_faults(&dup_v_vec)
        .iter()
        .any(|f| f.contains("duplicate record key \"v\"")));

    // 2. Duplicate `signals`
    let mut dup_signals = bytes[..at_v].to_vec();
    dup_signals.extend_from_slice(&raw_field("signals", b"()"));
    dup_signals.extend_from_slice(&bytes[at_v..]);
    let dup_signals_vec = ConformanceVector {
        bytes_hex: to_hex(&dup_signals),
        closure2: closure2_id(&dup_signals),
        ..plain.clone()
    };
    assert!(independent_faults(&dup_signals_vec)
        .iter()
        .any(|f| f.contains("duplicate record key \"signals\"")));

    // 3. `rules` as text "1"
    let mut rules_as_text = bytes[..at_rules].to_vec();
    rules_as_text.extend_from_slice(&raw_field("rules", &raw_atom(b't', b"1")));
    rules_as_text.extend_from_slice(&bytes[rules_end..]);
    let rules_text_vec = ConformanceVector {
        bytes_hex: to_hex(&rules_as_text),
        closure2: closure2_id(&rules_as_text),
        ..plain.clone()
    };
    assert!(independent_faults(&rules_text_vec)
        .iter()
        .any(|f| f.contains("rules is not a whole number")));

    // 4. Leading zero length
    let mut leading_zero = b"(0".to_vec();
    leading_zero.extend_from_slice(&bytes[1..]);
    let lz_vec = ConformanceVector {
        bytes_hex: to_hex(&leading_zero),
        closure2: closure2_id(&leading_zero),
        ..plain.clone()
    };
    assert!(independent_faults(&lz_vec)
        .iter()
        .any(|f| f.contains("leading zero")));

    // 5. Trailing space byte
    let mut trailing = bytes.clone();
    trailing.push(b' ');
    let trailing_vec = ConformanceVector {
        bytes_hex: to_hex(&trailing),
        closure2: closure2_id(&trailing),
        ..plain.clone()
    };
    assert!(independent_faults(&trailing_vec)
        .iter()
        .any(|f| f.contains("Trailing")));

    // 6. Float64 `2.0` substituted for Int64 `2` in `v`
    let float_two = raw_atom(b'n', &2.0f64.to_be_bytes());
    let mut float_v = bytes[..at_v].to_vec();
    float_v.extend_from_slice(&raw_field("v", &float_two));
    float_v.push(b')');
    let float_v_vec = ConformanceVector {
        bytes_hex: to_hex(&float_v),
        closure2: closure2_id(&float_v),
        ..plain.clone()
    };
    assert!(independent_faults(&float_v_vec)
        .iter()
        .any(|f| f.contains("field v is not 2")));

    // 7. Wrong record tag
    let mut bad_tag = b"(9:sclosure2".to_vec();
    bad_tag.extend_from_slice(&bytes["(8:sclosure".len()..]);
    let bad_tag_vec = ConformanceVector {
        bytes_hex: to_hex(&bad_tag),
        closure2: closure2_id(&bad_tag),
        ..plain.clone()
    };
    assert!(independent_faults(&bad_tag_vec)
        .iter()
        .any(|f| f.contains("Expected record tag \"closure\"")));

    // 8. Swapped record keys
    let at_signals = find_subslice(&bytes, b"(8:ksignals");
    let mut swapped = bytes[..at_signals].to_vec();
    swapped.extend_from_slice(&bytes[at_v..bytes.len() - 1]);
    swapped.extend_from_slice(&bytes[at_signals..at_v]);
    swapped.push(b')');
    let swapped_vec = ConformanceVector {
        bytes_hex: to_hex(&swapped),
        closure2: closure2_id(&swapped),
        ..plain.clone()
    };
    assert!(independent_faults(&swapped_vec)
        .iter()
        .any(|f| f.contains("Non-canonical or duplicate record key")));

    // 9. Missing required field
    let mut missing_sig = bytes[..at_signals].to_vec();
    missing_sig.extend_from_slice(&bytes[at_v..]);
    let missing_vec = ConformanceVector {
        bytes_hex: to_hex(&missing_sig),
        closure2: closure2_id(&missing_sig),
        ..plain.clone()
    };
    assert!(independent_faults(&missing_vec)
        .iter()
        .any(|f| f.contains("The keys are")));

    // 10. Unsorted entries
    let cycle_a = vectors.iter().find(|v| v.name == "cycle-a").unwrap();
    let mut bad_cycle = verify_closure2_bytes(&from_hex(&cycle_a.bytes_hex).unwrap()).unwrap();
    bad_cycle.entries.reverse();
    let bad_cycle_bytes = bad_cycle.encode_bytes().unwrap();
    let bad_cycle_vec = ConformanceVector {
        bytes_hex: to_hex(&bad_cycle_bytes),
        closure2: closure2_id(&bad_cycle_bytes),
        ..cycle_a.clone()
    };
    assert!(independent_faults(&bad_cycle_vec)
        .iter()
        .any(|f| f.contains("entries is not strictly sorted")));

    // 11. Duplicate signal
    let mut dup_sig_rec = verify_closure2_bytes(&bytes).unwrap();
    dup_sig_rec.signals = vec!["time".into(), "time".into()];
    let dup_sig_bytes = dup_sig_rec.encode_bytes().unwrap();
    let dup_sig_vec = ConformanceVector {
        bytes_hex: to_hex(&dup_sig_bytes),
        closure2: closure2_id(&dup_sig_bytes),
        ..plain.clone()
    };
    assert!(independent_faults(&dup_sig_vec)
        .iter()
        .any(|f| f.contains("signals is not strictly sorted")));

    // 12. Uppercase extension "WAV" in closure record
    let wav = vectors.iter().find(|v| v.name == "media-wav").unwrap();
    let mut upper_ext = verify_closure2_bytes(&from_hex(&wav.bytes_hex).unwrap()).unwrap();
    upper_ext.files[0].extension = "WAV".into();
    let upper_ext_bytes = upper_ext.encode_bytes().unwrap();
    let upper_ext_vec = ConformanceVector {
        bytes_hex: to_hex(&upper_ext_bytes),
        closure2: closure2_id(&upper_ext_bytes),
        ..wav.clone()
    };
    assert!(independent_faults(&upper_ext_vec)
        .iter()
        .any(|f| f.contains("invalid extension WAV")));

    // 13. Uppercase input media file `content/assets/horn.WAV` refused (no case folding)
    let mut upper_media_input = wav.clone();
    let wav_content = upper_media_input
        .files
        .remove("content/assets/horn.wav")
        .unwrap();
    upper_media_input
        .files
        .insert("content/assets/horn.WAV".into(), wav_content);
    assert!(independent_faults(&upper_media_input)
        .iter()
        .any(|f| f.contains("non-lowercase or invalid extension \"WAV\"")));

    // 14. Uppercase input entry file `content/control/light.PAL` refused (no case folding)
    let mut upper_pal_input = plain.clone();
    let pal_content = upper_pal_input
        .files
        .remove("content/control/light.pal")
        .unwrap();
    upper_pal_input
        .files
        .insert("content/control/light.PAL".into(), pal_content);
    assert!(independent_faults(&upper_pal_input)
        .iter()
        .any(|f| f.contains("non-lowercase or invalid extension \"PAL\"")));

    // 15. Legacy Language 1 rejected in closure record AND in scape.pal header!
    let mut lang1_rec = verify_closure2_bytes(&bytes).unwrap();
    lang1_rec.language = 1;
    let lang1_bytes = lang1_rec.encode_bytes().unwrap();
    assert!(verify_closure2_bytes(&lang1_bytes)
        .unwrap_err()
        .iter()
        .any(|f| f.contains("The field language is not 2.")));

    let mut lang1_header = plain.clone();
    lang1_header.files.insert(
        "scape.pal".into(),
        VectorFile::Text("(scape \"Vectors\" :language 1)".into()),
    );
    assert!(independent_faults(&lang1_header)
        .iter()
        .any(|f| f.contains("Invalid scape.pal header")));

    // 16. Tampered Pal form inside closure record (valid csexp1 & hash, disagrees with .pal source!)
    let mut wrong_form_rec = verify_closure2_bytes(&bytes).unwrap();
    wrong_form_rec.entries[0].1 = "0.56".into();
    let wrong_form_bytes = wrong_form_rec.encode_bytes().unwrap();
    let wrong_form_vec = ConformanceVector {
        bytes_hex: to_hex(&wrong_form_bytes),
        closure2: closure2_id(&wrong_form_bytes),
        ..plain.clone()
    };
    assert!(independent_faults(&wrong_form_vec)
        .iter()
        .any(|f| f.contains("Pal Language 2 gives \"0.55\"")));

    // 17. Tampered file digest
    let mut wrong_digest = verify_closure2_bytes(&from_hex(&wav.bytes_hex).unwrap()).unwrap();
    wrong_digest.files[0].digest = Some(format!("sha256:{}", "f".repeat(64)));
    let wrong_digest_bytes = wrong_digest.encode_bytes().unwrap();
    let wrong_digest_vec = ConformanceVector {
        bytes_hex: to_hex(&wrong_digest_bytes),
        closure2: closure2_id(&wrong_digest_bytes),
        ..wav.clone()
    };
    assert!(independent_faults(&wrong_digest_vec)
        .iter()
        .any(|f| f.contains("does not have the SHA-256")));

    // 18. Orphan root
    let mut orphan_root = verify_closure2_bytes(&bytes).unwrap();
    orphan_root.root = "control/ghost".into();
    let orphan_bytes = orphan_root.encode_bytes().unwrap();
    assert!(verify_closure2_bytes(&orphan_bytes)
        .unwrap_err()
        .iter()
        .any(|f| f.contains("is not an entry or a file")));

    // 19. Null context entry that exists in package input
    let band = vectors.iter().find(|v| v.name == "band-context").unwrap();
    let mut bad_ctx = verify_closure2_bytes(&from_hex(&band.bytes_hex).unwrap()).unwrap();
    let key_slot = bad_ctx
        .context
        .iter_mut()
        .find(|(k, _)| k == "key")
        .unwrap();
    key_slot.1 = None;
    let bad_ctx_bytes = bad_ctx.encode_bytes().unwrap();
    let bad_ctx_vec = ConformanceVector {
        bytes_hex: to_hex(&bad_ctx_bytes),
        closure2: closure2_id(&bad_ctx_bytes),
        ..band.clone()
    };
    assert!(independent_faults(&bad_ctx_vec)
        .iter()
        .any(|f| f.contains("null context entry key unexpectedly exists")));

    // 20. Non-positive rules
    let mut zero_rules = verify_closure2_bytes(&bytes).unwrap();
    zero_rules.rules = 0;
    let zero_rules_bytes = zero_rules.encode_bytes().unwrap();
    assert!(verify_closure2_bytes(&zero_rules_bytes)
        .unwrap_err()
        .iter()
        .any(|f| f.contains("rules must be a positive whole number")));
}

#[test]
fn verifies_pal_language2_conformance_and_full_386_blob_corpus() {
    // conformance-v1.json
    let conf_text = fs::read_to_string(repo_file(
        "packages/scape-core/test-vectors/conformance-v1.json",
    ))
    .unwrap();
    let conf = parse_json(&conf_text).unwrap();
    let items = conf.as_array().unwrap();
    assert_eq!(items.len(), 8);

    for item in items {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let input = item.get("input").and_then(JsonValue::as_str).unwrap();
        if name.starts_with("n_") {
            assert!(parse(input).is_err(), "{name} must fail parse");
        } else {
            let ast = parse(input).unwrap_or_else(|e| panic!("{name} failed parse: {e}"));
            let printed = canonical_form(input).unwrap();
            assert_eq!(parse(&printed).unwrap(), ast, "{name}: round-trip mismatch");
            if name == "y_exponent" {
                assert_eq!(ast, PalAst::Num(1e-7));
                assert_eq!(printed, "1e-7");
            } else if name == "y_escape" {
                assert_eq!(ast, PalAst::Text("a\nb".into()));
            } else if name == "y_quote" {
                assert_eq!(ast, PalAst::Text("say \"yes\"".into()));
            } else if name == "y_text" {
                assert_eq!(
                    ast,
                    PalAst::List(vec![
                        PalAst::Word("x".into()),
                        PalAst::Text("x".into()),
                        PalAst::Text("🌀".into()),
                    ])
                );
            }
        }
    }

    // pal-corpus-v1.json (all 386 unique blobs across 15 Scape branches)
    let corpus_text = fs::read_to_string(repo_file(
        "packages/scape-core/test-vectors/pal-corpus-v1.json",
    ))
    .unwrap();
    let corpus = parse_json(&corpus_text).unwrap();
    let blobs = corpus.get("blobs").and_then(JsonValue::as_object).unwrap();
    assert_eq!(blobs.len(), 386);
    for (hash, blob) in blobs {
        let src = blob.as_str().unwrap();
        let ast = parse(src).unwrap_or_else(|e| panic!("corpus blob {hash} failed parse: {e}"));
        let printed = canonical_form(src).unwrap();
        assert_eq!(
            parse(&printed).unwrap(),
            ast,
            "corpus blob {hash} round-trip mismatch"
        );
    }
}

// ============================================================================
// 2. Release Policy v1 (`packages/protocol/test-vectors/release-policy-v1.json`)
// ============================================================================

#[test]
fn verifies_all_release_policy_v1_vectors_byte_for_byte() {
    let text = fs::read_to_string(repo_file(
        "packages/protocol/test-vectors/release-policy-v1.json",
    ))
    .unwrap();
    let doc = parse_json(&text).unwrap();

    // 2a. Valid policies (10 vectors)
    let policies = doc.get("policies").and_then(JsonValue::as_array).unwrap();
    assert_eq!(policies.len(), 10);
    let mut policies_by_name: BTreeMap<String, OwnerPolicy> = BTreeMap::new();
    for vec in policies {
        let name = vec.get("name").and_then(JsonValue::as_str).unwrap();
        let content_json = vec.get("content").unwrap();
        let expected_hex = vec.get("record").and_then(JsonValue::as_str).unwrap();
        let expected_id = vec.get("id").and_then(JsonValue::as_str).unwrap();

        assert_eq!(policy_problem_json(content_json), None, "{name}");
        let content = parse_policy_content_json(content_json).unwrap();
        let encoded = policy_record(&content).unwrap();
        assert_eq!(to_hex(&encoded), expected_hex, "{name}: policy record hex");
        assert_eq!(
            policy_id(&content).unwrap(),
            expected_id,
            "{name}: policy1 ID"
        );

        let raw = from_hex(expected_hex).unwrap();
        let decoded = decode_policy_record(&raw).unwrap();
        assert_eq!(decoded, content, "{name}: policy decode round-trip");
        policies_by_name.insert(
            name.to_owned(),
            OwnerPolicy {
                id: expected_id.to_owned(),
                content,
            },
        );
    }

    // 2b. Negative policyProblems (36 vectors, including head signers, sorted owners and nonempty suites)
    let problems = doc
        .get("policyProblems")
        .and_then(JsonValue::as_array)
        .unwrap();
    assert_eq!(problems.len(), 36);
    for vec in problems {
        let name = vec.get("name").and_then(JsonValue::as_str).unwrap();
        let content_json = vec.get("content").unwrap();
        let expected_reason = vec.get("reason").and_then(JsonValue::as_str).unwrap();
        assert_eq!(
            policy_problem_json(content_json).as_deref(),
            Some(expected_reason),
            "policyProblem '{name}'"
        );
    }

    // 2c. Valid releases (11 vectors)
    let releases = doc.get("releases").and_then(JsonValue::as_array).unwrap();
    assert_eq!(releases.len(), 11);
    let mut release_bytes_by_name: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    for vec in releases {
        let name = vec.get("name").and_then(JsonValue::as_str).unwrap();
        let fields = vec.get("fields").unwrap();
        let expected_hex = vec.get("record").and_then(JsonValue::as_str).unwrap();
        let expected_id = vec.get("id").and_then(JsonValue::as_str).unwrap();

        let rel = parse_release_json(fields).unwrap();
        let encoded = encode_release(&rel).unwrap();
        assert_eq!(to_hex(&encoded), expected_hex, "{name}: release record hex");
        assert_eq!(statement_id(&encoded), expected_id, "{name}: stmt1 ID");

        let decoded = decode_release(&encoded).unwrap();
        assert_eq!(decoded, rel, "{name}: release decode round-trip");
        release_bytes_by_name.insert(name.to_owned(), encoded);
    }

    // 2d. Refused releases, including a repeated signer
    let refused = doc
        .get("refusedReleases")
        .and_then(JsonValue::as_array)
        .unwrap();
    assert_eq!(refused.len(), 11);
    for vec in refused {
        let name = vec.get("name").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(vec.get("record").and_then(JsonValue::as_str).unwrap()).unwrap();
        let expected_reason = vec.get("reason").and_then(JsonValue::as_str).unwrap();
        let err = decode_release(&raw).expect_err(&format!("refusedRelease '{name}' must fail"));
        assert_eq!(err, expected_reason, "refusedRelease '{name}'");
    }

    // 2e. Freshness records (9) and cases (15)
    let freshness = doc.get("freshness").unwrap();
    let f_records = freshness
        .get("records")
        .and_then(JsonValue::as_object)
        .unwrap();
    assert_eq!(f_records.len(), 9);
    let mut parsed_records = BTreeMap::new();
    for (name, obj) in f_records {
        let raw = from_hex(obj.get("record").and_then(JsonValue::as_str).unwrap()).unwrap();
        let expected_id = obj.get("id").and_then(JsonValue::as_str).unwrap();
        assert_eq!(statement_id(&raw), expected_id, "freshness record '{name}'");
        let rel = decode_release(&raw).unwrap();
        parsed_records.insert(name.as_str(), (expected_id.to_owned(), rel));
    }

    let f_cases = freshness
        .get("cases")
        .and_then(JsonValue::as_array)
        .unwrap();
    assert_eq!(f_cases.len(), 15);
    for case in f_cases {
        let name = case.get("name").and_then(JsonValue::as_str).unwrap();
        let rel_name = case.get("release").and_then(JsonValue::as_str).unwrap();
        let expected = case.get("freshness").and_then(JsonValue::as_str).unwrap();
        let cp = reader_vectors::checkpoint(case).unwrap();
        let (id, rel) = &parsed_records[rel_name];
        let (got, conflict_err) = evaluate_freshness(id, rel, cp.as_ref());
        assert_eq!(got.as_str(), expected, "freshness case '{name}'");
        if name == "a resolution that does not name the checkpoint" {
            assert!(conflict_err.is_some());
        }
    }

    // 2f. Policy histories, conflicts and saved releases
    assert_eq!(
        reader_vectors::check_cases(&doc, &policies_by_name, &release_bytes_by_name).unwrap(),
        32
    );

    // 2g. UTF-8 byte-order keyOrder positive (3) and refused UTF-16/duplicate (3)
    let key_order = doc.get("keyOrder").unwrap();
    let ko_records = key_order
        .get("records")
        .and_then(JsonValue::as_array)
        .unwrap();
    assert_eq!(ko_records.len(), 3);
    for item in ko_records {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(item.get("record").and_then(JsonValue::as_str).unwrap()).unwrap();
        let expected_id = item.get("id").and_then(JsonValue::as_str).unwrap();
        let expected_keys: Vec<String> = item
            .get("keysInOrder")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let (keys, id) = verify_key_order_record(&raw).unwrap();
        assert_eq!(keys, expected_keys, "keyOrder '{name}': keys");
        assert_eq!(id, expected_id, "keyOrder '{name}': ID");
    }

    let ko_refused = key_order
        .get("refused")
        .and_then(JsonValue::as_array)
        .unwrap();
    assert_eq!(ko_refused.len(), 3);
    for item in ko_refused {
        let name = item.get("name").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(item.get("record").and_then(JsonValue::as_str).unwrap()).unwrap();
        let val = decode_canonical(&raw).unwrap();
        let err = read_canonical_record(&val, Some("map@1"))
            .expect_err(&format!("keyOrder refused '{name}' must fail"));
        assert!(
            err.to_string()
                .contains("Non-canonical or duplicate record key"),
            "keyOrder refused '{name}': unexpected error {err}"
        );
    }
}

// ============================================================================
// 3. Kept-Chain v1 (`packages/protocol/test-vectors/kept-chain-v1.json`)
// ============================================================================

#[test]
fn verifies_kept_chain_v1_keylog_releases_chain_after_and_all_10_cases() {
    let text = fs::read_to_string(repo_file(
        "packages/protocol/test-vectors/kept-chain-v1.json",
    ))
    .unwrap();
    let doc = parse_json(&text).unwrap();

    let expected_person = doc.get("person").and_then(JsonValue::as_str).unwrap();
    let removed_device = doc.get("device").and_then(JsonValue::as_str).unwrap();
    let project = doc.get("project").and_then(JsonValue::as_str).unwrap();
    let branch = doc.get("branch").and_then(JsonValue::as_str).unwrap();

    // 3a. Cryptographically verify the 2-entry key log (csexp1 + SHA-384 commitment + SK-Ed25519 SSHSIG)
    let signed_entries = reader_vectors::log_entries(&doc, "keylog").unwrap();
    assert_eq!(signed_entries.len(), 2);
    let log_state = verify_log(&signed_entries).expect("kept-chain keylog must verify");
    assert_eq!(log_state.person, expected_person);
    assert_eq!(log_state.entries.len(), 2);
    assert!(!log_state.entries[1]
        .entry
        .devices
        .contains(&removed_device.to_owned()));

    // 3b. Verify policy
    let policy_obj = doc.get("policy").unwrap();
    let expected_pol_id = policy_obj.get("id").and_then(JsonValue::as_str).unwrap();
    let pol_content_json = JsonValue::Object(
        policy_obj
            .as_object()
            .unwrap()
            .iter()
            .filter(|(k, _)| k != "id")
            .cloned()
            .collect(),
    );
    let pol_content = parse_policy_content_json(&pol_content_json).unwrap();
    assert_eq!(policy_id(&pol_content).unwrap(), expected_pol_id);
    let owner_policy = OwnerPolicy {
        id: expected_pol_id.to_owned(),
        content: pol_content,
    };

    // 3c. Decode & verify all 5 release records + stmt1: IDs
    let releases_arr = doc.get("releases").and_then(JsonValue::as_array).unwrap();
    assert_eq!(releases_arr.len(), 5);
    let mut releases_by_name: BTreeMap<String, (Vec<u8>, String, Vec<ReleaseSignature>)> =
        BTreeMap::new();
    for r in releases_arr {
        let name = r.get("name").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(r.get("record").and_then(JsonValue::as_str).unwrap()).unwrap();
        let expected_id = r.get("id").and_then(JsonValue::as_str).unwrap();
        let decoded = decode_release(&raw).unwrap();
        assert_eq!(encode_release(&decoded).unwrap(), raw, "{name}: round-trip");
        assert_eq!(statement_id(&raw), expected_id, "{name}: stmt1 ID");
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
    }
    assert_eq!(
        log_state.entries[1].entry.retain,
        vec![releases_by_name["release 3"].1.clone()]
    );

    // 3d. Verify all 10 kept-chain release verification cases (with cryptographic SSHSIG + signer_at + chain_after)
    let mut logs = BTreeMap::new();
    logs.insert(log_state.person.clone(), log_state);

    let cases = doc.get("cases").and_then(JsonValue::as_array).unwrap();
    assert_eq!(cases.len(), 10);
    for case in cases {
        let name = case.get("name").and_then(JsonValue::as_str).unwrap();
        let rel_name = case.get("release").and_then(JsonValue::as_str).unwrap();
        let expected_status = case.get("status").and_then(JsonValue::as_str).unwrap();
        let (raw, expected_id, sigs) = &releases_by_name[rel_name];
        let later: Option<Vec<&[u8]>> = case.get("later").map(|v| {
            v.as_array()
                .unwrap()
                .iter()
                .map(|n| releases_by_name[n.as_str().unwrap()].0.as_slice())
                .collect()
        });
        let result = verify_release(raw, sigs, &logs, &owner_policy, None, later.as_deref());
        assert_eq!(result.status, expected_status, "case '{name}': {result:?}");
        assert_eq!(
            result.id.as_deref(),
            Some(expected_id.as_str()),
            "case '{name}'"
        );
    }

    // 3e. Verify all 4 chainAfter hash-walk cases + extra negative edge cases (corrupt bytes, wrong branch)
    let ca_cases = doc.get("chainAfter").and_then(JsonValue::as_array).unwrap();
    assert_eq!(ca_cases.len(), 4);
    for ca in ca_cases {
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
        assert_eq!(got, expected, "chainAfter '{name}'");
    }

    // Extra edge cases on chain_after: corrupt bytes stop the walk while keeping valid prefix; wrong branch yields empty.
    let (r2_bytes, r2_id, _) = &releases_by_name["release 2"];
    let (r3_bytes, _, _) = &releases_by_name["release 3"];
    let corrupt = b"not-csexp1";
    let partial = chain_after(
        &releases_by_name["release 1"].1,
        project,
        branch,
        0,
        &[r2_bytes.as_slice(), corrupt.as_slice(), r3_bytes.as_slice()],
    );
    assert_eq!(partial, BTreeSet::from([r2_id.clone()]));

    let wrong_branch = chain_after(
        &releases_by_name["release 1"].1,
        project,
        "branch1:other",
        0,
        &[r2_bytes.as_slice(), r3_bytes.as_slice()],
    );
    assert!(wrong_branch.is_empty());
}

// ============================================================================
// 3b. Signed releases (`packages/protocol/test-vectors/release-signed-v1.json`)
// ============================================================================

#[test]
fn scope_examples_match_the_shared_reader() {
    let text =
        fs::read_to_string(repo_file("packages/protocol/test-vectors/scope-v1.json")).unwrap();
    let doc = parse_json(&text).unwrap();
    reader_vectors::check_scope(&doc).unwrap();
}

#[test]
fn signed_scope_walks_match_the_shared_reader() {
    let text = fs::read_to_string(repo_file(
        "packages/protocol/test-vectors/scope-walk-v1.json",
    ))
    .unwrap();
    let doc = parse_json(&text).unwrap();
    reader_vectors::check_scope_walks(&doc).unwrap();
}

#[test]
fn signed_releases_match_the_shared_reader() {
    let text = fs::read_to_string(repo_file(
        "packages/protocol/test-vectors/release-signed-v1.json",
    ))
    .unwrap();
    let doc = parse_json(&text).unwrap();
    reader_vectors::check_signed_releases(&doc).unwrap();
}

// ============================================================================
// 4. SSHSIG v1 (`packages/protocol/test-vectors/sshsig-v1.json`)
// ============================================================================

#[test]
fn verifies_all_sshsig_v1_vectors_and_policy_enforcement() {
    let text =
        fs::read_to_string(repo_file("packages/protocol/test-vectors/sshsig-v1.json")).unwrap();
    let doc = parse_json(&text).unwrap();
    let vectors = doc.get("vectors").and_then(JsonValue::as_array).unwrap();
    assert_eq!(vectors.len(), 10);
    reader_vectors::check_signature_forms(&doc).unwrap();

    let find = |name: &str| -> &JsonValue {
        vectors
            .iter()
            .find(|v| v.get("name").and_then(JsonValue::as_str) == Some(name))
            .unwrap_or_else(|| panic!("missing sshsig vector '{name}'"))
    };
    let check_with = |v: &JsonValue,
                      override_msg: Option<&[u8]>,
                      override_ns: Option<&str>,
                      override_key: Option<Vec<u8>>,
                      override_app: Option<&str>,
                      present: bool,
                      verified: bool,
                      counter_above: Option<u32>|
     -> SshSigResult {
        let pk = read_public_key(v.get("publicKey").and_then(JsonValue::as_str).unwrap()).unwrap();
        let msg = match override_msg {
            Some(m) => m.to_vec(),
            None => decode_base64(v.get("message").and_then(JsonValue::as_str).unwrap()).unwrap(),
        };
        let policy = SshSigPolicy {
            namespace: override_ns
                .unwrap_or_else(|| v.get("namespace").and_then(JsonValue::as_str).unwrap())
                .to_owned(),
            key: override_key.unwrap_or(pk.blob),
            application: override_app.unwrap_or(XPSCAPES_APPLICATION).to_owned(),
            present,
            verified,
            counter_above,
        };
        verify_signature(
            v.get("signature").and_then(JsonValue::as_str).unwrap(),
            &msg,
            &policy,
        )
    };

    // 4a. Good signatures for each classical/SK key type + both halves of ML-DSA-44 hybrid
    for name in [
        "ed25519: good",
        "sk-ed25519: touch and PIN",
        "sk-p256: touch and PIN",
        "mldsa44-ed25519: good",
    ] {
        let v = find(name);
        let res = check_with(v, None, None, None, None, true, true, None);
        assert!(matches!(res, SshSigResult::Valid { .. }), "{name}: {res:?}");
        if let SshSigResult::Valid { flags, counter, .. } = res {
            if let Some(expected_flags) = v.get("flags").and_then(JsonValue::as_f64) {
                assert_eq!(flags, Some(expected_flags as u8), "{name}: flags");
            }
            if let Some(expected_counter) = v.get("counter").and_then(JsonValue::as_f64) {
                assert_eq!(counter, Some(expected_counter as u32), "{name}: counter");
            }
        }
    }
    // 4b. Tampered message, wrong namespace, wrong key rejected on all good vectors
    for name in [
        "ed25519: good",
        "mldsa44-ed25519: good",
        "sk-ed25519: touch and PIN",
        "sk-p256: touch and PIN",
    ] {
        let v = find(name);
        let mut changed =
            decode_base64(v.get("message").and_then(JsonValue::as_str).unwrap()).unwrap();
        let idx = changed.len() - 2;
        changed[idx] ^= 1;
        assert!(
            matches!(
                check_with(v, Some(&changed), None, None, None, true, true, None),
                SshSigResult::Invalid(_)
            ),
            "{name}: tampered message must fail"
        );
        assert!(
            matches!(
                check_with(v, None, Some("git"), None, None, true, true, None),
                SshSigResult::Invalid(_)
            ),
            "{name}: wrong namespace must fail"
        );
        let other = vectors
            .iter()
            .find(|x| x.get("publicKey") != v.get("publicKey"))
            .unwrap();
        let other_key =
            read_public_key(other.get("publicKey").and_then(JsonValue::as_str).unwrap())
                .unwrap()
                .blob;
        assert!(
            matches!(
                check_with(v, None, None, Some(other_key), None, true, true, None),
                SshSigResult::Invalid(_)
            ),
            "{name}: wrong key must fail"
        );
    }

    // 4c. Hardware-key UP/UV/counter/application enforcement (exact parity with sshsig.test.ts)
    for kind in ["sk-ed25519", "sk-p256"] {
        let no_touch = find(&format!("{kind}: no touch"));
        let touch_only = find(&format!("{kind}: touch only"));
        let touch_pin = find(&format!("{kind}: touch and PIN"));
        let other_app = find(&format!("{kind}: another application"));

        assert!(matches!(
            check_with(no_touch, None, None, None, None, true, true, None),
            SshSigResult::Invalid(_)
        ));
        assert!(matches!(
            check_with(touch_only, None, None, None, None, true, true, None),
            SshSigResult::Invalid(_)
        ));
        assert!(matches!(
            check_with(touch_only, None, None, None, None, true, false, None),
            SshSigResult::Valid { .. }
        ));
        assert!(matches!(
            check_with(no_touch, None, None, None, None, false, false, None),
            SshSigResult::Valid { .. }
        ));
        assert!(matches!(
            check_with(touch_pin, None, None, None, None, true, true, Some(7)),
            SshSigResult::Invalid(_)
        ));
        assert!(matches!(
            check_with(touch_pin, None, None, None, None, true, true, Some(6)),
            SshSigResult::Valid { .. }
        ));
        assert!(matches!(
            check_with(other_app, None, None, None, None, true, true, None),
            SshSigResult::Invalid(_)
        ));
        assert!(matches!(
            check_with(
                other_app,
                None,
                None,
                None,
                Some("ssh:elsewhere"),
                true,
                true,
                None
            ),
            SshSigResult::Valid { .. }
        ));
        assert!(matches!(
            check_with(touch_pin, None, None, None, Some("ssh:"), true, true, None),
            SshSigResult::Invalid(_)
        ));
        assert!(matches!(
            check_with(touch_pin, None, None, None, Some(""), true, true, None),
            SshSigResult::Invalid(_)
        ));
    }

    // 4d. Reject hash algorithm other than `sha512` (mutate "sha512" -> "sha256" in wire blob)
    let ed_vec = find("ed25519: good");
    let raw_sig = strip_armor(ed_vec.get("signature").and_then(JsonValue::as_str).unwrap());
    let at_hash = find_subslice(&raw_sig, b"sha512");
    let mut sha256_sig = raw_sig.clone();
    sha256_sig[at_hash..at_hash + 6].copy_from_slice(b"sha256");
    let pk = read_public_key(ed_vec.get("publicKey").and_then(JsonValue::as_str).unwrap()).unwrap();
    let msg = decode_base64(ed_vec.get("message").and_then(JsonValue::as_str).unwrap()).unwrap();
    let sha256_res = verify_signature(
        &armor_signature(&sha256_sig),
        &msg,
        &SshSigPolicy::xpscapes("xpscapes-test@1", pk.blob),
    );
    assert_eq!(
        sha256_res,
        SshSigResult::Invalid("The signature uses a hash that is not allowed.".into())
    );

    // 4e. Reject forged flags byte added after signing (mirror lies about UV=0x04)
    let sk_touch = find("sk-ed25519: touch only");
    let mut lied_blob = strip_armor(
        sk_touch
            .get("signature")
            .and_then(JsonValue::as_str)
            .unwrap(),
    );
    let flags_pos = lied_blob.len() - 5;
    lied_blob[flags_pos] = 0x05;
    let sk_pk = read_public_key(
        sk_touch
            .get("publicKey")
            .and_then(JsonValue::as_str)
            .unwrap(),
    )
    .unwrap();
    let sk_msg =
        decode_base64(sk_touch.get("message").and_then(JsonValue::as_str).unwrap()).unwrap();
    assert!(matches!(
        verify_signature(
            &armor_signature(&lied_blob),
            &sk_msg,
            &SshSigPolicy::xpscapes("xpscapes-test@1", sk_pk.blob)
        ),
        SshSigResult::Invalid(_)
    ));

    // 4f. Reject damaged classical Ed25519 half of hybrid signature
    let hyb_vec = find("mldsa44-ed25519: good");
    let mut damaged = strip_armor(
        hyb_vec
            .get("signature")
            .and_then(JsonValue::as_str)
            .unwrap(),
    );
    let last = damaged.len() - 1;
    damaged[last] ^= 1;
    let hyb_pk = read_public_key(
        hyb_vec
            .get("publicKey")
            .and_then(JsonValue::as_str)
            .unwrap(),
    )
    .unwrap();
    let hyb_msg =
        decode_base64(hyb_vec.get("message").and_then(JsonValue::as_str).unwrap()).unwrap();
    assert_eq!(
        verify_signature(
            &armor_signature(&damaged),
            &hyb_msg,
            &SshSigPolicy::xpscapes("xpscapes-test@1", hyb_pk.blob.clone())
        ),
        SshSigResult::Invalid(
            "The classical half of the signature does not match the message.".into()
        )
    );

    // Check the other half independently with the classical signature intact.
    damaged[last] ^= 1;
    damaged[last - 64] ^= 1;
    assert_eq!(
        verify_signature(
            &armor_signature(&damaged),
            &hyb_msg,
            &SshSigPolicy::xpscapes("xpscapes-test@1", hyb_pk.blob)
        ),
        SshSigResult::Invalid(
            "The post-quantum half of the signature does not match the message.".into()
        )
    );

    // 4g. OpenSSH SHA256 fingerprint format
    let fp = fingerprint(
        &read_public_key(ed_vec.get("publicKey").and_then(JsonValue::as_str).unwrap())
            .unwrap()
            .blob,
    );
    assert!(fp.starts_with("SHA256:") && fp.len() == 7 + 43);
}

fn strip_armor(armored: &str) -> Vec<u8> {
    let body: String = armored
        .lines()
        .filter(|l| !l.starts_with("-----"))
        .collect();
    decode_base64(&body).unwrap()
}

#[test]
fn verifies_layer0_protocol_id_constructions() {
    let rec = c_record("test@1", [("x", CanonicalValue::Int(7))]).unwrap();
    let bytes = encode_canonical(&rec).unwrap();
    assert_eq!(
        bytes,
        b"(7:stest@1(2:kx9:i\x00\x00\x00\x00\x00\x00\x00\x07))"
    );
    assert_eq!(
        statement_id(&bytes),
        format!("stmt1:{}", domain_sha256("xpscapes:stmt1", &bytes))
    );
    assert_eq!(
        keylog_id(&bytes),
        format!("keylog1:{}", domain_sha256("xpscapes:keylog1", &bytes))
    );
    assert_eq!(
        raw_blob_id(&[1, 2, 3]),
        "sha256:039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81"
    );
}

fn log_with_device_addition() -> Vec<SignedKeylogEntry> {
    let text = fs::read_to_string(repo_file(
        "packages/protocol/test-vectors/policy-rotation-v1.json",
    ))
    .unwrap();
    let doc = parse_json(&text).unwrap();
    let logs = doc.get("logs").unwrap();
    reader_vectors::log_entries(logs.get("transfer A fork 2").unwrap(), "entries").unwrap()
}

#[test]
fn keylog_limits_apply_before_decoding_or_verifying_signatures() {
    use xpscapes_verifier::release_policy::decode_keylog_entry;

    let mut log = vec![
        SignedKeylogEntry {
            bytes: vec![],
            signatures: vec![]
        };
        129
    ];
    assert_eq!(
        verify_log(&log).err().as_deref(),
        Some("The key log has more than 128 entries.")
    );
    log.pop();
    assert_eq!(verify_log(&log).err(), decode_keylog_entry(&[]).err());

    let mut log = log_with_device_addition();
    log.truncate(1);
    log[0].signatures.resize(113, String::new());
    log[0].bytes.resize(65_537, 0);
    assert_eq!(
        verify_log(&log).err().as_deref(),
        Some("An entry of the key log is too large.")
    );
    log[0].bytes.pop();
    assert_eq!(
        verify_log(&log).err().as_deref(),
        Some("An entry has more than 112 signatures.")
    );
    // At both limits the reader reaches the decoder and rejects the trailing bytes.
    log[0].signatures.pop();
    log[0].signatures[0] = "🎵".repeat(16_384);
    log[0].signatures[0].push('x');
    assert_eq!(
        verify_log(&log).err().as_deref(),
        Some("A signature of the entry is too long.")
    );
    log[0].signatures[0].pop();
    let decode_error = decode_keylog_entry(&log[0].bytes).unwrap_err();
    assert_eq!(verify_log(&log).unwrap_err(), decode_error);
    // Exactly 1 MiB passes the text budget, including surrogate pairs.
    log[0].signatures = vec!["🎵".repeat(16_384); 32];
    assert_eq!(verify_log(&log).unwrap_err(), decode_error);
    log[0].signatures.push("x".into());
    assert_eq!(
        verify_log(&log).unwrap_err(),
        "The signatures of the entry are too large in total."
    );
    log[0].signatures.push("x".repeat(32_769));
    assert_eq!(
        verify_log(&log).unwrap_err(),
        "A signature of the entry is too long."
    );
}

#[test]
fn inception_and_rotation_require_at_most_sixteen_distinct_devices() {
    use xpscapes_verifier::release_policy::{decode_keylog_entry, encode_keylog_entry};

    let entries = log_with_device_addition();
    for at in [0, entries.len() - 1] {
        let mut log = entries[..=at].to_vec();
        let mut entry = decode_keylog_entry(&log[at].bytes).unwrap();
        let device = entry.devices[0].clone();
        entry.devices.resize(16, device);
        log[at].bytes = encode_keylog_entry(&entry).unwrap();
        assert_eq!(
            verify_log(&log).err().as_deref(),
            Some("The entry does not have the fields of a key log entry.")
        );
        // Strict ordering is a form check. Use distinct values to exercise
        // the separate length cap, which precedes parsing each public key.
        entry.devices = (0..17).map(|i| format!("device-{i:02}")).collect();
        log[at].bytes = encode_keylog_entry(&entry).unwrap();
        assert_eq!(
            verify_log(&log).err().as_deref(),
            Some("An entry names more than 16 device keys.")
        );
    }
}

#[test]
fn the_next_rotation_key_limit_includes_sixteen() {
    use xpscapes_verifier::release_policy::{decode_keylog_entry, encode_keylog_entry};

    let mut log = log_with_device_addition();
    log.truncate(1);
    log[0].signatures.clear();
    let mut entry = decode_keylog_entry(&log[0].bytes).unwrap();
    entry.next = (0..16).map(|n| format!("sha384:{n:096x}")).collect();
    log[0].bytes = encode_keylog_entry(&entry).unwrap();
    assert_eq!(
        verify_log(&log).err().as_deref(),
        Some("The entry has the wrong number of signatures.")
    );
    entry.next.push(format!("sha384:{:096x}", 16));
    log[0].bytes = encode_keylog_entry(&entry).unwrap();
    assert_eq!(
        verify_log(&log).err().as_deref(),
        Some("An entry names more than 16 next rotation keys.")
    );
}

#[test]
fn rotation_devices_need_their_own_proofs_and_separate_roles() {
    use xpscapes_verifier::release_policy::{decode_keylog_entry, encode_keylog_entry};
    use xpscapes_verifier::sshsig::key_line;

    let mut with_addition = log_with_device_addition();
    let last = with_addition.len() - 1;
    assert!(last >= 2);
    let mut entry = decode_keylog_entry(&with_addition[last].bytes).unwrap();
    let before = decode_keylog_entry(&with_addition[last - 1].bytes).unwrap();
    assert!(entry
        .devices
        .iter()
        .any(|key| !before.devices.contains(key)));
    // The two signatures can arrive in either order.
    with_addition[last].signatures.reverse();
    assert!(verify_log(&with_addition).is_ok());
    with_addition[last].signatures.reverse();

    // The rotation alone is insufficient even when the recovery key signed.
    with_addition[last].signatures.truncate(1);
    assert_eq!(
        verify_log(&with_addition).err().as_deref(),
        Some("The entry has the wrong number of signatures.")
    );
    let repeated = with_addition[last].signatures[0].clone();
    with_addition[last].signatures.push(repeated);
    assert_eq!(
        verify_log(&with_addition).err().as_deref(),
        Some("A signature of the entry is missing or bad.")
    );

    // The fixture normally commits to the same recovery key for another rotation.
    // Change the next commitment to isolate the current-entry role check.
    entry.next = vec![format!("sha384:{}", "0".repeat(96))];
    entry
        .devices
        .push(key_line(&entry.reveals.as_ref().unwrap()[0]).unwrap());
    entry.devices.sort();
    entry.next_threshold = None;
    entry.next_required_suites = None;
    with_addition[last].bytes = encode_keylog_entry(&entry).unwrap();
    assert_eq!(
        verify_log(&with_addition).err().as_deref(),
        Some("The rotation key of an entry cannot be one of its device keys.")
    );
}

#[test]
fn conforms_to_policy_rotation_v1_vectors_and_mutations() {
    let path = repo_file("packages/protocol/test-vectors/policy-rotation-v1.json");
    let text = fs::read_to_string(&path).unwrap();
    let doc = parse_json(&text).unwrap();
    let project = doc.get("project").and_then(JsonValue::as_str).unwrap();
    let branch = doc.get("branch").and_then(JsonValue::as_str).unwrap();

    // 1. Verify every key log
    let logs_obj = doc.get("logs").and_then(JsonValue::as_object).unwrap();
    assert_eq!(logs_obj.len(), 65);
    assert_eq!(reader_vectors::check_refused_logs(&doc).unwrap(), 18);
    let mut verified_logs: BTreeMap<String, LogState> = BTreeMap::new();
    for (name, val) in logs_obj {
        let expected_person = val.get("person").and_then(JsonValue::as_str).unwrap();
        let entries = reader_vectors::log_entries(val, "entries").unwrap();
        let state = verify_log(&entries).unwrap_or_else(|e| panic!("log '{name}': {e}"));
        assert_eq!(state.person, expected_person, "log '{name}' person");
        verified_logs.insert(name.clone(), state);
    }

    // 2. All policy-rotate / policy-resolve records round-trip byte-for-byte with matching stmt1: & slot1:
    let records_obj = doc.get("records").and_then(JsonValue::as_object).unwrap();
    assert_eq!(records_obj.len(), 168);
    let mut record_bytes: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    for (name, val) in records_obj {
        let expected_id = val.get("id").and_then(JsonValue::as_str).unwrap();
        let expected_slot = val.get("slot").and_then(JsonValue::as_str).unwrap();
        let raw = from_hex(val.get("bytes").and_then(JsonValue::as_str).unwrap()).unwrap();
        assert_eq!(statement_id(&raw), expected_id, "record '{name}' stmt1:");
        let computed_slot = match decode_rotation(&raw) {
            Ok(rot) => {
                assert_eq!(
                    encode_rotation(&rot).unwrap(),
                    raw,
                    "record '{name}' rotation round-trip"
                );
                // Join signatures are inside the record. Check their format at
                // decode time, before looking up any owner's public history.
                let mut changed = rot.clone();
                if let Some(join) = changed.joins.first_mut() {
                    assert_eq!(join.signature.pop(), Some('\n'));
                    let bytes = encode_rotation(&changed).unwrap();
                    assert!(
                        decode_rotation(&bytes).is_err(),
                        "record '{name}' join format"
                    );
                }
                slot_of_rotation(&rot)
            }
            Err(_) => {
                let res = decode_resolve(&raw)
                    .unwrap_or_else(|e| panic!("record '{name}' decode failed: {e}"));
                assert_eq!(
                    encode_resolve(&res).unwrap(),
                    raw,
                    "record '{name}' resolve round-trip"
                );
                slot_of_resolve(&res)
            }
        };
        assert_eq!(computed_slot, expected_slot, "record '{name}' slot1:");

        // Negative mutation: truncated canonical record MUST fail both decoders
        if raw.len() > 1 {
            let trunc = &raw[..raw.len() - 1];
            assert!(decode_rotation(trunc).is_err() && decode_resolve(trunc).is_err());
        }
        record_bytes.insert(name.clone(), raw);
    }

    // 3. Parse all policies & exercise all followPolicy cases (forward + reversed input order)
    let mut policies: BTreeMap<String, OwnerPolicy> = BTreeMap::new();
    for (name, v) in doc.get("policies").and_then(JsonValue::as_object).unwrap() {
        policies.insert(name.clone(), reader_vectors::rotation_policy(v).unwrap());
    }

    let cases = doc.get("cases").and_then(JsonValue::as_array).unwrap();
    assert_eq!(cases.len(), 60);
    let empty_names: BTreeMap<String, String> = BTreeMap::new();
    for c in cases {
        let name = c.get("name").and_then(JsonValue::as_str).unwrap();
        let input = c.get("input").unwrap();
        let first = &policies[input.get("policy").and_then(JsonValue::as_str).unwrap()];
        let mut trusted: BTreeMap<String, LogState> = BTreeMap::new();
        for t in input.get("trusted").and_then(JsonValue::as_array).unwrap() {
            let st = verified_logs[t.as_str().unwrap()].clone();
            trusted.insert(st.person.clone(), st);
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
        let m_fwd = merge_logs(&trusted, &offered, &empty_names).unwrap();
        let m_rev = merge_logs(&trusted, &offered_rev, &empty_names).unwrap();
        assert_eq!(
            m_fwd.logs.keys().collect::<Vec<_>>(),
            m_rev.logs.keys().collect::<Vec<_>>(),
            "case '{name}' mergeLogs order invariance"
        );

        let recs: Vec<&[u8]> = input
            .get("records")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|r| record_bytes[r.as_str().unwrap()].as_slice())
            .collect();
        let mut recs_rev = recs.clone();
        recs_rev.reverse();
        let follow: Vec<String> = input
            .get("follow")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .map(|f| f.as_str().unwrap().to_owned())
            .collect();
        let expected_status = c
            .get("followPolicy")
            .unwrap()
            .get("status")
            .and_then(JsonValue::as_str)
            .unwrap();
        for (dir, list) in [("fwd", &recs), ("rev", &recs_rev)] {
            let walk = reader_vectors::walk_with_checkpoint(input, |checkpoint| {
                follow_policy(FollowInput {
                    first,
                    records: list,
                    logs: &m_fwd.logs,
                    project,
                    branch,
                    follow: &follow,
                    trust_follow: None,
                    checkpoint,
                })
            });
            let expected_reset = c.get("followPolicy").unwrap().get("reset").map(|value| {
                if *value == JsonValue::Null {
                    None
                } else {
                    Some(xpscapes_verifier::release_policy::Checkpoint::from_json(value).unwrap())
                }
            });
            let reset = match &walk {
                Walk::CannotVerify { reset, .. } => reset.as_ref(),
                _ => None,
            };
            assert_eq!(
                reset,
                expected_reset.as_ref(),
                "case '{name}' ({dir}) reset"
            );
            if let Walk::Invalid { reason } = &walk {
                assert_eq!(
                    Some(reason.as_str()),
                    c.get("followPolicy")
                        .unwrap()
                        .get("reason")
                        .and_then(JsonValue::as_str),
                    "case '{name}' ({dir}) invalid reason"
                );
            }
            let got_status = match walk {
                Walk::Valid { .. } => "valid",
                Walk::Conflict { .. } => "conflict",
                Walk::CannotVerify { .. } => "cannot-verify",
                Walk::Invalid { .. } => "invalid",
            };
            assert_eq!(
                got_status, expected_status,
                "case '{name}' ({dir}) walk status"
            );
        }
    }
}
