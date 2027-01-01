use super::*;
use crate::sha256::{keylog_id, policy_id_from_bytes};

fn root() -> RootRef {
    RootRef {
        project: "xp".into(),
        branch: "main".into(),
        chain: policy_id_from_bytes(b"first"),
    }
}

pub(super) fn record(grant: bool) -> BTreeMap<&'static str, Value> {
    let mut r = BTreeMap::from([
        ("v", Value::Int(1)),
        (
            "kind",
            Value::Str(if grant { "scope-grant" } else { "scope-revoke" }.into()),
        ),
        ("root", root().value()),
        ("rootVersion", Value::Int(1)),
        ("project", Value::Str("software:xp-cli".into())),
        ("branch", Value::Str("main".into())),
        ("previous", Value::Str(statement_id(b"before"))),
        ("validThrough", Value::Null),
    ]);
    if grant {
        let people = Value::List(vec![Value::Str(keylog_id(b"delegate"))]);
        r.insert(
            "delegate",
            c_record(
                "map@1",
                [("owners", people.clone()), ("threshold", Value::Int(1))],
            )
            .unwrap(),
        );
        r.insert(
            "rotation",
            c_record(
                "map@1",
                [("allowedOwners", people), ("minThreshold", Value::Int(1))],
            )
            .unwrap(),
        );
        r.insert("expires", Value::Str("2027-05-01T12:00:00Z".into()));
    }
    r
}

pub(super) fn bytes(record: BTreeMap<&str, Value>) -> Vec<u8> {
    encode_canonical(&c_record("map@1", record).unwrap()).unwrap()
}

#[test]
fn reserved_names_do_not_fall_back_to_plain_ownership() {
    for value in [
        "software:",
        "software:.x",
        "registry:Doc",
        "registry:bad/name",
        "registry:λ",
    ] {
        assert_eq!(reader_of(value), Reader::Bad);
    }
    assert_eq!(reader_of("project1:iris"), Reader::Plain);
    assert_eq!(
        reader_of("software:a_0-2.bin"),
        Reader::Scoped(Role::Software)
    );
    assert_eq!(reader_of("registry:1"), Reader::Scoped(Role::Registry));
}

#[test]
fn grant_and_revoke_compete_for_one_slot_on_one_root() {
    let grant = decode_grant(&bytes(record(true))).unwrap();
    let revoke = decode_revoke(&bytes(record(false))).unwrap();
    assert_eq!(grant.slot(), revoke.slot());
    assert_ne!(grant.id, revoke.id);
    assert!(grant.grant.is_some() && revoke.grant.is_none());
    let mut other = grant.clone();
    other.root.chain = policy_id_from_bytes(b"another root");
    assert_ne!(grant.slot(), other.slot());
    other = grant.clone();
    other.previous = None;
    assert_ne!(grant.slot(), other.slot());
    let mut revoke = record(false);
    revoke.insert("previous", Value::Null);
    assert_eq!(decode_revoke(&bytes(revoke)).unwrap_err(), LINK_ERROR);
}

#[test]
fn grant_checks_shape_before_following_a_policy() {
    let bad_cut = c_record(
        "map@1",
        [
            ("project", Value::Str("registry:other".into())),
            ("branch", Value::Str("main".into())),
            ("id", Value::Str(statement_id(b"release"))),
            ("sequence", Value::Int(0)),
        ],
    )
    .unwrap();
    let wrong_bounds = c_record(
        "map@1",
        [
            ("minThreshold", Value::Int(1)),
            (
                "allowedOwners",
                Value::List(vec![Value::Str(keylog_id(b"unrelated"))]),
            ),
        ],
    )
    .unwrap();
    for (k, v, reason) in [
        ("unknown", Value::Null, GRANT_FORM),
        ("project", Value::Sym("software:project".into()), GRANT_FORM),
        ("rootVersion", Value::Num(1.0), GRANT_FORM),
        ("rootVersion", Value::Int(i64::MAX), GRANT_FORM),
        ("expires", Value::Str("e\u{301}".into()), GRANT_FORM),
        ("project", Value::Str("project1:iris".into()), ROLE_ERROR),
        ("rootVersion", Value::Int(MAX_VERSION + 1), LINK_ERROR),
        ("previous", Value::Str(keylog_id(b"person")), LINK_ERROR),
        ("validThrough", bad_cut, CUT_ERROR),
        ("delegate", Value::Null, DELEGATE_ERROR),
        ("rotation", wrong_bounds, BOUNDS_ERROR),
        (
            "expires",
            Value::Str("2027-02-29T00:00:00Z".into()),
            "The end date is not a time in the form YYYY-MM-DDTHH:MM:SSZ.",
        ),
    ] {
        let mut r = record(true);
        r.insert(k, v);
        assert_eq!(decode_grant(&bytes(r)).unwrap_err(), reason);
    }
    let mut bad_revoke = record(false);
    bad_revoke.insert("project", Value::Str("plain".into()));
    assert_eq!(decode_revoke(&bytes(bad_revoke)).unwrap_err(), REVOKE_FORM);
    let mut r = record(true);
    r.remove("rotation");
    assert_eq!(decode_grant(&bytes(r)).unwrap_err(), GRANT_FORM);
}

#[test]
fn a_head_lists_each_place_once_in_order() {
    let entry = |p: &str, tip: &str| {
        c_record(
            "map@1",
            [
                ("project", Value::Str(p.into())),
                ("branch", Value::Str("main".into())),
                ("tip", Value::Str(statement_id(tip.as_bytes()))),
                ("delegateTop", Value::Null),
            ],
        )
        .unwrap()
    };
    let a = entry("registry:nodes", "first");
    let b = entry("software:xp-cli", "second");
    let c = entry("software:xp-cli", "third");
    let valid = head_entries(&Value::List(vec![a.clone(), b.clone()])).unwrap();
    assert_eq!(valid.len(), 2);
    assert!(valid.iter().all(|e| e.delegate_top.is_none()));
    for bad in [
        vec![],
        vec![b.clone(), a],
        vec![b, c],
        vec![entry("demo", "edge")],
    ] {
        assert_eq!(head_entries(&Value::List(bad)).unwrap_err(), SCOPES_ERROR);
    }
}

#[test]
fn bootstrap_verifies_both_roles_and_requires_their_histories_in_person_order() {
    use crate::codec::{encode_base64, parse_json};
    use crate::release_policy::{policy_content_to_canonical, policy_id, HeadSigners};
    use crate::sha256::from_hex;
    use std::path::Path;

    // Use the same two public signed inceptions that the handover example checks.
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/protocol/test-vectors/policy-rotation-v1.json");
    let doc = parse_json(&std::fs::read_to_string(path).unwrap()).unwrap();
    let logs = doc.get("logs").unwrap();
    let entry = |name| {
        let log = logs.get(name).unwrap();
        let id = log.get("person").unwrap().as_str().unwrap().to_owned();
        let first = &log.get("entries").unwrap().as_array().unwrap()[0];
        let bytes = from_hex(first.get("bytes").unwrap().as_str().unwrap()).unwrap();
        let signatures = first
            .get("signatures")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|s| Value::Str(s.as_str().unwrap().into()))
            .collect();
        let record = c_record(
            "map@1",
            [
                ("bytes", Value::Str(encode_base64(&bytes))),
                ("signatures", Value::List(signatures)),
            ],
        )
        .unwrap();
        (id, record)
    };
    let mut people = [entry("transfer A before"), entry("transfer C")];
    let first = PolicyContent {
        owners: vec![people[0].0.clone()],
        threshold: 1,
        chain: None,
        version: None,
        head_signers: Some(HeadSigners {
            owners: vec![people[1].0.clone()],
            threshold: 1,
        }),
        required_suites: None,
        require_attested: None,
        require_source_tree: None,
        forbid_guardians: None,
    };
    let build = |rows: &[(String, Value)]| {
        bytes(BTreeMap::from([
            ("v", Value::Int(1)),
            ("project", Value::Str("xp".into())),
            ("branch", Value::Str("main".into())),
            ("first", policy_content_to_canonical(&first).unwrap()),
            (
                "logs",
                Value::List(rows.iter().map(|(_, v)| v.clone()).collect()),
            ),
        ]))
    };
    people.sort_by(|a, b| a.0.cmp(&b.0));
    let pin = load_bootstrap(&build(&people)).unwrap();
    assert_eq!(pin.first.id, policy_id(&first).unwrap());
    assert_eq!(pin.logs.len(), 2);
    assert_eq!(pin.logs[0].person, people[0].0);
    assert_eq!(pin.logs[1].person, people[1].0);
    assert!(load_bootstrap(&build(&people[0..1])).is_err());
    people.reverse();
    assert!(load_bootstrap(&build(&people)).is_err());
    people[0] = people[1].clone();
    assert!(load_bootstrap(&build(&people)).is_err());
}

#[test]
fn a_file_with_extra_or_missing_signature_fields_is_not_a_head() {
    use crate::codec::parse_json;
    for bad in [
        r#"[{"person":"reader","key":"device","signature":"text","other":true}]"#,
        r#"[{"person":"reader","key":"device","signature":false}]"#,
        r#"[{"person":"reader","key":"device","key":"other"}]"#,
        r#"[]"#,
    ] {
        assert_eq!(
            head_signatures(&parse_json(bad).unwrap()).unwrap_err(),
            HEAD_FORM
        );
    }
}
