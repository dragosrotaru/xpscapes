//! `scape.pal` header validator and Scape directory/archive inventory inspector.
//!
//! Matches `packages/scape-core/src/modules/scape/_domain/header.ts` bit-for-bit.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::Path;

use crate::archive::collect_dir_files;
use crate::pal::{parse_pal, split_arguments, PalExpr, PAL_LANGUAGE};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScapeHeader {
    pub title: String,
    pub language: i64,
    pub used: Vec<String>,
    pub requires: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SceneEntry {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScapeInventory {
    pub header: ScapeHeader,
    pub tempo_bpm: f64,
    pub scenes: Vec<SceneEntry>,
    pub controls: Vec<String>,
    pub words: Vec<String>,
    pub synths: Vec<String>,
    pub tracks: Vec<String>,
    pub media: Vec<String>,
    pub statements: Vec<String>,
    pub file_count: usize,
    pub total_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeaderError(pub String);

impl fmt::Display for HeaderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for HeaderError {}

fn is_valid_capability(s: &str) -> bool {
    let Some((prefix, ver)) = s.split_once('@') else {
        return false;
    };
    let Some((ns, name)) = prefix.split_once('/') else {
        return false;
    };
    if ns.is_empty() || name.is_empty() || ver.is_empty() {
        return false;
    }
    let valid_part = |p: &str| {
        let mut chars = p.chars();
        let Some(first) = chars.next() else {
            return false;
        };
        first.is_ascii_lowercase()
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
    };
    if !valid_part(ns) || !valid_part(name) {
        return false;
    }
    let vb = ver.as_bytes();
    (b'1'..=b'9').contains(&vb[0]) && vb[1..].iter().all(u8::is_ascii_digit)
}

fn parse_capabilities(expr: Option<&PalExpr>) -> Result<Vec<String>, HeaderError> {
    let Some(expr) = expr else {
        return Ok(Vec::new());
    };
    let PalExpr::List(items) = expr else {
        return Err(HeaderError("Use a list of capabilities.".into()));
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let PalExpr::Symbol(s) = item else {
            return Err(HeaderError(
                "Name each capability with its version, such as layer/rings@1.".into(),
            ));
        };
        if !is_valid_capability(s) {
            return Err(HeaderError(
                "Name each capability with its version, such as layer/rings@1.".into(),
            ));
        }
        let key = &s[..s.find('@').unwrap()];
        if !seen.insert(key.to_owned()) {
            return Err(HeaderError(format!("More than one declaration of {key}")));
        }
        out.push(s.clone());
    }
    out.sort();
    Ok(out)
}

/// Parses and validates `scape.pal` matching `packages/scape-core/src/modules/scape/_domain/header.ts`.
pub fn read_scape_header(source: &str) -> Result<ScapeHeader, HeaderError> {
    let form = parse_pal(source).map_err(|e| HeaderError(e.to_string()))?;
    let PalExpr::List(items) = form else {
        return Err(HeaderError("Use (scape \"Name\") in scape.pal.".into()));
    };
    if items.len() < 2 {
        return Err(HeaderError("Use (scape \"Name\") in scape.pal.".into()));
    }
    let PalExpr::Symbol(head) = &items[0] else {
        return Err(HeaderError("Use (scape \"Name\") in scape.pal.".into()));
    };
    if head != "scape" {
        return Err(HeaderError("Use (scape \"Name\") in scape.pal.".into()));
    }
    let PalExpr::String(raw_title) = &items[1] else {
        return Err(HeaderError("Use (scape \"Name\") in scape.pal.".into()));
    };
    let title = raw_title.trim();
    if title.is_empty() {
        return Err(HeaderError("Use (scape \"Name\") in scape.pal.".into()));
    }

    let args = split_arguments(&items[2..]).map_err(|e| HeaderError(e.to_string()))?;
    if !args.plain.is_empty()
        || args
            .named
            .keys()
            .any(|k| !matches!(k.as_str(), "language" | "used" | "requires"))
    {
        return Err(HeaderError(
            "Use :language, :used or :requires after the Scape name.".into(),
        ));
    }

    let unknown_lang = format!(
        "The player knows Scape language {PAL_LANGUAGE} only. Write :language {PAL_LANGUAGE} or leave it out."
    );
    let language = match args.named.get("language") {
        None => PAL_LANGUAGE,
        Some(PalExpr::Number(n)) if *n == PAL_LANGUAGE as f64 => PAL_LANGUAGE,
        _ => return Err(HeaderError(unknown_lang)),
    };

    let requires = parse_capabilities(args.named.get("requires").copied())?;
    let used = if args.named.contains_key("used") {
        parse_capabilities(args.named.get("used").copied())?
    } else {
        requires.clone()
    };

    if requires.iter().any(|req| !used.contains(req)) {
        return Err(HeaderError(
            "Each required capability must be in the used list.".into(),
        ));
    }

    Ok(ScapeHeader {
        title: title.to_owned(),
        language,
        used,
        requires,
    })
}

/// Inspects an in-memory map of Scape files (`scape.pal`, `content/**`, `statements/**`).
pub fn inspect_scape_files<B: AsRef<[u8]>>(
    files: &BTreeMap<String, B>,
) -> Result<ScapeInventory, HeaderError> {
    let raw_header = files
        .get("scape.pal")
        .ok_or_else(|| HeaderError("Missing scape.pal in Scape files.".into()))?
        .as_ref();
    let header_str = std::str::from_utf8(raw_header)
        .map_err(|_| HeaderError("scape.pal is not valid UTF-8.".into()))?;
    let header = read_scape_header(header_str)?;

    let mut tempo_bpm = 120.0f64;
    let mut scenes = Vec::new();
    let mut controls = Vec::new();
    let mut words = Vec::new();
    let mut synths = Vec::new();
    let mut tracks = Vec::new();
    let mut media = Vec::new();
    let mut statements = Vec::new();
    let mut total_bytes = 0usize;

    for (path, raw_bytes) in files {
        let bytes = raw_bytes.as_ref();
        total_bytes = total_bytes.saturating_add(bytes.len());
        if path == "content/tempo.pal" {
            if let Ok(text) = std::str::from_utf8(bytes) {
                if let Ok(PalExpr::Number(n)) = parse_pal(text) {
                    if n.is_finite() && n > 0.0 {
                        tempo_bpm = n;
                    }
                }
            }
        } else if path == "content/picture.pal" {
            scenes.push(SceneEntry {
                name: "main".into(),
                path: path.clone(),
            });
        } else if let Some(rest) = path.strip_prefix("content/scenes/") {
            if let Some(name) = rest.strip_suffix(".pal") {
                scenes.push(SceneEntry {
                    name: name.to_owned(),
                    path: path.clone(),
                });
            }
        } else if let Some(rest) = path.strip_prefix("content/control/") {
            if let Some(name) = rest.strip_suffix(".pal") {
                controls.push(format!("control/{name}"));
            }
        } else if let Some(rest) = path.strip_prefix("content/words/") {
            if let Some(name) = rest.strip_suffix(".pal") {
                words.push(name.to_owned());
            }
        } else if let Some(rest) = path.strip_prefix("content/synth/") {
            if let Some(name) = rest.strip_suffix(".pal") {
                synths.push(format!("synth/{name}"));
            }
        } else if let Some(rest) = path.strip_prefix("content/band/") {
            if let Some(name) = rest.strip_suffix(".pal") {
                tracks.push(format!("band/{name}"));
            }
        } else if path.starts_with("content/") && !path.ends_with(".pal") {
            media.push(path.clone());
        } else if path.starts_with("statements/") {
            statements.push(path.clone());
        }
    }

    Ok(ScapeInventory {
        header,
        tempo_bpm,
        scenes,
        controls,
        words,
        synths,
        tracks,
        media,
        statements,
        file_count: files.len(),
        total_bytes,
    })
}

/// Inspects a Scape directory on disk.
pub fn inspect_scape_dir(dir: &Path) -> Result<ScapeInventory, HeaderError> {
    let files = collect_dir_files(dir).map_err(|e| HeaderError(e.to_string()))?;
    inspect_scape_files(&files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_header_with_used_and_requires() {
        let h = read_scape_header(
            "(scape \"Aurora\" :language 2 :used (layer/rings@1 sig/lfo@1) :requires (layer/rings@1))",
        )
        .unwrap();
        assert_eq!(h.title, "Aurora");
        assert_eq!(h.language, 2);
        assert_eq!(h.used, vec!["layer/rings@1", "sig/lfo@1"]);
        assert_eq!(h.requires, vec!["layer/rings@1"]);
    }

    #[test]
    fn rejects_language_1_and_undeclared_required() {
        assert!(read_scape_header("(scape \"Old\" :language 1)").is_err());
        assert!(read_scape_header(
            "(scape \"Bad\" :used (layer/a@1) :requires (layer/b@1))"
        )
        .is_err());
    }
}
