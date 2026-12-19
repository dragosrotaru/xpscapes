//! Check the exact form decisions and derived IDs of shared scope records.
use super::{field, list, nullable};
use std::collections::BTreeSet;
use xpscapes_verifier::{codec::JsonValue as Json, scope::load_bootstrap, sha256::from_hex};

type ResultOf<T> = Result<T, String>;

fn same(matches: bool, part: &str) -> ResultOf<()> {
    if matches {
        Ok(())
    } else {
        Err(format!("different {part}"))
    }
}

fn fields(v: &Json, expected: &[&str]) -> ResultOf<()> {
    let object = v.as_object().ok_or("expected an object")?;
    same(
        object.len() == expected.len() && expected.iter().all(|name| v.get(name).is_some()),
        "response fields",
    )
}

fn distinct_keys(v: &Json) -> ResultOf<()> {
    match v {
        Json::Object(pairs) => {
            let mut seen = BTreeSet::new();
            for (k, item) in pairs {
                if !seen.insert(k) {
                    return Err("duplicate JSON field".into());
                }
                distinct_keys(item)?;
            }
        }
        Json::Array(items) => {
            for item in items {
                distinct_keys(item)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Match both the decision and the reason. A rejected form never
/// contributes a derived ID, slot or first policy.
pub(super) fn check_forms(doc: &Json) -> ResultOf<usize> {
    use xpscapes_verifier::scope::{decode_grant, decode_head, decode_revoke, head_signatures};
    distinct_keys(doc)?;
    let mut total = 0;
    for kind in ["grants", "revokes", "heads", "bootstraps"] {
        let rows = list(doc, kind)?;
        let mut seen = BTreeSet::new();
        if rows.is_empty() {
            return Err(format!("missing {kind} examples"));
        }
        for row in rows {
            let name = field(row, "name")?;
            if !seen.insert(name) {
                return Err(format!("duplicate {kind} name"));
            }
            let bytes = from_hex(field(row, "bytes")?)?;
            let mut keys = vec!["name", "bytes", "refusal"];
            let result = match kind {
                "grants" | "revokes" => {
                    let form = if kind == "grants" {
                        decode_grant(&bytes)
                    } else {
                        decode_revoke(&bytes)
                    };
                    form.map(|r| vec![("slot", r.slot()), ("id", r.id)])
                }
                "heads" => {
                    keys.push("signatures");
                    head_signatures(row.get("signatures").ok_or("missing signature list")?)
                        .and_then(|items| decode_head(&bytes, &items))
                        .map(|h| vec![("id", h.id)])
                }
                "bootstraps" => load_bootstrap(&bytes).map(|pin| vec![("chain", pin.first.id)]),
                _ => unreachable!(),
            };
            match (result, nullable(row, "refusal")?) {
                (Ok(derived), None) => {
                    for (key, actual) in derived {
                        keys.push(key);
                        if field(row, key)? != actual {
                            return Err(format!("{kind} {name}: different {key}"));
                        }
                    }
                }
                (Err(actual), Some(want)) if actual == want => {}
                _ => return Err(format!("{kind} {name}: different form decision or refusal")),
            }
            fields(row, &keys)?;
            total += 1;
        }
    }
    Ok(total)
}
