use std::fs;
use std::path::PathBuf;

use xpscapes_protocol::codec::{decode_base64, encode_base64, parse_json, JsonValue};
use xpscapes_protocol::sshsig::{read_public_key, verify_signature, SshSigPolicy, SshSigResult};
use xpscapes_protocol::venue::{
    decode_venue_record, derive_venue_id_from_genesis, encode_venue_body, parse_iso_ms,
    verify_signed_venue_statement, SignedVenueStatement, VenueBody, VenueItem, VenueSigner,
};

fn test_vectors_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/test-vectors")
}

#[test]
fn verifies_real_sshsig_and_pq_hybrid_vectors_from_protocol_package() {
    let raw = fs::read_to_string(test_vectors_dir().join("sshsig-v1.json")).unwrap();
    let doc = parse_json(&raw).unwrap();
    let vectors = doc.get("vectors").and_then(JsonValue::as_array).unwrap();
    assert!(!vectors.is_empty());

    let mut verified_good = 0usize;
    let mut rejected_tampered = 0usize;
    for v in vectors {
        let name = v.get("name").and_then(JsonValue::as_str).unwrap_or("");
        if !matches!(
            name,
            "ed25519: good" | "mldsa44-ed25519: good" | "sk-ed25519: touch and PIN"
        ) {
            continue;
        }
        let armored = v.get("signature").and_then(JsonValue::as_str).unwrap();
        let key_str = v.get("publicKey").and_then(JsonValue::as_str).unwrap();
        let ns = v.get("namespace").and_then(JsonValue::as_str).unwrap();
        let msg = decode_base64(v.get("message").and_then(JsonValue::as_str).unwrap()).unwrap();
        let pk = read_public_key(key_str).unwrap();
        let is_sk = name.starts_with("sk-");
        let policy = SshSigPolicy {
            namespace: ns.to_owned(),
            key: pk.blob,
            application: "ssh:xpscapes".to_owned(),
            present: is_sk,
            verified: is_sk,
            counter_above: None,
        };

        assert!(
            matches!(verify_signature(armored, &msg, &policy), SshSigResult::Valid { .. }),
            "expected valid signature for {name}"
        );
        verified_good += 1;

        // Flip 1 byte in message -> MUST reject!
        let mut tampered = msg.clone();
        tampered[0] ^= 0x01;
        assert!(
            matches!(
                verify_signature(armored, &tampered, &policy),
                SshSigResult::Invalid(_)
            ),
            "expected tampered message rejection for {name}"
        );
        rejected_tampered += 1;
    }
    assert_eq!(verified_good, 3);
    assert_eq!(rejected_tampered, 3);
}

#[test]
fn venue_genesis_id_and_tamper_rejection() {
    let body = VenueBody {
        v: 1,
        kind: "venue".into(),
        venue: None,
        sequence: 0,
        previous: None,
        curator: format!("keylog1:{}", "1".repeat(64)),
        title: "Official Venue".into(),
        description: "Verified Scapes".into(),
        max_per_author: 3,
        items: vec![VenueItem {
            release: format!("stmt1:{}", "2".repeat(64)),
            project: "first-light".into(),
            branch: "main".into(),
            manifest: "sha256:6a56da397b71c4bf66dd4ba5a00717641ccf0bdc232a1094cc4c3d7bb23884f0"
                .into(),
            author: format!("keylog1:{}", "3".repeat(64)),
            title: Some("First Light".into()),
            topic: Some("starter".into()),
            note: None,
            hints: Some(vec![format!("nodekey1:{}", "4".repeat(64))]),
            kind: None,
            slug: None,
            version: None,
            license: None,
            tags: None,
        }],
        issued: "2026-06-01T00:00:00Z".into(),
        expires: "2026-06-15T00:00:00Z".into(),
    };
    let genesis_bytes = encode_venue_body(&body).unwrap();
    let id = derive_venue_id_from_genesis(&genesis_bytes);
    let now_ms = parse_iso_ms("2026-06-05T00:00:00Z", "now").unwrap();
    let rec = decode_venue_record(&genesis_bytes, now_ms).unwrap();
    assert_eq!(rec.venue, id);

    // Flipping any byte changes genesis venue1 ID and breaks signature verification
    let mut tampered = genesis_bytes.clone();
    tampered[0] ^= 0x01;
    assert_ne!(derive_venue_id_from_genesis(&tampered), id);

    let bad_stmt = SignedVenueStatement {
        record_bytes_base64: encode_base64(&tampered),
        signer: VenueSigner {
            key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
                .into(),
            keylog: format!("keylog1:{}", "1".repeat(64)),
            signature: "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----".into(),
        },
    };
    let err = verify_signed_venue_statement(&bad_stmt, None, now_ms, false, |_| None).unwrap_err();
    assert_eq!(err.http_status(), 403);
}
