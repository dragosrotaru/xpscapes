//! Pillar 3a — Pal Lisp v2 Language, Scape Header & `.scape` Archive Core.
//!
//! 100% pure Rust `std` (depending only on `xpscapes-protocol`):
//! - `pal`: Pal Lisp v2 tokenizer, AST with source spans, and canonical printer
//! - `eval`: Bounded pure signal/math/curve evaluator (`sig/lfo`, `sig/smooth`, `sig/env`, `let`, `if`, `define`)
//! - `header`: `scape.pal` header validator & Scape inventory inspector
//! - `archive`: Bit-exact `XPSCAPE1` `.scape` packer, unpacker, and manifest verifier

pub mod archive;
pub mod eval;
pub mod header;
pub mod pal;
pub mod pkg;

pub use archive::{
    file_role, is_packed_path, pack_scape, pack_scape_dir, unpack_scape, verify_scape_manifest,
    ArchiveError, FileRole, ManifestRow, PackedScape, UnpackedScape,
};
pub use eval::{eval_pal, EvalContext, EvalError, EvalValue, UserWord, MAX_EVAL_DEPTH, MAX_EVAL_STEPS};
pub use header::{
    inspect_scape_dir, inspect_scape_files, read_scape_header, ScapeHeader, ScapeInventory,
    SceneEntry,
};
pub use pal::{
    parse_pal, parse_pal_with_spans, print_pal, split_arguments, PalArgs, PalError, PalExpr, Span,
    SpannedExpr, MAX_PARSE_DEPTH, PAL_LANGUAGE,
};
pub use pkg::{
    collect_attributions, validate_package_dir, AttributionCredit, PkgDirError, ValidatedPackage,
    ValidatedPackageFile, DEFAULT_SKILL_ENTRYPOINT, PKG_MANIFEST_FILENAME,
};
