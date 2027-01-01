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

#[test]
fn ts_rust_bit_for_bit_ecosystem_golden_vectors() {
    use xpscapes_protocol::lock::{read_lockfile_json, serialize_lockfile_json};
    use xpscapes_protocol::pkg::{derive_package_id, encode_package_record, read_package_record};
    use xpscapes_protocol::prompt::{derive_prompt_id, encode_prompt_body, read_prompt_body};
    use xpscapes_protocol::sha256::{from_hex, to_hex};

    // 1. Golden `xpscapes-pkg@1` record generated by TS `encodePackageRecord` + `derivePackageId`
    let ts_pkg_hex = "28363a736d617040312831343a6b6172636869766544696765737437323a747368613235363a646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464642928373a6b617574686f7237333a746b65796c6f67313a616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161612928383a6b6578706972657332313a74323032362d30372d30315430303a30303a30305a2928373a6b69737375656432313a74323032362d30362d30315430303a30303a30305a2928353a6b6b696e64383a747061636b6167652928393a6b6d616e696665737428363a736d617040312831323a6b6174747269627574696f6e28363a736d6170403128373a6b617574686f7231383a7453747564696f20436f6c6c6563746976652928373a6b706572736f6e37333a746b65796c6f67313a616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161612928383a6b736f75726365732828363a736d6170403128373a6b617574686f7231303a744453502047726f75702928363a6b6c6162656c31323a744d6f64616c2050617065722928383a6b6c6963656e736531393a7465787465726e616c2d7265666572656e63652928343a6b75726c33303a7468747470733a2f2f6473702e6578616d706c652e6f72672f6d6f64616c2929292929292831333a6b6361706162696c69746965732831343a74766f6963652f72696e6773403129292831333a6b646570656e64656e6369657328363a736d617040312831373a6b40636f72652f6d6174682d7574696c73373a745e312e302e302929292831323a6b6465736372697074696f6e33303a744d6f64616c207265736f6e61746f7220766f69636520706c7567696e2e292831323a6b656e747279706f696e747328363a736d6170403128353a6b7761736d31363a74646973742f72696e67732e7761736d29292928373a6b666f726d617431353a7478707363617065732d706b6740312928353a6b6b696e64373a74706c7567696e2928383a6b6c6963656e7365343a744d49542928353a6b6e616d6531323a7472696e67732d766f696365292831313a6b7265666572656e6365732828363a736d6170403128353a6b6b696e64353a74646f63732928363a6b6e6f74657331353a74536565206368617074657220322e292831303a6b7075626c6973686572373a7453747564696f2928363a6b7469746c65373a744d616e75616c2928343a6b75726c33313a7468747470733a2f2f646f63732e6578616d706c652e6f72672f72696e6773292928363a736d6170403128353a6b6b696e64383a747061636b6167652928343a6b72656631373a7440636f72652f6d6174682d7574696c732928363a6b7469746c6531303a7442617365204d6174682929292928393a6b726571756972657328363a736d617040312831303a6b7363617065436f7265373a745e322e302e3029292928383a6b72756e74696d65353a747761736d2928353a6b7461677328363a74617564696f31303a747265736f6e61746f72292928363a6b7469746c6532323a7452696e6773205265736f6e61746f7220566f6963652928383a6b76657273696f6e31333a74312e322e332d626574612e3129292928383a6b7061636b616765313a7a2928393a6b70726576696f7573313a7a2928393a6b73657175656e6365393a6900000000000000002928353a6b7472656537313a7474726565313a636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363632928323a6b76393a6900000000000000012929";
    let ts_pkg_id = "pkg1:77cd39f1e3d6a0a55cc6463d7c9666804ae44a389be9e0cea68be4ea219d4303";
    let ts_pkg_bytes = from_hex(ts_pkg_hex).unwrap();
    let decoded_pkg = read_package_record(&ts_pkg_bytes).unwrap();
    assert_eq!(decoded_pkg.package, ts_pkg_id);
    assert_eq!(derive_package_id(&ts_pkg_bytes), ts_pkg_id);
    let reencoded_pkg = encode_package_record(&decoded_pkg.body).unwrap();
    assert_eq!(to_hex(&reencoded_pkg), ts_pkg_hex);

    // 2. Golden `xpscapes-prompt@1` record generated by TS `encodePromptBody` + `derivePromptId`
    let ts_prompt_hex = "28363a736d617040312831313a6b6174746163686d656e7428363a736d6170403128373a6b6272616e6368353a746d61696e2928393a6b6d616e696665737437323a747368613235363a646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464642928383a6b70726f6a65637431323a7466697273742d6c696768742928383a6b72656c6561736537313a7473746d74313a626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262622928353a6b736c756731323a7466697273742d6c696768742928363a6b7469746c6531323a744669727374204c6967687429292928373a6b617574686f7237333a746b65796c6f67313a616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161612928373a6b69737375656432313a74323032362d30362d30315430303a30303a30305a2928353a6b6b696e64373a7470726f6d70742928393a6b7061636b616765732837303a74706b67313a37376364333966316533643661306135356363363436336437633936363638303461653434613338396265396530636561363862653465613231396434333033292928373a6b736b696c6c732832313a744073747564696f2f70616c2d6c69676874696e67292928353a6b7461677328383a74616d6269656e74353a746461776e292928353a6b7465787436313a744275696c64206120736c6f7720322d7363656e652050616c2053636170650a776974682067656e746c65204c464f20616d626572207377656c6c732e2928363a6b7469746c6531363a745761726d204461776e2053747564792928323a6b76393a690000000000000001292831313a6b7669736962696c697479363a7476656e75652929";
    let ts_prompt_id = "prompt1:0e1b34fb4c81090296a835c7106f74fe11be092f77390534831742198c38da8a";
    let ts_prompt_bytes = from_hex(ts_prompt_hex).unwrap();
    let decoded_prompt = read_prompt_body(&ts_prompt_bytes).unwrap();
    assert_eq!(derive_prompt_id(&ts_prompt_bytes), ts_prompt_id);
    let reencoded_prompt = encode_prompt_body(&decoded_prompt).unwrap();
    assert_eq!(to_hex(&reencoded_prompt), ts_prompt_hex);

    // 3. Golden multi-artifact `xpscapes-venue@1` record generated by TS `encodeRecord`
    let ts_venue_hex = "28363a736d6170403128383a6b63757261746f7237333a746b65796c6f67313a61616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161292831323a6b6465736372697074696f6e32373a74437572617465642053636170657320616e6420536b696c6c732e2928383a6b6578706972657332313a74323032362d30362d32305430303a30303a30305a2928373a6b69737375656432313a74323032362d30362d30315430303a30303a30305a2928363a6b6974656d732828363a736d6170403128373a6b617574686f7237333a746b65796c6f67313a616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161612928373a6b6272616e6368353a746d61696e2928363a6b68696e74732837343a746e6f64656b6579313a66666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666292928353a6b6b696e64373a74706c7567696e2928383a6b6c6963656e7365343a744d49542928393a6b6d616e696665737437323a747368613235363a646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464642928383a6b70726f6a65637431323a7472696e67732d766f6963652928383a6b72656c6561736537313a7473746d74313a626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262622928353a6b736c756731323a7472696e67732d766f6963652928353a6b7461677328363a74617564696f31303a747265736f6e61746f72292928363a6b7469746c6532323a7452696e6773205265736f6e61746f7220566f6963652928383a6b76657273696f6e31333a74312e322e332d626574612e312929292928353a6b6b696e64363a7476656e7565292831333a6b6d6178506572417574686f72393a6900000000000000022928393a6b70726576696f7573313a7a2928393a6b73657175656e6365393a6900000000000000002928363a6b7469746c6532313a744d756c74692d41727469666163742056656e75652928323a6b76393a6900000000000000012928363a6b76656e7565313a7a2929";
    let ts_venue_id = "venue1:811709c9d20fb94ab42b6978e675838922146e5b453e7b9b57926f20badbe4d9";
    let ts_venue_bytes = from_hex(ts_venue_hex).unwrap();
    let now_ms = parse_iso_ms("2026-06-05T00:00:00Z", "now").unwrap();
    let decoded_venue = decode_venue_record(&ts_venue_bytes, now_ms).unwrap();
    assert_eq!(decoded_venue.venue, ts_venue_id);
    assert_eq!(derive_venue_id_from_genesis(&ts_venue_bytes), ts_venue_id);
    let reencoded_venue = encode_venue_body(&decoded_venue.body).unwrap();
    assert_eq!(to_hex(&reencoded_venue), ts_venue_hex);

    // 4. Golden `xpscapes-lock@1` JSON generated by TS `serializeLockfile`
    let ts_lock_json = "{\n  \"format\": \"xpscapes-lock@1\",\n  \"channels\": {\n    \"studio\": {\n      \"venue\": \"venue1:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\",\n      \"label\": \"Studio Official\",\n      \"nodeHints\": [\n        \"nodekey1:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff\"\n      ]\n    }\n  },\n  \"packages\": [\n    {\n      \"ref\": \"@studio/rings-voice\",\n      \"name\": \"rings-voice\",\n      \"kind\": \"plugin\",\n      \"version\": \"1.2.3-beta.1\",\n      \"author\": \"keylog1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\n      \"release\": \"stmt1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\n      \"tree\": \"tree1:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\n      \"manifest\": \"sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\n      \"license\": \"MIT\",\n      \"attribution\": {\n        \"author\": \"Studio Collective\",\n        \"person\": \"keylog1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"\n      },\n      \"venue\": \"venue1:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\",\n      \"venueIssue\": \"stmt1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\n      \"channel\": \"studio\"\n    }\n  ]\n}\n";
    let decoded_lock = read_lockfile_json(ts_lock_json).unwrap();
    let reserialized_lock = serialize_lockfile_json(&decoded_lock).unwrap();
    assert_eq!(reserialized_lock, ts_lock_json);
}
