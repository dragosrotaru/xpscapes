//! Git's uncompressed ustar subset, from a bounded public example in memory.
//! No extraction. Path bytes and link targets stay opaque until tree::record.
use super::{
    fault, show_path, Entry, Problem, Tables, ENTRIES_TEXT, MAX_CANONICAL_BYTES as MAX_RECORD,
    MAX_ENTRIES, MAX_PATH,
};

const BLOCK: usize = 512;
const GIB: u64 = 1 << 30;

fn cut() -> Problem {
    fault(
        "tar-cut",
        "The archive ends before its end mark. The file is cut. Download it or make it again.",
    )
}

fn take<'a>(input: &mut &'a [u8], size: usize) -> Result<&'a [u8], Problem> {
    let padded = size.div_ceil(BLOCK) * BLOCK;
    let (body, rest) = input.split_at_checked(padded).ok_or_else(cut)?;
    *input = rest;
    Ok(&body[..size])
}

fn field(bytes: &[u8]) -> &[u8] {
    bytes.split(|&b| b == 0).next().unwrap()
}

fn octal(mut bytes: &[u8]) -> Result<u64, Problem> {
    while let Some(rest) = bytes.strip_prefix(b" ") {
        bytes = rest;
    }
    let mut n = 0;
    let mut digits = 0;
    for &b in bytes {
        if !(b'0'..=b'7').contains(&b) {
            break;
        }
        n = n * 8 + u64::from(b - b'0');
        digits += 1;
    }
    if digits == 0 || bytes.get(digits).is_some_and(|b| !matches!(b, 0 | b' ')) {
        return Err(fault(
            "tar-number",
            "A header holds a number that is not plain octal. git archive does not write this.",
        ));
    }
    Ok(n)
}

fn object_id(bytes: &[u8]) -> bool {
    matches!(bytes.len(), 40 | 64) && bytes.iter().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

fn decimal(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    // A very large pax size still means F5, even when it exceeds a machine integer.
    Some(bytes.iter().fold(0u64, |n, b| {
        n.saturating_mul(10).saturating_add(u64::from(b - b'0'))
    }))
}

fn global_error() -> Problem {
    fault("pax-global", "The global pax header is not the first header, comes twice, or does not hold one commit ID and nothing else.")
}

fn record_error() -> Problem {
    fault(
        "pax-record",
        r#"A pax header holds a record that is not "<length> <key>=<value>"."#,
    )
}

#[derive(Default)]
struct Pax<'a> {
    path: Option<&'a [u8]>,
    link: Option<&'a [u8]>,
    huge: bool,
}

fn pax<'a>(mut body: &'a [u8], global: bool, tables: Option<&Tables>) -> Result<Pax<'a>, Problem> {
    let mut data = Pax::default();
    let (mut comment, mut time) = (false, false);
    while !body.is_empty() {
        // The length counts the entire record. A value can contain '=' and LF.
        let space = body
            .iter()
            .position(|&b| b == b' ')
            .ok_or_else(record_error)?;
        if body[0] == b'0' {
            return Err(record_error());
        }
        let n = decimal(&body[..space])
            .filter(|&n| n <= body.len() as u64)
            .ok_or_else(record_error)? as usize;
        let record = body[..n]
            .get(space + 1..)
            .and_then(|r| r.strip_suffix(b"\n"))
            .ok_or_else(record_error)?;
        body = &body[n..];
        let eq = record
            .iter()
            .position(|&b| b == b'=')
            .filter(|&n| n > 0)
            .ok_or_else(record_error)?;
        let (key, value) = (&record[..eq], &record[eq + 1..]);
        match (global, key) {
            (true, b"comment") if !comment && object_id(value) => comment = true,
            (true, b"mtime") if !time && decimal(value).is_some() => time = true,
            (true, _) => return Err(global_error()),
            (false, b"path") if data.path.is_none() => data.path = Some(value),
            (false, b"linkpath") if data.link.is_none() => data.link = Some(value),
            (false, b"size") if !data.huge && decimal(value).is_some_and(|n| n > GIB) => {
                data.huge = true
            }
            (false, _) => {
                return Err(fault(
                    "pax-key",
                    format!(
                        r#"A pax header sets "{}". The page reads only the keys that git archive writes: path and linkpath, each once."#,
                        show_path(key, tables)?
                    ),
                ))
            }
        }
    }
    if global && !comment {
        return Err(global_error());
    }
    Ok(data)
}

// Git accepts an attribute immediately after the closing quote of a
// C-style pattern. Invalid escapes leave an ordinary, unquoted token.
fn after_quoted_pattern(line: &[u8]) -> Option<&[u8]> {
    let mut part = line.strip_prefix(b"\"")?;
    while let Some((&byte, rest)) = part.split_first() {
        part = match byte {
            b'"' => return Some(rest),
            b'\\' => match rest {
                [b'a' | b'b' | b'f' | b'n' | b'r' | b't' | b'v' | b'\\' | b'"', tail @ ..] => tail,
                [b'0'..=b'3', b'0'..=b'7', b'0'..=b'7', tail @ ..] => tail,
                _ => return None,
            },
            _ => rest,
        }
    }
    None
}

fn attributes(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() > 64 * 1024 {
        return Some("a file over 64 KiB");
    }
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let blank = |b: &u8| matches!(b, b' ' | b'\t' | b'\r');
    for line in bytes.split(|&b| b == b'\n') {
        // Git treats each line as a C string. A NUL ends that line only.
        let line = field(line);
        let Some(first) = line.iter().position(|b| !blank(b)) else {
            continue;
        };
        let line = &line[first..];
        if line.starts_with(b"#") {
            continue;
        }
        let rest = after_quoted_pattern(line)
            .unwrap_or_else(|| line.iter().position(blank).map_or(&[][..], |i| &line[i..]));
        for word in rest.split(blank).filter(|w| !w.is_empty()) {
            let token = word
                .strip_prefix(b"-")
                .or_else(|| word.strip_prefix(b"!"))
                .unwrap_or(word);
            let name = token.split(|&b| b == b'=').next().unwrap();
            for attr in [
                "filter",
                "export-subst",
                "export-ignore",
                "text",
                "eol",
                "crlf",
                "ident",
                "working-tree-encoding",
            ] {
                if name == attr.as_bytes() {
                    return Some(attr);
                }
            }
        }
    }
    None
}

struct Item<'a> {
    path: Vec<u8>,
    mode: &'static str,
    bytes: &'a [u8],
    zeros: usize,
}

impl Item<'_> {
    fn into_entry(self) -> Entry {
        let mut hash = crate::sha256::Sha256::new();
        hash.update(self.bytes);
        let mut left = self.zeros;
        let block = [0; 8192];
        while left > 0 {
            let n = left.min(block.len());
            hash.update(&block[..n]);
            left -= n;
        }
        Entry {
            path: self.path,
            mode: self.mode.to_owned(),
            size: (self.bytes.len() + self.zeros) as u64,
            digest: hash.finalize(),
        }
    }
}

/// Check the advertised size before allocating zero padding in compact examples.
fn check_prefix(input: &[u8], length: u64) -> Result<(), Problem> {
    if length > 5 * GIB {
        return Err(fault(
            "tar-big",
            "The archive is larger than 5 GiB. The files of a release are at most 4 GiB together.",
        ));
    }
    if input.starts_with(&[0x1f, 0x8b]) {
        return Err(fault(
            "tar-compressed",
            "The file is compressed. Uncompress it (gunzip), or make it with the command below.",
        ));
    }
    if !length.is_multiple_of(BLOCK as u64) {
        return Err(fault("tar-length", "The length of the file is not a multiple of 512 bytes. The file is cut, or it is not a tar archive."));
    }
    Ok(())
}

fn check_totals(total: u64, length: usize) -> Result<(), Problem> {
    if total > 4 * GIB {
        return Err(fault(
            "files-big",
            "The files of the tree are larger than 4 GiB together.",
        ));
    }
    if length > MAX_RECORD {
        return Err(fault(
            "record-big",
            "The record of the tree is larger than 16 MiB.",
        ));
    }
    Ok(())
}

pub fn entries(bytes: &[u8]) -> Result<Vec<Entry>, Problem> {
    entries_with_tables(bytes, None)
}

/// Tables are optional and used only to escape names in diagnostics.
pub fn entries_with_tables(input: &[u8], tables: Option<&Tables>) -> Result<Vec<Entry>, Problem> {
    check_prefix(input, input.len() as u64)?;
    read(input, 0, tables)
}

/// Public examples stop at the last nonzero block. Supply enough bytes
/// for even the largest attributes or pax record. Any remaining zeros
/// can belong only to the last regular file, its padding or the end mark.
pub fn entries_from_prefix(
    mut bytes: Vec<u8>,
    length: u64,
    tables: Option<&Tables>,
) -> Result<Vec<Entry>, Problem> {
    check_prefix(&bytes, length)?;
    if bytes.len() as u64 > length {
        return Err(cut());
    }
    let extra = (length - bytes.len() as u64).min(65536) as usize;
    bytes.resize(bytes.len() + extra, 0);
    read(&bytes, length - bytes.len() as u64, tables)
}

fn header_block<'a>(input: &mut &'a [u8], zeros: &mut u64) -> Result<&'a [u8], Problem> {
    if input.is_empty() && *zeros >= BLOCK as u64 {
        *zeros -= BLOCK as u64;
        return Ok(&[0; BLOCK]);
    }
    take(input, BLOCK)
}

fn read(mut input: &[u8], mut zeros: u64, tables: Option<&Tables>) -> Result<Vec<Entry>, Problem> {
    let (mut items, mut folders) = (Vec::new(), Vec::new());
    let (mut total, mut length) = (0u64, 41usize);
    let mut pending = None;
    let mut first = true;
    let alone = || {
        fault(
            "pax-alone",
            "A pax header is not followed by a file, a link or a folder.",
        )
    };
    loop {
        let h = header_block(&mut input, &mut zeros)?;
        if h.iter().all(|&b| b == 0) {
            if header_block(&mut input, &mut zeros)?
                .iter()
                .any(|&b| b != 0)
            {
                return Err(fault("tar-zero", "The archive holds a block of zero bytes before more entries. git archive does not write this."));
            }
            if input.iter().any(|&b| b != 0) {
                return Err(fault("tar-after-end", "The archive holds bytes that are not zero after its end. git archive does not write this."));
            }
            if pending.is_some() {
                return Err(alone());
            }
            break;
        }
        if &h[257..265] != b"ustar\x0000" {
            return Err(fault(
                "tar-magic",
                "A header is not in the POSIX ustar form. git archive does not write this.",
            ));
        }
        let checksum = h[..148]
            .iter()
            .chain(&h[156..])
            .map(|&b| u64::from(b))
            .sum::<u64>()
            + 8 * 32;
        if octal(&h[148..156])? != checksum {
            return Err(fault(
                "tar-checksum",
                "A header has a wrong checksum. The archive is damaged.",
            ));
        }
        let mode = octal(&h[100..108])?;
        let size = octal(&h[124..136])?;
        let kind = h[156];
        if pending.is_some() && !matches!(kind, b'0' | b'2' | b'5') {
            return Err(alone());
        }
        if kind == b'g' && !first {
            return Err(global_error());
        }
        first = false;
        if matches!(kind, b'g' | b'x') {
            if size > 8192 {
                return Err(fault("pax-big", "A pax header is larger than 8 KiB. The page cannot check this archive. Check a Git clone with xpscapes verify --source."));
            }
            let data = pax(take(&mut input, size as usize)?, kind == b'g', tables)?;
            if kind == b'x' {
                pending = Some(data);
            }
            continue;
        }
        let extra = pending.take().unwrap_or_default();
        let name = field(&h[..100]);
        let link = field(&h[157..257]);
        let prefix = field(&h[345..500]);
        let mismatch = |given: &[u8]| -> Result<(), Problem> {
            Err(fault("pax-name", format!("A pax header gives {}, and the header after it holds another name. git archive does not write this.", show_path(given, tables)?)))
        };
        if let Some(given) = extra.path {
            if !prefix.is_empty() || !name.strip_suffix(b".data").is_some_and(object_id) {
                mismatch(given)?;
            }
        }
        if let Some(given) = extra.link {
            if kind != b'2'
                || !link
                    .strip_prefix(b"see ")
                    .and_then(|s| s.strip_suffix(b".paxheader"))
                    .is_some_and(object_id)
            {
                mismatch(given)?;
            }
        }
        let mut path = match extra.path {
            Some(p) => p.to_vec(),
            None if prefix.is_empty() => name.to_vec(),
            None => [prefix, b"/", name].concat(),
        };
        if matches!(kind, b'2' | b'5') && size != 0 {
            return Err(fault(
                "tar-size",
                format!(
                    "The link or folder {} has a size. git archive does not write this.",
                    show_path(&path, tables)?
                ),
            ));
        }
        if kind == b'5' && path.last() == Some(&b'/') {
            path.pop();
        }
        let show = || show_path(&path, tables);
        let target = extra.link.unwrap_or(link);
        let kind_mode = match kind {
            b'5' => None,
            b'0' => Some(if mode & 0o111 != 0 {
                "100755"
            } else {
                "100644"
            }),
            b'2' => {
                if target.contains(&0) {
                    return Err(fault("link-nul", format!("The link {} holds a NUL byte in its target. No disk can hold this link.", show()?)));
                }
                Some("120000")
            }
            _ => {
                let what = match kind {
                    b'1' => "a hard link".into(),
                    b'3' | b'4' => "a device".into(),
                    b'6' => "a FIFO".into(),
                    b'L' | b'K' => "a GNU long name".into(),
                    b'S' => "a sparse file".into(),
                    0x20..=0x7e => format!("an entry of type '{}'", char::from(kind)),
                    _ => format!("an entry of type '\\u{{{kind:X}}}'"),
                };
                return Err(fault(
                    "tar-type",
                    format!(
                        "{} is {what}. git archive writes only files, links and folders.",
                        show()?
                    ),
                ));
            }
        };
        if items.len() + folders.len() >= MAX_ENTRIES {
            return Err(fault("entries", ENTRIES_TEXT));
        }
        if path.len() > MAX_PATH {
            return Err(fault(
                "path-long",
                format!("The path {} is longer than 1024 bytes.", show()?),
            ));
        }
        if extra.huge || size > GIB {
            return Err(fault(
                "file-big",
                format!("The file {} is larger than 1 GiB.", show()?),
            ));
        }
        let Some(mode) = kind_mode else {
            folders.push(path);
            continue;
        };
        total += if kind == b'2' {
            target.len() as u64
        } else {
            size
        };
        let n = path.len();
        length += 56 + n + (n + 1).ilog10() as usize;
        check_totals(total, length)?;
        let (bytes, missing) = if kind == b'2' {
            (target, 0)
        } else if size > input.len() as u64 {
            let padded = size.next_multiple_of(BLOCK as u64);
            zeros = zeros
                .checked_sub(padded - input.len() as u64)
                .ok_or_else(cut)?;
            let body = std::mem::take(&mut input);
            (body, size as usize - body.len())
        } else {
            (take(&mut input, size as usize)?, 0)
        };
        items.push(Item {
            path,
            mode,
            bytes,
            zeros: missing,
        });
    }

    finish(items, folders, tables)
}

// Diagnose duplicate names, empty folders and attributes in that order, before hashing.
fn finish(
    mut items: Vec<Item<'_>>,
    folders: Vec<Vec<u8>>,
    tables: Option<&Tables>,
) -> Result<Vec<Entry>, Problem> {
    items.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    for pair in items.windows(2) {
        if pair[0].path == pair[1].path {
            return Err(fault(
                "tar-twice",
                format!(
                    "The archive holds {} twice.",
                    show_path(&pair[0].path, tables)?
                ),
            ));
        }
    }
    for mut folder in folders {
        folder.push(b'/');
        let i = items.partition_point(|e| e.path < folder);
        if !items
            .get(i)
            .is_some_and(|e| e.path.len() > folder.len() && e.path.starts_with(&folder))
        {
            folder.pop();
            return Err(fault("tar-folder", format!("The archive holds the folder {} with nothing under it. A Git tree has no empty folder, and Git writes a submodule so. A release cannot hold a submodule.", show_path(&folder, tables)?)));
        }
    }
    for item in &items {
        if item.path.rsplit(|&b| b == b'/').next() == Some(b".gitattributes") {
            let reason = if item.mode == "120000" {
                Some("attributes through a link")
            } else {
                if item.zeros > 0 {
                    Some("a file over 64 KiB")
                } else {
                    attributes(item.bytes)
                }
            };
            if let Some(attr) = reason {
                return Err(fault("tar-attributes", format!("{} sets {attr}. git archive changes or leaves out files under this setting, so an archive cannot show the signed bytes. Check a Git clone with xpscapes verify --source.", show_path(&item.path, tables)?)));
            }
        }
    }
    Ok(items.into_iter().map(Item::into_entry).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{sha256::sha256, tree::tree_id};

    fn seal(h: &mut [u8]) {
        h[148..156].fill(b' ');
        let sum = h[..BLOCK].iter().map(|&b| u32::from(b)).sum::<u32>();
        h[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    }

    fn member(kind: u8, name: &str, content: &[u8]) -> Vec<u8> {
        let mut h = vec![0; BLOCK];
        h[257..265].copy_from_slice(b"ustar\x0000");
        h[..name.len()].copy_from_slice(name.as_bytes());
        h[156] = kind;
        h[100..108].copy_from_slice(if name == "run.sh" {
            b"0000701\0"
        } else {
            b"0000664\0"
        });
        let size = if kind == b'2' {
            h[157..157 + content.len()].copy_from_slice(content);
            0
        } else {
            content.len()
        };
        h[124..136].copy_from_slice(format!("{size:011o}\0").as_bytes());
        seal(&mut h);
        h.extend_from_slice(&content[..size]);
        h.resize(h.len().next_multiple_of(BLOCK), 0);
        h
    }

    fn archive(parts: &[Vec<u8>]) -> Vec<u8> {
        let mut bytes = parts.concat();
        bytes.resize(bytes.len() + 2 * BLOCK, 0);
        bytes
    }

    fn record(field: &str) -> Vec<u8> {
        for digits in 1..=4 {
            let n = field.len() + digits + 2;
            let record = format!("{n} {field}\n");
            if record.len() == n {
                return record.into_bytes();
            }
        }
        unreachable!()
    }

    fn refused(bytes: &[u8], expected: &str) -> String {
        match entries(bytes) {
            Err(Problem::Fault { code, text, .. }) => {
                assert_eq!(code, expected, "{text}");
                text
            }
            other => panic!("expected {expected}, got {other:?}"),
        }
    }

    #[test]
    fn public_example_sorts_paths_and_preserves_link_and_executable_modes() {
        let comment = record(&format!("comment={}", "c".repeat(40)));
        let archive = archive(&[
            member(
                b'g',
                "pax_global_header",
                &[comment, record("mtime=9999999999")].concat(),
            ),
            member(b'0', "same.txt", b"README.md"),
            member(b'0', "run.sh", b"#!/bin/sh\n"),
            member(b'2', "link", b"README.md"),
            member(b'0', "README.md", b"hi\n"),
        ]);
        let out = entries(&archive).unwrap();
        assert_eq!(out[1].mode, "120000");
        assert_eq!(out[1].digest, out[3].digest);
        assert_eq!(out[2].mode, "100755");
        assert_eq!(
            tree_id(&out, None).unwrap(),
            "tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38"
        );
        for end in (0..archive.len()).step_by(BLOCK) {
            refused(&archive[..end], "tar-cut");
        }
    }

    #[test]
    fn raw_paths_and_pax_lengths_are_in_bytes() {
        let id = "a".repeat(64);
        let path = format!("d/{}", "é".repeat(60));
        let target = format!("a=\n{}", "t".repeat(100));
        let attrs = [
            record(&format!("path={path}")),
            record(&format!("linkpath={target}")),
        ]
        .concat();
        let mut split = member(b'0', &"a".repeat(100), &[0xab; 513]);
        split[345] = b'd';
        seal(&mut split);
        let listing = entries(&archive(&[
            member(b'5', "d/", b""),
            member(b'x', "x", &attrs),
            member(
                b'2',
                &format!("{id}.data"),
                format!("see {id}.paxheader").as_bytes(),
            ),
            split,
        ]))
        .unwrap();
        assert_eq!(
            &listing[0].path,
            [&b"d/"[..], &[b'a'; 100]].concat().as_slice()
        );
        assert_eq!(listing[0].digest, sha256(&[0xab; 513]));
        assert_eq!(listing[1].path, path.as_bytes());
        assert_eq!(listing[1].digest, sha256(target.as_bytes()));
        assert_eq!(listing[1].size, target.len() as u64);
    }

    #[test]
    fn compact_archive_preserves_a_zero_file_and_both_end_blocks() {
        let body = vec![0; 66001];
        let original = member(b'0', "zero", &body);
        let header = original[..BLOCK].to_vec();
        let len = original.len() as u64;
        let mut entries = entries_from_prefix(header.clone(), 5 * GIB, None).unwrap();
        let file = entries.pop().unwrap();
        assert_eq!(file.size, body.len() as u64);
        assert_eq!(file.digest, sha256(&body));
        assert!(matches!(
            entries_from_prefix(header.clone(), len + 512, None),
            Err(Problem::Fault {
                code: "tar-cut",
                ..
            })
        ));
        assert!(entries_from_prefix(header, len + 1024, None).is_ok());
    }

    #[test]
    fn limits_do_not_need_large_samples() {
        assert!(check_prefix(&[], 5 * GIB).is_ok());
        assert!(matches!(
            check_prefix(&[], 5 * GIB + 512),
            Err(Problem::Fault {
                code: "tar-big",
                ..
            })
        ));
        assert!(check_totals(4 * GIB, MAX_RECORD).is_ok());
        assert!(matches!(
            check_totals(4 * GIB + 1, 41),
            Err(Problem::Fault {
                code: "files-big",
                ..
            })
        ));
        assert!(matches!(
            check_totals(0, MAX_RECORD + 1),
            Err(Problem::Fault {
                code: "record-big",
                ..
            })
        ));
    }

    #[test]
    fn framing_numbers_and_checksum() {
        assert!(matches!(
            check_prefix(&[0x1f, 0x8b], 5 * GIB + 1),
            Err(Problem::Fault {
                code: "tar-big",
                ..
            })
        ));
        refused(&[0x1f, 0x8b], "tar-compressed");
        refused(&[0], "tar-length");
        let zero = vec![0; BLOCK];
        let mut h = member(b'0', "a", b"");
        refused(&[zero.clone(), h.clone()].concat(), "tar-zero");
        refused(&[zero.clone(), zero, h.clone()].concat(), "tar-after-end");
        h[0] = b'b';
        refused(&h, "tar-checksum");
        h[100] = 0x80;
        seal(&mut h);
        refused(&h, "tar-number");
        h[257] = 0;
        refused(&h, "tar-magic");
        assert_eq!(octal(b"  0042\0 ").unwrap(), 34);
    }

    #[test]
    fn strict_pax_and_size_without_payload_allocation() {
        let x = |attr: &str| member(b'x', "x", &record(attr));
        refused(&member(b'g', "g", &record("path=foo")), "pax-global");
        refused(&x("GNU.sparse.name=bar"), "pax-key");
        let mut large_type = member(b'1', "link", b"");
        large_type[124..136].copy_from_slice(b"10000000001\0");
        seal(&mut large_type);
        refused(&large_type, "tar-type");
        let mut large = member(b'x', "x", b"");
        large[124..136].copy_from_slice(b"00000020001\0");
        seal(&mut large);
        refused(&large, "pax-big");
        for malformed in [
            "0 path=a\n",
            "09 path=a\n",
            "1 path=a\n",
            "12345678901234567899999 k=v\n",
            "9 path=a!",
        ] {
            refused(&member(b'x', "x", malformed.as_bytes()), "pax-record");
        }
        refused(&archive(&[x("path=a")]), "pax-alone");
        refused(
            &archive(&[x("path=a"), member(b'0', "name", b"")]),
            "pax-name",
        );
        refused(
            &archive(&[x("size=8589934593"), member(b'0', "large", b"")]),
            "file-big",
        );
        refused(
            &archive(&[
                x(&format!("path={}", "a".repeat(1025))),
                member(b'0', &format!("{}.data", "b".repeat(40)), b""),
            ]),
            "path-long",
        );
        refused(
            &archive(&[
                x("linkpath=a\0b"),
                member(
                    b'2',
                    "link",
                    format!("see {}.paxheader", "c".repeat(40)).as_bytes(),
                ),
            ]),
            "link-nul",
        );
    }

    #[test]
    fn quoted_attribute_patterns_and_bom() {
        assert_eq!(
            attributes(b"*.md export-ignore\0 data"),
            Some("export-ignore")
        );
        assert_eq!(attributes(b"*.md\0 text\n*.jpg ident"), Some("ident"));
        assert_eq!(attributes(b"\xef\xbb\xbf# text\n*.png -diff"), None);
        assert_eq!(attributes(b"  \"a b\"eol=crlf"), Some("eol"));
        assert_eq!(
            attributes(br#""a \" b"export-ignore"#),
            Some("export-ignore")
        );
        assert_eq!(attributes(br#""x\141"ident"#), Some("ident"));
        assert_eq!(attributes(br#""x\477"ident"#), None);
        assert_eq!(attributes(br#""x\q"ident filter=z"#), Some("filter"));
        assert_eq!(attributes(br#""a text b" -diff"#), None);
    }

    #[test]
    fn types_empty_folders_duplicates_and_attributes() {
        refused(&member(b'5', "d/", b"data"), "tar-size");
        for kind in [b'1', b'3', b'4', b'6', b'7', b'L', b'K', b'S', 0] {
            refused(&member(kind, "unsupported", b""), "tar-type");
        }
        let file = member(b'0', "dir", b"");
        refused(
            &archive(&[member(b'5', "d/", b""), file.clone()]),
            "tar-folder",
        );
        refused(&archive(&[file.clone(), file]), "tar-twice");
        let text = refused(
            &archive(&[member(
                b'0',
                "nested/.gitattributes",
                b"# ident\n*.txt\reol=crlf\n",
            )]),
            "tar-attributes",
        );
        assert!(text.starts_with("nested/.gitattributes sets eol."));
        refused(
            &archive(&[member(b'2', ".gitattributes", b"target")]),
            "tar-attributes",
        );
        assert_eq!(attributes(b"ident -diff\n\t# text export-ignore"), None);
        assert_eq!(attributes(b"[attr]clean !filter"), Some("filter"));
    }
}
