//! Small independent examples for the listing contract. No Git checkout required.
use xpscapes_verifier::tree::{record, show_path, tree_id, Entry, Problem, MAX_ENTRIES};

fn file(name: &[u8]) -> Entry {
    Entry::blob(name, "100644", b"")
}

fn error(entries: &[Entry]) -> (&'static str, String) {
    match record(entries, None).unwrap_err() {
        Problem::Fault { code, text, .. } => (code, text),
        Problem::Skipped(why) => panic!("unexpected SKIPPED: {why}"),
    }
}

#[test]
fn canonical_four_entry_record() {
    let entries = [
        Entry::blob(b"README.md", "100644", b"hi\n"),
        Entry::blob(b"link", "120000", b"README.md"),
        Entry::blob(b"run.sh", "100755", b"#!/bin/sh\n"),
        Entry::blob(b"same.txt", "100644", b"README.md"),
    ];
    let bytes = record(&entries, None).unwrap();
    assert_eq!(bytes.len(), 293);
    assert!(bytes.starts_with(b"(6:stree1(8:kentries((10:tREADME.md2:tf33:b"));
    assert_eq!(
        tree_id(&entries, None).unwrap(),
        "tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38"
    );
    let mut changed = entries.clone();
    changed[1].mode = "100644".into();
    assert_ne!(tree_id(&changed, None), tree_id(&entries, None));
}

#[test]
fn record_lengths_and_phase_order() {
    for n in [1usize, 8, 9, 10, 98, 99, 100, 255] {
        let bytes = record(&[file(&vec![b'a'; n])], None).unwrap();
        assert_eq!(bytes.len(), 41 + 55 + n + (n + 1).to_string().len());
    }
    assert_eq!(error(&[]).0, "empty-folder");
    let mut oversized = file(b"z");
    oversized.size = (1 << 30) + 1;
    assert_eq!(error(&[file(b"/"), oversized]).0, "file-big");
    let mut limit = file(b"z");
    limit.size = 1 << 30;
    assert_eq!(error(&vec![limit; 5]).0, "files-big");
    assert_eq!(error(&[Entry::blob(b"a", "160000", b"")]).0, "submodule");
    assert_eq!(error(&[Entry::blob(b"a", "40000", b"")]).0, "mode");
    assert_eq!(error(&[file(&[b'a'; 1025])]).0, "path-long");
    assert_eq!(error(&vec![file(&[b'a'; 255]); 55_000]).0, "record-big");
    assert_eq!(error(&[file(b"a"), file(b"A"), file(b"/")]).0, "absolute");
    assert_eq!(error(&[file(b"A"), file(b"a"), file(b"a")]).0, "order");
}

#[test]
fn raw_path_rules_and_diagnostics() {
    for (name, expected) in [
        ("a//b", "empty-part"),
        ("a/", "empty-part"),
        ("x/./y", "dot-part"),
        ("../x", "dot-part"),
        ("a\\b", "backslash"),
        ("a\u{7f}", "control"),
        ("/x", "absolute"),
        (".gIt:thing", "git-name"),
        ("x/.git. .", "git-name"),
        ("git~2", "git-name"),
        ("GI7EBA~10", "git-name"),
        ("gitmod~11", "git-name"),
        ("x/.gitmodules", "git-name"),
        ("a*", "windows-name"),
        ("x.", "windows-name"),
        ("x ", "windows-name"),
        ("Lpt1", "windows-name"),
        ("com9.a.b", "windows-name"),
        ("con.txt", "windows-name"),
        ("CON .txt", "windows-name"),
        ("nul  .tar.gz", "windows-name"),
        ("conin$", "windows-name"),
        ("CONOUT$.log", "windows-name"),
    ] {
        assert_eq!(error(&[file(name.as_bytes())]).0, expected, "{name}");
    }
    assert!(tree_id(&[file(b"com0"), file(b"conx")], None).is_ok());
    assert_eq!(error(&[file(&[b'a'; 256])]).0, "part-long");
    assert_eq!(
        error(&[file(b"\xe2\x82x")]).1,
        r"The path \xE2\x82x is not UTF-8."
    );
    assert_eq!(
        show_path(b"\0\\\x7f\xff", None).unwrap(),
        r"\u{0}\u{5C}\u{7F}\xFF"
    );
    assert!(matches!(
        tree_id(&[file("Straße".as_bytes())], None),
        Err(Problem::Skipped(_))
    ));
}

#[test]
fn collisions_also_apply_to_folder_prefixes() {
    assert_eq!(error(&[file(b"a"),file(b"a/b")]).1,
        "The paths a/ and a are one path on a disk that ignores case, the Unicode form or some invisible characters.");
    assert_eq!(error(&[file(b"Docs/x"),file(b"docs/y")]).1,
        "The paths docs/ and Docs/ are one path on a disk that ignores case, the Unicode form or some invisible characters.");
    assert_eq!(error(&[file(b"A/a"), file(b"a")]).0, "collision");
    assert!(tree_id(
        &[file(b"a-b"), file(b"a/b"), file(b"a/c"), file(b"aa/b")],
        None
    )
    .is_ok());
    let files: Vec<_> = (0..MAX_ENTRIES / 2 + 1)
        .map(|n| file(format!("{n:05}/x").as_bytes()))
        .collect();
    assert_eq!(error(&files).0, "entries");
}
