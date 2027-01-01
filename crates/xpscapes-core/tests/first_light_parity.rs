use std::fs;
use std::path::PathBuf;

use xpscapes_core::{
    eval_pal, inspect_scape_dir, pack_scape_dir, parse_pal, parse_pal_with_spans,
    read_scape_header, unpack_scape, EvalContext,
};

fn first_light_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../examples/first-light")
}

#[test]
fn parses_all_first_light_pal_files_and_matches_node_manifest_sha256() {
    let dir = first_light_dir();
    let header_src = fs::read_to_string(dir.join("scape.pal")).unwrap();
    let header = read_scape_header(&header_src).unwrap();
    assert_eq!(header.title, "First Light");
    assert_eq!(header.language, 2);

    let inv = inspect_scape_dir(&dir).unwrap();
    assert_eq!(inv.tempo_bpm, 96.0);
    assert_eq!(inv.scenes.len(), 1);
    assert_eq!(inv.scenes[0].name, "main");
    assert_eq!(inv.controls, vec!["control/glow"]);
    assert_eq!(inv.words, vec!["swell"]);
    assert_eq!(inv.synths, vec!["synth/dawn"]);
    assert_eq!(inv.tracks, vec!["band/keys"]);

    // Parse every single `.pal` file in First Light with spans
    for rel in [
        "scape.pal",
        "content/picture.pal",
        "content/tempo.pal",
        "content/band/keys.pal",
        "content/control/glow.pal",
        "content/synth/dawn.pal",
        "content/words/swell.pal",
    ] {
        let src = fs::read_to_string(dir.join(rel)).unwrap();
        let spanned = parse_pal_with_spans(&src)
            .unwrap_or_else(|e| panic!("Failed to parse {rel}: {e}"));
        assert!(spanned.span.end > spanned.span.start);
    }

    // Evaluate tempo.pal
    let tempo_ast = parse_pal(&fs::read_to_string(dir.join("content/tempo.pal")).unwrap()).unwrap();
    let mut ctx = EvalContext::default();
    assert_eq!(eval_pal(&tempo_ast, &mut ctx).unwrap(), 96.0);

    // Exact cross-language archive parity with `@xpscapes/scape-core`:
    let packed = pack_scape_dir(&dir).unwrap();
    assert_eq!(
        packed.id,
        "sha256:6a56da397b71c4bf66dd4ba5a00717641ccf0bdc232a1094cc4c3d7bb23884f0"
    );
    assert_eq!(packed.data.len(), 1251);

    let unpacked = unpack_scape(&packed.data, Some(&packed.id)).unwrap();
    assert_eq!(unpacked.files.len(), 7);
}
