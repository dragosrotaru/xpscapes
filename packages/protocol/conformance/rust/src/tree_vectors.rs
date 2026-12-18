//! Adapter for tree1-v1. All public examples are required.
use std::fs;
use std::path::Path;
use xpscapes_verifier::codec::{decode_base64, parse_json, JsonValue as Json};
use xpscapes_verifier::sha256::{domain_sha256, from_hex, sha256, to_hex};
use xpscapes_verifier::tree::{
    listing_record, record, tar, unicode::Tables, Entry, Problem, MAX_ENTRIES, MAX_PATH,
};

fn text<'a>(item: &'a Json, key: &str) -> Result<&'a str, String> {
    item.get(key)
        .and_then(Json::as_str)
        .ok_or_else(|| format!("expected text in {key}"))
}

fn number(item: &Json, key: &str) -> Result<u64, String> {
    item.get(key)
        .and_then(Json::as_f64)
        .filter(|n| (0.0..=9_007_199_254_740_991.0).contains(n) && n.fract() == 0.0)
        .map(|n| n as u64)
        .ok_or_else(|| format!("expected a nonnegative integer in {key}"))
}

fn entry(row: &Json) -> Result<Entry, String> {
    let path = from_hex(text(row, "p")?)?;
    let mode = text(row, "m")?.to_owned();
    if row.get("h").is_some() {
        if row.get("b").is_some() {
            return Err("entry mixes a blob and a digest".into());
        }
        let digest = from_hex(text(row, "h")?)?
            .try_into()
            .map_err(|_| "expected a 32-byte blob digest")?;
        return Ok(Entry {
            path,
            mode,
            size: number(row, "s")?,
            digest,
        });
    }
    let bytes = if row.get("b").is_some() {
        from_hex(text(row, "b")?)?
    } else {
        Vec::new()
    };
    let mut value = Entry::blob(&path, &mode, &bytes);
    if row.get("s").is_some() {
        value.size = number(row, "s")?;
    }
    Ok(value)
}

fn entries(case: &Json) -> Result<Vec<Entry>, String> {
    if let Some(many) = case.get("many") {
        // One excess item / byte already proves the bound. Never allocate
        // arbitrary counts or widths from a compact expansion instruction.
        let count = number(many, "count")?.min(MAX_ENTRIES as u64 + 1) as usize;
        let pad = number(many, "pad")?.min(MAX_PATH as u64 + 1) as usize;
        let digest = sha256(b"");
        return Ok((0..count)
            .map(|i| Entry {
                path: format!("{i:0pad$}").into_bytes(),
                mode: "100644".into(),
                size: 0,
                digest,
            })
            .collect());
    }
    case.get("entries")
        .and_then(Json::as_array)
        .ok_or("missing entries")?
        .iter()
        .map(entry)
        .collect()
}

// A compact test case omits the zero tail. Check oversized archives from
// their declared length alone. Never allocate gigabytes for a negative case.
fn archive(input: &Json, tables: Option<&Tables>) -> Result<Result<Vec<Entry>, Problem>, String> {
    let n = number(input, "length")?;
    let bytes = decode_base64(text(input, "base64")?)?;
    if bytes.len() as u64 > n {
        return Err("archive prefix exceeds its declared size".into());
    }
    Ok(tar::entries_from_prefix(bytes, n, tables))
}

fn check(case: &Json, tables: Option<&Tables>) -> Result<(), String> {
    let needs = case
        .get("needs")
        .and_then(Json::as_array)
        .ok_or("expected needs list")?;
    if needs
        .iter()
        .any(|n| !matches!(n.as_str(), Some("normalize" | "fold")))
    {
        return Err("unknown tree1 prerequisite".into());
    }
    if !needs.is_empty() && tables.is_none() {
        return Err("missing Unicode 16 path tables".into());
    }
    let expected = case.get("expect").ok_or("missing expectation")?;
    let result = if let Some(tar) = case.get("tar") {
        archive(tar, tables)?
            .and_then(|files| record(&files, tables).map(|bytes| (bytes, Some(files.len()))))
    } else {
        let rows = entries(case)?;
        match text(case, "form")? {
            "tree" => record(&rows, tables),
            "listing" => listing_record(&rows, tables),
            other => return Err(format!("unknown form {other}")),
        }
        .map(|bytes| (bytes, None))
    };
    match result {
        Err(Problem::Skipped(why)) => return Err(format!("incomplete reader: {why}")),
        Err(Problem::Fault {
            code,
            text: message,
            collision_key,
        }) => {
            if expected.get("code").and_then(Json::as_str) != Some(code)
                || expected.get("text").and_then(Json::as_str) != Some(message.as_str())
            {
                return Err(format!("got {code}: {message}, expected {expected:?}"));
            }
            if let Some(keys) = expected.get("keys") {
                let key = to_hex(collision_key.ok_or("keys without a collision")?.as_bytes());
                let keys = keys.as_array().ok_or("expected keys array")?;
                if keys.len() != 2 || keys.iter().any(|k| k.as_str() != Some(key.as_str())) {
                    return Err(format!("collision key mismatch: {key}"));
                }
            }
        }
        Ok((bytes, count)) => {
            let id = format!("tree1:{}", domain_sha256("xpscapes:tree1", &bytes));
            if expected.get("id").and_then(Json::as_str) != Some(id.as_str()) {
                return Err(format!("got {id}, expected {expected:?}"));
            }
            if expected.get("record").is_some() && text(expected, "record")? != to_hex(&bytes) {
                return Err("canonical tree record differs".into());
            }
            if let Some(n) = count {
                if number(expected, "entries")? != n as u64 {
                    return Err(format!("archive produced {n} entries"));
                }
            }
        }
    }
    Ok(())
}

pub fn run(root: &Path) -> Result<(), String> {
    let base = root.join("packages/protocol");
    let path = base.join("test-vectors/tree1-v1.json");
    let doc = parse_json(&fs::read_to_string(path).map_err(|e| format!("tree1-v1: {e}"))?)?;
    let tables = Tables::load(
        &fs::read_to_string(base.join("data/unicode-16.0.0.json")).map_err(|e| e.to_string())?,
        text(&doc, "unicodeData")?,
    )?;
    let mut checked = 0;
    for section in ["valid", "refused", "tar"] {
        let items = doc
            .get(section)
            .and_then(Json::as_array)
            .filter(|items| !items.is_empty())
            .ok_or_else(|| format!("missing {section} examples"))?;
        for item in items {
            let name = text(item, "name")?;
            if (section == "tar") != item.get("tar").is_some() {
                return Err(format!("{name}: wrong example section"));
            }
            check(item, Some(&tables)).map_err(|e| format!("tree1 {name}: {e}"))?;
            checked += 1;
        }
    }
    println!("tree1-v1 checked {checked}, SKIPPED 0");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_public_tree_and_archive_cases() {
        run(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")).unwrap();
    }

    #[test]
    fn reads_raw_and_prehashed_entries_and_checks_the_expected_id() {
        let json = r#"{
            "form":"tree","needs":[],"entries":[{"p":"524541444d452e6d64","m":"100644","b":"68690a"},
                {"p":"6c696e6b","m":"120000","b":"524541444d452e6d64"},
                {"p":"72756e2e7368","m":"100755","b":"23212f62696e2f73680a"},
                {"p":"73616d652e747874","m":"100644","s":9,"h":"b335630551682c19a781afebcf4d07bf978fb1f8ac04c6bf87428ed5106870f5"}],
            "expect":{"id":"tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38"}}"#;
        check(&parse_json(json).unwrap(), None).unwrap();
        let altered = json.replace("120000", "100644");
        assert!(check(&parse_json(&altered).unwrap(), None).is_err());
    }

    #[test]
    fn checks_full_text_and_keys_and_reports_unsupported_inputs() {
        let json = r#"{"form":"tree","needs":[],"entries":[{"p":"41","m":"100644"},{"p":"61","m":"100644"}],"expect":{"code":"collision","text":"The paths a and A are one path on a disk that ignores case, the Unicode form or some invisible characters.","keys":["61","61"]}}"#;
        check(&parse_json(json).unwrap(), None).unwrap();
        assert!(check(
            &parse_json(&json.replace("a and A", "A and a")).unwrap(),
            None
        )
        .is_err());
        assert!(check(
            &parse_json(&json.replace("\"61\",\"61\"", "\"62\",\"62\"")).unwrap(),
            None
        )
        .is_err());
        for json in [
            r#"{"needs":["normalize"]}"#,
            r#"{"needs":["fold"]}"#,
            r#"{"tar":{}}"#,
        ] {
            assert!(check(&parse_json(json).unwrap(), None).is_err());
        }
        let many = parse_json(r#"{"many":{"count":2,"pad":3}}"#).unwrap();
        assert_eq!(entries(&many).unwrap()[1].path, b"001");
    }
}
