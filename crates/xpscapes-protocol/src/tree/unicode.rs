//! Unicode 16 path rules. The shared tables supply scalar folds and ranges.
//! This reader provides canonical normalization independently.
use super::normalize::{nfc, nfd};
use crate::codec::{parse_json, JsonValue as Json};
use crate::sha256::{sha256, to_hex};
use std::collections::{BTreeMap, BTreeSet};

type Ranges = Vec<(u32, u32)>;

pub struct Tables {
    assigned: Ranges,
    escapes: Ranges,
    hfs: BTreeSet<char>,
    georgian: Ranges,
    fold: BTreeMap<char, String>,
}

fn field<'a>(object: &'a Json, key: &str) -> Result<&'a Json, String> {
    object
        .get(key)
        .ok_or_else(|| format!("missing Unicode field {key}"))
}

fn integer(v: &Json) -> Result<u32, String> {
    v.as_f64()
        .filter(|n| n.fract() == 0.0 && (0.0..=0x10ffff as f64).contains(n))
        .map(|n| n as u32)
        .ok_or_else(|| "invalid Unicode range endpoint".to_owned())
}

fn ranges(value: &Json) -> Result<Ranges, String> {
    let mut rows = Vec::new();
    for row in value.as_array().ok_or("expected Unicode ranges")? {
        let Some([lo, hi]) = row.as_array() else {
            return Err("bad Unicode range".into());
        };
        let (lo, hi) = (integer(lo)?, integer(hi)?);
        if lo > hi || rows.last().is_some_and(|&(_, end)| end >= lo) {
            return Err("overlapping Unicode ranges".into());
        }
        rows.push((lo, hi));
    }
    Ok(rows)
}

fn contains(rows: &Ranges, c: char) -> bool {
    let n = c as u32;
    rows.get(rows.partition_point(|&(_, hi)| hi < n))
        .is_some_and(|&(lo, _)| lo <= n)
}

fn scalar(hex: &str) -> Result<char, String> {
    if !(4..=6).contains(&hex.len())
        || !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'A'..=b'F'))
    {
        return Err("expected an uppercase Unicode code point".into());
    }
    u32::from_str_radix(hex, 16)
        .ok()
        .and_then(char::from_u32)
        .ok_or_else(|| "invalid Unicode scalar".into())
}

// The pinned fields contain only ASCII labels, integers, objects and arrays.
// Rebuild their compact form in the specified order, excluding generator metadata.
fn compact(value: &Json) -> Result<String, String> {
    match value {
        Json::String(s)
            if s.is_ascii() && !s.contains(['"', '\\']) && !s.chars().any(char::is_control) =>
        {
            Ok(format!("\"{s}\""))
        }
        Json::Number(n) if n.is_finite() && n.fract() == 0.0 => Ok(n.to_string()),
        Json::Array(values) => Ok(format!(
            "[{}]",
            values
                .iter()
                .map(compact)
                .collect::<Result<Vec<_>, _>>()?
                .join(",")
        )),
        Json::Object(fields) => Ok(format!(
            "{{{}}}",
            fields
                .iter()
                .map(|(key, value)| Ok(format!(
                    "{}:{}",
                    compact(&Json::String(key.clone()))?,
                    compact(value)?
                )))
                .collect::<Result<Vec<_>, String>>()?
                .join(",")
        )),
        _ => Err("unexpected value in Unicode digest".into()),
    }
}

fn digest(doc: &Json) -> Result<String, String> {
    let names = [
        "unicode",
        "assigned",
        "defaultIgnorable",
        "hfsIgnorable",
        "georgian",
        "fold",
        "ntfs",
    ];
    let fields = names
        .iter()
        .map(|key| Ok(format!("\"{key}\":{}", compact(field(doc, key)?)?)))
        .collect::<Result<Vec<_>, String>>()?;
    Ok(to_hex(&sha256(
        format!("{{{}}}", fields.join(",")).as_bytes(),
    )))
}

impl Tables {
    pub fn load(text: &str, expected_sha256: &str) -> Result<Self, String> {
        let doc = parse_json(text)?;
        if field(&doc, "version")?.as_f64() != Some(1.0)
            || field(&doc, "unicode")?.as_str() != Some("16.0.0")
        {
            return Err("expected Unicode 16.0.0 data version 1".into());
        }
        if digest(&doc)? != expected_sha256 {
            return Err("Unicode data digest mismatch".into());
        }
        let data = Self::read(&doc)?;
        let count = |ranges: &Ranges| ranges.iter().map(|(lo, hi)| hi - lo + 1).sum::<u32>();
        if data.assigned.len() != 731
            || count(&data.assigned) != 292531
            || data.escapes.len() != 17
            || count(&data.escapes) != 4174
            || data.hfs.len() != 16
            || data.fold.len() != 1558
            || data.fold.values().filter(|s| s.chars().count() > 1).count() != 104
            || data.fold.values().any(|target| target.contains('/'))
            || !(0u8..=127)
                .all(|b| data.fold_layer(b as char) == (b.to_ascii_lowercase() as char).to_string())
        {
            return Err("unexpected Unicode 16 table counts or ASCII fold".into());
        }
        // Verify the frozen scalar substitutions independently of NFC/NFD.
        for (scalar, expected) in [
            ('ı', "i"),
            ('ß', "ss"),
            ('ς', "σ"),
            ('Ⴀ', "ა"),
            ('ⴀ', "ა"),
            ('Ა', "ა"),
            ('\u{200c}', ""),
            ('\u{200b}', "\u{200b}"),
        ] {
            if data.fold_layer(scalar) != expected {
                return Err(format!("unexpected scalar fold U+{:04X}", scalar as u32));
            }
        }
        Ok(data)
    }

    fn read(doc: &Json) -> Result<Self, String> {
        let assigned = ranges(field(doc, "assigned")?)?;
        let escapes = ranges(field(doc, "defaultIgnorable")?)?;
        let hfs = field(doc, "hfsIgnorable")?
            .as_array()
            .ok_or("expected HFS+ table")?
            .iter()
            .map(|value| scalar(value.as_str().ok_or("expected HFS+ scalar")?))
            .collect::<Result<BTreeSet<_>, String>>()?;
        let g = field(doc, "georgian")?;
        if field(g, "delta")?.as_f64() != Some(-7216.0) {
            return Err("unexpected Georgian fold offset".into());
        }
        let georgian = ranges(field(g, "ranges")?)?;
        if georgian != [(0x2d00, 0x2d25), (0x2d27, 0x2d27), (0x2d2d, 0x2d2d)] {
            return Err("unexpected Georgian fold ranges".into());
        }
        let mut fold = BTreeMap::new();
        for row in field(doc, "fold")?.as_array().ok_or("missing fold rows")? {
            let Some([Json::String(key), Json::String(status), Json::String(targets)]) =
                row.as_array()
            else {
                return Err("invalid fold row".into());
            };
            let key = scalar(key)?;
            let text = targets
                .split(' ')
                .map(scalar)
                .collect::<Result<String, _>>()?;
            if fold.last_key_value().is_some_and(|(&prev, _)| prev >= key)
                || status != if text.chars().count() == 1 { "C" } else { "F" }
            {
                return Err("out-of-order or invalid C/F fold".into());
            }
            fold.insert(key, text);
        }
        // The NTFS fold is separate in the frozen data, but is also
        // applied once, before the Georgian correction.
        let Some([row]) = field(doc, "ntfs")?.as_array() else {
            return Err("expected one NTFS fold".into());
        };
        let Some([Json::String(key), Json::String(target)]) = row.as_array() else {
            return Err("invalid NTFS fold row".into());
        };
        if scalar(key)? != 'ı' || scalar(target)? != 'i' || fold.insert('ı', "i".into()).is_some()
        {
            return Err("expected a separate NTFS fold for dotless i".into());
        }
        Ok(Self {
            assigned,
            escapes,
            hfs,
            georgian,
            fold,
        })
    }

    pub fn assigned(&self, c: char) -> bool {
        contains(&self.assigned, c)
    }
    pub fn escapes(&self, c: char) -> bool {
        contains(&self.escapes, c)
    }

    pub fn fold_key(&self, path: &str) -> String {
        let mut key = String::with_capacity(path.len());
        for c in nfd(path) {
            key.push_str(&self.fold_layer(c));
        }
        nfc(&key)
    }

    /// Steps 2–4 only, for an already decomposed scalar. Never use this alone
    /// as a normalized key for arbitrary text.
    fn fold_layer(&self, c: char) -> String {
        if self.hfs.contains(&c) {
            return String::new();
        }
        let mut buf = [0; 4];
        self.fold
            .get(&c)
            .map(String::as_str)
            .unwrap_or_else(|| c.encode_utf8(&mut buf))
            .chars()
            .map(|item| {
                if contains(&self.georgian, item) {
                    char::from_u32(item as u32 - 7216).unwrap()
                } else {
                    item
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::{record, show_path, Entry, Problem};

    // Deliberately partial data tests the parser, never the production pin.
    const SAMPLE: &str = r#"{
        "unicode":"16.0.0","about":"ignored","assigned":[[0,127],[173,8364],[11520,11565],[65279,65279]],
        "defaultIgnorable":[[173,173],[8204,8204],[65279,65279]],
        "hfsIgnorable":["200C","FEFF"],
        "georgian":{"ranges":[[11520,11557],[11559,11559],[11565,11565]],"delta":-7216},
        "fold":[["0041","C","0061"],["0049","C","0069"],["00DF","F","0073 0073"],["10A0","C","2D00"]],
        "ntfs":[["0131","0069"]]
    }"#;

    #[test]
    fn the_pin_covers_rules_but_not_build_metadata() {
        let pin = |src: &str| digest(&parse_json(src).unwrap()).unwrap();
        assert_eq!(pin(SAMPLE), pin(&SAMPLE.replace("ignored", "test")));
        assert_ne!(pin(SAMPLE), pin(&SAMPLE.replace("0073 0073", "0073 0074")));
        assert_ne!(pin(SAMPLE), pin(&SAMPLE.replace("0131", "0132")));
    }

    #[test]
    fn frozen_ranges_drive_escapes_and_folding() {
        let tables = Tables::read(&parse_json(SAMPLE).unwrap()).unwrap();
        assert_eq!(tables.fold_layer('A'), "a");
        assert_eq!(tables.fold_layer('ß'), "ss");
        assert_eq!(tables.fold_layer('Ⴀ'), "ა");
        assert_eq!(tables.fold_layer('\u{200c}'), "");
        assert_eq!(
            show_path(b"\xe2\x82\xe2\x82\xac", Some(&tables)).unwrap(),
            r"\xE2\x82€"
        );
        assert_eq!(
            show_path("\u{feff}a\u{200c}\u{2028}\u{ad}".as_bytes(), Some(&tables)).unwrap(),
            r"\u{FEFF}a\u{200C}\u{2028}\u{AD}"
        );
        let checked = |name: &str| {
            record(
                &[Entry::blob(name.as_bytes(), "100644", b"")],
                Some(&tables),
            )
        };
        assert!(checked("ß").is_ok());
        assert!(matches!(
            checked("e\u{301}"),
            Err(Problem::Fault { code: "nfc", .. })
        ));
        assert!(matches!(
            checked(".gıt"),
            Err(Problem::Fault {
                code: "git-name",
                ..
            })
        ));
        let pair = |a: &str, b: &str| {
            let mut entries = [
                Entry::blob(a.as_bytes(), "100644", b""),
                Entry::blob(b.as_bytes(), "100644", b""),
            ];
            entries.sort_by(|a, b| a.path.cmp(&b.path));
            record(&entries, Some(&tables))
        };
        for (a, b) in [
            ("i", "ı"),
            ("I", "ı"),
            ("ss", "ß"),
            ("Ⴀ", "ა"),
            ("a/b", "a\u{200c}/c"),
            ("a", "\u{feff}a"),
        ] {
            assert!(
                matches!(
                    pair(a, b),
                    Err(Problem::Fault {
                        code: "collision",
                        ..
                    })
                ),
                "{a} / {b}"
            );
        }
        assert!(pair("i", "İ").is_ok());
        assert!(pair("I", "İ").is_ok());
        assert!(
            matches!(pair("a","\u{feff}a"),Err(Problem::Fault{text,..}) if text.contains(r"\u{FEFF}a and a"))
        );
        assert_eq!(tables.fold_key("I\u{307}"), "i\u{307}");
        assert_eq!(tables.fold_key("A\u{200c}\u{30a}"), "å");
        assert!(matches!(
            checked("\u{fdd0}"),
            Err(Problem::Fault {
                code: "unassigned",
                ..
            })
        ));
    }
}
