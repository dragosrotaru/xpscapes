//! Portable folder names for projects and branches. This is a one-way
//! mapping. Read the original name from the record in the folder.
use crate::sha256::{sha256, to_hex};

fn reserved(first: &str) -> bool {
    matches!(
        first.as_bytes(),
        b"con"
            | b"prn"
            | b"aux"
            | b"nul"
            | [b'c', b'o', b'm', b'0'..=b'9']
            | [b'l', b'p', b't', b'0'..=b'9']
    )
}

pub fn folder_name(id: &str) -> String {
    let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    const MAX_NAME: usize = 100;
    let simple = id.len() <= MAX_NAME
        && id.bytes().next().is_some_and(alnum)
        && !id.starts_with("sha256-")
        && !id.ends_with('.')
        && !reserved(id.split('.').next().unwrap_or_default())
        && id
            .bytes()
            .all(|b| alnum(b) || matches!(b, b':' | b'.' | b'_' | b'/' | b'-'));
    if simple {
        // These are the only two characters in the restricted set that
        // encodeURIComponent escapes.
        let name = id.replace(':', "%3A").replace('/', "%2F");
        if name.len() <= MAX_NAME {
            return name;
        }
    }
    format!("sha256-{}", to_hex(&sha256(id.as_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn folders_keep_safe_lowercase_names_and_encode_separators() {
        assert_eq!(folder_name("software:xp-cli"), "software%3Axp-cli");
        assert_eq!(folder_name("release/2"), "release%2F2");
        assert_eq!(folder_name("a.b_c:d/2"), "a.b_c%3Ad%2F2");
        assert_eq!(folder_name("console"), "console");
        assert_eq!(folder_name("lpt10.txt"), "lpt10.txt");
        let max = "a".repeat(100);
        assert_eq!(folder_name(&max), max);
    }

    #[test]
    fn the_limit_applies_to_the_name_after_escaping_separators() {
        for separator in [":", "/"] {
            let boundary = format!("a{}", separator.repeat(33));
            assert_eq!(folder_name(&boundary).len(), 100);
            for id in [format!("{boundary}a"), format!("a{}", separator.repeat(99))] {
                assert_eq!(
                    folder_name(&id),
                    format!("sha256-{}", to_hex(&sha256(id.as_bytes())))
                );
            }
        }
        // U+FEFF is part of the ID even when it appears at the start.
        assert_ne!(folder_name("\u{feff}a"), folder_name("a"));
    }

    #[test]
    fn unsafe_names_are_hashed_as_original_utf8_bytes() {
        for id in [
            "",
            ".",
            "..",
            "x.",
            "a b",
            "a+b",
            "a%2Fb",
            "Main",
            "été",
            "e\u{301}té",
            "sha256-test",
            "con",
            "con.txt",
            "prn",
            "aux.",
            "nul.ext",
            "lpt0",
            "com9.txt",
            "com1.tar.gz",
            &"a".repeat(101),
        ] {
            let got = folder_name(id);
            assert!(got.starts_with("sha256-") && got.len() == 71);
            assert_ne!(got, folder_name(&got));
        }
        assert_ne!(folder_name("été"), folder_name("e\u{301}té"));
        assert_ne!(folder_name("Main"), folder_name("main"));
        assert_ne!(folder_name("a%2Fb"), folder_name("a/b"));
    }
}
