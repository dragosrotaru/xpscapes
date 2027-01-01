//! Offline ACVP signature verification samples from the NIST ACVP-Server.
//! See the README for the exact revision. Only published test data is used.
use crate::codec::{parse_json, JsonValue};
use crate::sha256::{from_hex, sha256, to_hex};
use crate::{mldsa, slhdsa};
use std::fs;

fn load(file: &str, digest: &str) -> JsonValue {
    let data = fs::read(format!("target/nist-acvp/{file}")).expect("see README for NIST data");
    assert_eq!(
        to_hex(&sha256(&data)),
        digest,
        "{file} differs from the published file"
    );
    parse_json(std::str::from_utf8(&data).unwrap()).unwrap()
}

fn list<'a>(doc: &'a JsonValue, key: &str) -> &'a [JsonValue] {
    doc.get(key).and_then(JsonValue::as_array).unwrap()
}

fn text<'a>(doc: &'a JsonValue, key: &str) -> &'a str {
    doc.get(key).and_then(JsonValue::as_str).unwrap()
}

fn check(prompt: JsonValue, expected: JsonValue, groups: &[(u32, &str, usize, usize)]) {
    for &(id, suite, total, passes) in groups {
        let find = |doc| {
            list(doc, "testGroups")
                .iter()
                .find(|g| g.get("tgId").and_then(JsonValue::as_f64) == Some(id.into()))
                .unwrap()
        };
        let setup = find(&prompt);
        assert_eq!(text(setup, "parameterSet"), suite);
        let external = match text(setup, "signatureInterface") {
            "external" => {
                assert_eq!(text(setup, "preHash"), "pure");
                true
            }
            "internal" => {
                assert_ne!(
                    setup.get("externalMu").and_then(JsonValue::as_bool),
                    Some(true)
                );
                false
            }
            _ => panic!("unexpected interface"),
        };
        let rows = list(setup, "tests");
        let answers = list(find(&expected), "tests");
        assert_eq!(rows.len(), total);
        assert_eq!(answers.len(), total);
        let mut accepted = 0;
        for (row, answer) in rows.iter().zip(answers) {
            let case = row.get("tcId").and_then(JsonValue::as_f64).unwrap();
            assert_eq!(answer.get("tcId").and_then(JsonValue::as_f64), Some(case));
            let bytes = |name| from_hex(text(row, name)).unwrap();
            let (pk, sig, msg) = (bytes("pk"), bytes("signature"), bytes("message"));
            let ok = match (suite, external) {
                ("ML-DSA-44" | "ML-DSA-65", true) => {
                    mldsa::verify(&pk, &sig, &msg, &bytes("context"))
                }
                ("ML-DSA-44" | "ML-DSA-65", false) => mldsa::verify_internal(&pk, &sig, &msg),
                ("SLH-DSA-SHAKE-192s", true) => slhdsa::verify(&pk, &sig, &msg, &bytes("context")),
                ("SLH-DSA-SHAKE-192s", false) => slhdsa::verify_internal(&pk, &sig, &msg),
                _ => panic!("unexpected suite"),
            };
            assert_eq!(
                Some(ok),
                answer.get("testPassed").and_then(JsonValue::as_bool),
                "{suite}, group {id}, case {case}"
            );
            accepted += usize::from(ok);
        }
        assert_eq!(accepted, passes);
    }
}

#[test]
#[ignore = "requires the pinned public ACVP files (see README)"]
fn nist_acvp_verification() {
    check(
        load(
            "ML-DSA-sigVer-FIPS204-prompt.json",
            "c079f98addbde09bb8a577fa37683fa592a32e82ea116f1de21c91eda8c8c9bb",
        ),
        load(
            "ML-DSA-sigVer-FIPS204-expectedResults.json",
            "09404115e6ae01df4d7da39d26923f5e7d0f4f4aa8337968e06151ec322e4013",
        ),
        &[
            (1, "ML-DSA-44", 15, 3),
            (3, "ML-DSA-65", 15, 3),
            (8, "ML-DSA-44", 15, 3),
            (10, "ML-DSA-65", 15, 3),
        ],
    );
    check(
        load(
            "SLH-DSA-sigVer-FIPS205-prompt.json",
            "42c00dcb860901b310ab6b3b3e25c6cb18d473306cb6a173a8675e93c88245ad",
        ),
        load(
            "SLH-DSA-sigVer-FIPS205-expectedResults.json",
            "f7a5744806df55bd603fbefc637f438756246f963cd5160c5596ec3c7919d3fe",
        ),
        &[
            (27, "SLH-DSA-SHAKE-192s", 14, 2),
            (35, "SLH-DSA-SHAKE-192s", 14, 2),
        ],
    );
}
