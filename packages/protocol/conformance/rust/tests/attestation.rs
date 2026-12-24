//! Independent replay of the public OpenSSH attestation cases.
//! Expected values are assertions only. No trust decisions use fixture names.

use xpscapes_verifier::attestation::{
    verify_sk_attestation, AttestationOptions, AttestationResult, AttestationRoot,
    ClientDataHashMode,
};
use xpscapes_verifier::codec::{decode_base64, parse_json, JsonValue};

fn vectors() -> JsonValue {
    parse_json(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../test-vectors/attestation-v1.json"
    )))
    .unwrap()
}

#[path = "../src/attestation_vectors.rs"]
mod attestation_vectors;

fn options<'a>(case: &'a JsonValue, roots: &'a [AttestationRoot]) -> AttestationOptions<'a> {
    attestation_vectors::options(case, roots).unwrap()
}

#[test]
fn shared_attestation_cases() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    attestation_vectors::run(&root).unwrap();
}

#[test]
fn roots_are_explicit_and_unknown_issuers_still_require_proof() {
    let vectors = vectors();
    let case = &vectors.get("cases").unwrap().as_array().unwrap()[0];
    let item = case.get("item").unwrap();
    let mut policy = options(case, &[]);
    assert!(matches!(
        verify_sk_attestation(item, &policy),
        AttestationResult::UnrecognizedRoot { .. }
    ));
    policy.client_data_hash_mode = match policy.client_data_hash_mode {
        ClientDataHashMode::Raw => ClientDataHashMode::Sha256,
        ClientDataHashMode::Sha256 => ClientDataHashMode::Raw,
    };
    assert!(matches!(
        verify_sk_attestation(item, &policy),
        AttestationResult::Invalid { .. }
    ));

    let mut roots = attestation_vectors::roots(&vectors).unwrap();
    roots.push(AttestationRoot {
        name: "Malformed".into(),
        der: vec![0x30, 0],
    });
    assert!(matches!(
        verify_sk_attestation(item, &options(case, &roots)),
        AttestationResult::Invalid { .. }
    ));
}

#[test]
fn reject_ambiguous_item_and_mismatched_application() {
    let vectors = vectors();
    let case = &vectors.get("cases").unwrap().as_array().unwrap()[0];
    let item = case.get("item").unwrap();
    let mut fields = item.as_object().unwrap().to_vec();
    fields.push(fields[0].clone());
    let mut policy = options(case, &[]);
    assert!(matches!(
        verify_sk_attestation(&JsonValue::Object(fields), &policy),
        AttestationResult::Invalid { .. }
    ));
    policy.application = "ssh:other";
    assert!(matches!(
        verify_sk_attestation(item, &policy),
        AttestationResult::Invalid { .. }
    ));
}

#[test]
fn a_matching_issuer_must_verify_the_signature_at_every_hop() {
    use xpscapes_verifier::codec::encode_base64;
    let vectors = vectors();
    let roots = attestation_vectors::roots(&vectors).unwrap();
    let cases = vectors.get("cases").unwrap().as_array().unwrap();
    for case in &cases[..2] {
        let mut item = case.get("item").unwrap().clone();
        let JsonValue::Object(fields) = &mut item else {
            panic!("missing attestation fields")
        };
        if let Some((_, JsonValue::Array(chain))) =
            fields.iter_mut().find(|(k, _)| k == "intermediatesBase64")
        {
            let mut bytes = decode_base64(chain[0].as_str().unwrap()).unwrap();
            *bytes.last_mut().unwrap() ^= 1;
            chain[0] = JsonValue::String(encode_base64(&bytes));
        } else {
            let (_, blob) = fields.iter_mut().find(|(k, _)| k == "blobBase64").unwrap();
            let mut bytes = decode_base64(blob.as_str().unwrap()).unwrap();
            let end = |start: usize| {
                start + 4 + u32::from_be_bytes(bytes[start..start + 4].try_into().unwrap()) as usize
            };
            let cert_end = end(end(0));
            bytes[cert_end - 1] ^= 1;
            *blob = JsonValue::String(encode_base64(&bytes));
        }
        assert!(matches!(
            verify_sk_attestation(&item, &options(case, &roots)),
            AttestationResult::Invalid { .. }
        ));
    }
}
