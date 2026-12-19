//! Independent checker for the source tree listing of a release.
//! Entries come in Git byte order. This module never walks a disk, follows a
//! link or reorders an input.
mod normalize;
pub mod tar;
pub mod unicode;

use crate::csexp1::{c_record, encode_canonical, CanonicalValue as Value, MAX_CANONICAL_BYTES};
use crate::sha256::{domain_sha256, sha256};
use std::collections::HashMap;
use unicode::Tables;

pub(crate) fn is_nfc(value: &str) -> bool {
    value.is_ascii() || normalize::nfc(value) == value
}

pub const MAX_ENTRIES: usize = 100_000;
pub const MAX_PATH: usize = 1024;
const ENTRIES_TEXT: &str = "The tree has more than 100000 entries (files and folders).";

#[derive(Debug, Clone)]
pub struct Entry {
    pub path: Vec<u8>,
    pub mode: String,
    pub size: u64,
    pub digest: [u8; 32],
}

impl Entry {
    pub fn blob(path: &[u8], mode: &str, bytes: &[u8]) -> Self {
        Self {
            path: path.to_vec(),
            mode: mode.to_owned(),
            size: bytes.len() as u64,
            digest: sha256(bytes),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Problem {
    Fault {
        code: &'static str,
        text: String,
        collision_key: Option<String>,
    },
    Skipped(&'static str),
}

fn fault(code: &'static str, text: impl Into<String>) -> Problem {
    Problem::Fault {
        code,
        text: text.into(),
        collision_key: None,
    }
}

/// Preserve malformed input byte by byte. A leading U+FEFF is part of the path.
pub fn show_path(bytes: &[u8], tables: Option<&Tables>) -> Result<String, Problem> {
    use std::fmt::Write;
    let mut out = String::new();
    for chunk in bytes.utf8_chunks() {
        for c in chunk.valid().chars() {
            if c.is_control()
                || matches!(c, '\\' | '\u{2028}' | '\u{2029}')
                || (!c.is_ascii()
                    && tables
                        .ok_or(Problem::Skipped("missing Unicode escape table"))?
                        .escapes(c))
            {
                write!(out, "\\u{{{:X}}}", c as u32).unwrap();
            } else {
                out.push(c);
            }
        }
        for b in chunk.invalid() {
            write!(out, "\\x{b:02X}").unwrap();
        }
    }
    Ok(out)
}

fn git_name(folded: &str) -> bool {
    let name = folded
        .split(':')
        .next()
        .unwrap()
        .trim_end_matches(['.', ' ']);
    matches!(name, ".git" | ".gitmodules")
        || name.split_once('~').is_some_and(|(prefix, digits)| {
            matches!(prefix, "git" | "gitmod" | "gi7eba")
                && !digits.is_empty()
                && digits.bytes().all(|b| b.is_ascii_digit())
        })
}

fn windows_name(part: &str, folded: &str) -> bool {
    let device = folded.split('.').next().unwrap().trim_end_matches(' ');
    part.ends_with(['.', ' '])
        || part.contains(['<', '>', ':', '"', '|', '?', '*'])
        || matches!(device, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$")
        || device
            .strip_prefix("com")
            .or_else(|| device.strip_prefix("lpt"))
            .is_some_and(|n| {
                matches!(
                    n,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
}

fn checked_path<'a>(path: &'a [u8], tables: Option<&Tables>) -> Result<(&'a str, String), Problem> {
    let problem = |code, message: &str| -> Result<(&'a str, String), Problem> {
        Err(fault(
            code,
            format!("The path {} {message}", show_path(path, tables)?),
        ))
    };
    let Ok(name) = std::str::from_utf8(path) else {
        return problem("utf8", "is not UTF-8.");
    };
    if name.starts_with('/') {
        return problem("absolute", "starts with \"/\".");
    }
    if name.chars().any(char::is_control) {
        return problem("control", "holds a control character.");
    }
    if name.contains('\\') {
        return problem("backslash", "holds a backslash.");
    }
    let key = if name.is_ascii() {
        name.to_ascii_lowercase()
    } else {
        let data = tables.ok_or(Problem::Skipped("missing Unicode assignment table"))?;
        if !name.chars().all(|c| data.assigned(c)) {
            return problem(
                "unassigned",
                "holds a code point that Unicode 16.0 does not assign.",
            );
        }
        if !is_nfc(name) {
            return problem("nfc", "is not in the Unicode form NFC.");
        }
        data.fold_key(name)
    };
    let parts = || name.split('/');
    if parts().any(str::is_empty) {
        return problem("empty-part", "has an empty part.");
    }
    if parts().any(|part| matches!(part, "." | "..")) {
        return problem("dot-part", "has a part \".\" or \"..\".");
    }
    if parts().any(|part| part.len() > 255) {
        return problem("part-long", "has a part longer than 255 bytes.");
    }
    if key.split('/').any(git_name) {
        return problem(
            "git-name",
            "has a part that a disk can read as .git or .gitmodules.",
        );
    }
    if parts()
        .zip(key.split('/'))
        .any(|(part, folded)| windows_name(part, folded))
    {
        return problem("windows-name", "has a part that Windows cannot hold: one of < > : \" | ? *, a dot or space at its end, or a device name such as CON or COM1.");
    }
    Ok((name, key))
}

// Account for all distinct folder prefixes. In sorted input all files below the
// same folder are contiguous, so previous prefixes need no new insertion.
fn collisions(paths: &[(&str, String)], tables: Option<&Tables>) -> Result<(), Problem> {
    let mut names: HashMap<&str, (&str, bool)> = HashMap::new();
    let mut previous = "";
    let mut entries = 0;
    for (path, folded) in paths {
        let path = *path;
        let shared = path
            .bytes()
            .zip(previous.bytes())
            .take_while(|(x, y)| x == y)
            .count();
        // A slash never composes or folds. Its byte offset on the two
        // sides may still differ, as the folded key may grow or shrink.
        let prefixes = path
            .match_indices('/')
            .zip(folded.match_indices('/'))
            .filter(|((end, _), _)| *end >= shared)
            .map(|((end, _), (key_end, _))| (&path[..end], &folded[..key_end], true));
        entries += 1 + prefixes.clone().count();
        if entries > MAX_ENTRIES {
            return Err(fault("entries", ENTRIES_TEXT));
        }
        for (current, key, folder) in
            prefixes.chain(std::iter::once((path, folded.as_str(), false)))
        {
            if let Some(&(prior, was_folder)) = names.get(key) {
                let display = |s: &str, dir: bool| -> Result<String, Problem> {
                    let mut text = show_path(s.as_bytes(), tables)?;
                    if dir {
                        text.push('/');
                    }
                    Ok(text)
                };
                let (p, q) = (display(current, folder)?, display(prior, was_folder)?);
                return Err(Problem::Fault {
                    code: "collision",
                    text: format!("The paths {p} and {q} are one path on a disk that ignores case, the Unicode form or some invisible characters."),
                    collision_key: Some(key.to_owned()),
                });
            }
            names.insert(key, (current, folder));
        }
        previous = path;
    }
    Ok(())
}

/// Check limits before validating paths, then order before folded duplicates.
pub fn record(entries: &[Entry], tables: Option<&Tables>) -> Result<Vec<u8>, Problem> {
    build_record(entries, tables, false)
}

/// A Git walk also reports directory headers. Validate their children before
/// dropping the headers. Only files and links contribute rows to the record.
pub fn listing_record(entries: &[Entry], tables: Option<&Tables>) -> Result<Vec<u8>, Problem> {
    build_record(entries, tables, true)
}

fn build_record(
    entries: &[Entry],
    tables: Option<&Tables>,
    listing: bool,
) -> Result<Vec<u8>, Problem> {
    if entries.len() > MAX_ENTRIES {
        return Err(fault("entries", ENTRIES_TEXT));
    }
    if entries.is_empty() {
        return Err(fault(
            "empty-folder",
            "The tree of the commit is empty. A release must hold files.",
        ));
    }
    let mut total = 0;
    let mut length = 41;
    let mut files = Vec::with_capacity(entries.len());
    for (i, e) in entries.iter().enumerate() {
        let show = || show_path(&e.path, tables);
        let kind = match e.mode.as_str() {
            "40000" if listing => "",
            "100644" => "f",
            "100755" => "x",
            "120000" => "l",
            "160000" => return Err(fault("submodule", format!(
                "The path {} is a submodule. A release cannot hold a submodule.", show()?
            ))),
            _ => return Err(fault("mode", format!(
                "The path {} has the Git mode {}. A release holds only the modes 100644, 100755 and 120000.",
                show()?, show_path(e.mode.as_bytes(),tables)?
            ))),
        };
        let n = e.path.len();
        if n > MAX_PATH {
            return Err(fault(
                "path-long",
                format!("The path {} is longer than 1024 bytes.", show()?),
            ));
        }
        if e.size > 1 << 30 {
            return Err(fault(
                "file-big",
                format!("The file {} is larger than 1 GiB.", show()?),
            ));
        }
        total += e.size;
        if total > 1u64 << 32 {
            return Err(fault(
                "files-big",
                "The files of the tree are larger than 4 GiB together.",
            ));
        }
        if kind.is_empty() {
            if !entries.get(i + 1).is_some_and(|child| {
                child.path.len() > n + 1 && child.path.starts_with(&e.path) && child.path[n] == b'/'
            }) {
                let path = show()?;
                if path.is_empty() {
                    return Err(fault(
                        "empty-folder",
                        "The tree of the commit is empty. A release must hold files.",
                    ));
                }
                return Err(fault("empty-folder", format!("The folder {path} is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again.")));
            }
            continue;
        }
        files.push((e, kind));
        length += 55 + n + (n + 1).ilog10() as usize + 1;
        if length > MAX_CANONICAL_BYTES {
            return Err(fault(
                "record-big",
                "The record of the tree is larger than 16 MiB.",
            ));
        }
    }
    let paths = files
        .iter()
        .map(|(e, _)| checked_path(&e.path, tables))
        .collect::<Result<Vec<_>, _>>()?;
    for pair in paths.windows(2) {
        if pair[1].0 <= pair[0].0 {
            return Err(fault("order", format!(
                "The tree lists {} after {}. A Git tree lists each path once, in the order of its bytes.",
                show_path(pair[1].0.as_bytes(),tables)?, show_path(pair[0].0.as_bytes(),tables)?
            )));
        }
    }
    collisions(&paths, tables)?;
    let rows = files
        .into_iter()
        .zip(paths)
        .map(|((e, kind), (path, _))| {
            Value::List(vec![
                Value::Str(path.to_owned()),
                Value::Str(kind.to_owned()),
                Value::Bytes(e.digest.to_vec()),
                Value::Int(e.size as i64),
            ])
        })
        .collect();
    let tree = c_record(
        "tree1",
        [("entries", Value::List(rows)), ("v", Value::Int(1))],
    )
    .expect("distinct tree1 keys");
    let bytes = encode_canonical(&tree).expect("tree1 has fixed shallow nesting");
    assert_eq!(bytes.len(), length, "tree1 record size");
    Ok(bytes)
}

pub fn tree_id(entries: &[Entry], tables: Option<&Tables>) -> Result<String, Problem> {
    Ok(format!(
        "tree1:{}",
        domain_sha256("xpscapes:tree1", &record(entries, tables)?)
    ))
}
