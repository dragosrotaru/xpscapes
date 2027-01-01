//! Pure-Rust Pal Language 2 parser, canonical printer, and `scape.pal` header validator.
//!
//! Matches `packages/scape-core/src/modules/lisp/_domain/parse.ts` and
//! `packages/scape-core/src/modules/scape/_domain/header.ts`:
//! - Language 2 ONLY (`:language 2` or omitted; Language 1 is strictly rejected).
//! - Exponents (`1e-7`), strict escapes (`\"`, `\\`, `\n`, `\t`), depth limit 256.
//! - Exact ECMA-262 `Number::toString()` canonical number printing (with `-0` preserved as `"-0"`).
//! - Exact UTF-8 preservation inside quoted texts (no Unicode NFC/NFD normalization).

use std::collections::{BTreeMap, BTreeSet};

/// The sole Pal language version.
pub const PAL_LANGUAGE: i64 = 2;

/// Maximum nesting depth matching `parse.ts` `MAX_PARSE_DEPTH` (256).
pub const MAX_PARSE_DEPTH: usize = 256;

/// Pal Language 2 AST node.
#[derive(Debug, Clone)]
pub enum PalAst {
    Num(f64),
    Word(String),
    Text(String),
    List(Vec<PalAst>),
}

/// Bit-exact equality (distinguishes `-0.0` vs `+0.0`).
impl PartialEq for PalAst {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Num(a), Self::Num(b)) => a.to_bits() == b.to_bits(),
            (Self::Word(a), Self::Word(b)) => a == b,
            (Self::Text(a), Self::Text(b)) => a == b,
            (Self::List(a), Self::List(b)) => a == b,
            _ => false,
        }
    }
}

/// Parsed and validated `scape.pal` header contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PalHeader {
    pub title: String,
    pub language: i64,
    pub used: Vec<String>,
    pub requires: Vec<String>,
}

/// Matches ECMAScript `\s` whitespace character class exactly.
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{000B}'
            | '\u{000C}'
            | '\r'
            | ' '
            | '\u{00A0}'
            | '\u{FEFF}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
    )
}

fn is_token_delimiter(c: char) -> bool {
    is_js_whitespace(c) || matches!(c, '(' | ')' | '"' | ';')
}

/// Matches `parse.ts` `NUMBER = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/`.
pub fn is_pal_number(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    if b.get(i) == Some(&b'-') {
        i += 1;
    }
    if i >= b.len() {
        return false;
    }
    if b[i] == b'.' {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
    } else if b[i].is_ascii_digit() {
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if b.get(i) == Some(&b'.') {
            i += 1;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
        }
    } else {
        return false;
    }

    if i == b.len() {
        return true;
    }
    if matches!(b[i], b'e' | b'E') {
        i += 1;
        if matches!(b.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        let exp_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        return i > exp_start && i == b.len();
    }
    false
}

enum Token {
    LParen,
    RParen,
    Text(String),
    Atom(String),
}

fn tokenize(source: &str) -> Result<Vec<Token>, String> {
    let mut out = Vec::new();
    let mut chars = source.char_indices().peekable();

    while let Some(&(idx, c)) = chars.peek() {
        if is_js_whitespace(c) {
            chars.next();
        } else if c == ';' {
            chars.next();
            while let Some(&(_, d)) = chars.peek() {
                if d == '\n' {
                    break;
                }
                chars.next();
            }
        } else if c == '(' {
            chars.next();
            out.push(Token::LParen);
        } else if c == ')' {
            chars.next();
            out.push(Token::RParen);
        } else if c == '"' {
            chars.next();
            let mut text = String::new();
            let mut closed = false;
            while let Some((_, d)) = chars.next() {
                if d == '"' {
                    closed = true;
                    break;
                }
                if d == '\\' {
                    match chars.next() {
                        Some((_, '"')) => text.push('"'),
                        Some((_, '\\')) => text.push('\\'),
                        Some((_, 'n')) => text.push('\n'),
                        Some((_, 't')) => text.push('\t'),
                        Some((_, other)) => {
                            return Err(format!(
                                "\"\\{other}\" is not known in a text. Write \\\" for a quote and \\\\ for a backslash."
                            ));
                        }
                        None => {
                            return Err(
                                "\"\\\" is not known in a text. Write \\\" for a quote and \\\\ for a backslash."
                                    .into(),
                            );
                        }
                    }
                } else {
                    text.push(d);
                }
            }
            if !closed {
                return Err("A text has no closing quote.".into());
            }
            out.push(Token::Text(text));
        } else {
            let start = idx;
            let mut end = idx;
            while let Some(&(pos, d)) = chars.peek() {
                if is_token_delimiter(d) {
                    break;
                }
                end = pos + d.len_utf8();
                chars.next();
            }
            out.push(Token::Atom(source[start..end].to_owned()));
        }
    }

    Ok(out)
}

/// Parse one Pal Language 2 form from `source`.
pub fn parse(source: &str) -> Result<PalAst, String> {
    let tokens = tokenize(source)?;
    if tokens.is_empty() {
        return Err("The file is empty.".into());
    }
    let mut at = 0usize;
    let ast = read_form(&tokens, &mut at, 0)?;
    if at < tokens.len() {
        return Err("The file has more than one form. Put them in one list.".into());
    }
    Ok(ast)
}

fn read_form(tokens: &[Token], at: &mut usize, depth: usize) -> Result<PalAst, String> {
    let Some(tok) = tokens.get(*at) else {
        return Err("A parenthesis is not closed.".into());
    };
    *at += 1;
    match tok {
        Token::Text(t) => Ok(PalAst::Text(t.clone())),
        Token::RParen => Err("There is a \")\" with no \"(\" before it.".into()),
        Token::Atom(s) => {
            if !is_pal_number(s) {
                return Ok(PalAst::Word(s.clone()));
            }
            let val: f64 = s
                .parse()
                .map_err(|_| format!("The number {s} is not valid."))?;
            if !val.is_finite() {
                return Err(format!("The number {s} is too large."));
            }
            Ok(PalAst::Num(val))
        }
        Token::LParen => {
            if depth >= MAX_PARSE_DEPTH {
                return Err("The form is nested too deeply.".into());
            }
            let mut items = Vec::new();
            loop {
                match tokens.get(*at) {
                    None => return Err("A parenthesis is not closed.".into()),
                    Some(Token::RParen) => {
                        *at += 1;
                        return Ok(PalAst::List(items));
                    }
                    Some(_) => {
                        items.push(read_form(tokens, at, depth + 1)?);
                    }
                }
            }
        }
    }
}

/// Format a finite `f64` identically to `parse.ts` `printNumber`:
/// preserves `-0.0` as `"-0"` and formats all other finite values via ECMA-262 §6.1.6.1.20
/// `Number::toString()`.
pub fn print_number(value: f64) -> Result<String, String> {
    if !value.is_finite() {
        return Err("A number that is not finite cannot be written.".into());
    }
    if value.to_bits() == (-0.0_f64).to_bits() {
        return Ok("-0".into());
    }
    if value == 0.0 {
        return Ok("0".into());
    }

    let neg = value < 0.0;
    let abs = if neg { -value } else { value };

    // Rust's `{:e}` uses shortest round-trip IEEE-754 decimal digits (Dragonbox/Dragon),
    // giving the exact shortest significand `digits` (length k) and base-10 exponent `exp`.
    let sci = format!("{abs:e}");
    let (mantissa, exp_str) = sci
        .split_once('e')
        .expect("scientific formatting must contain 'e'");
    let exp: i32 = exp_str.parse().expect("valid exponent");
    let digits: String = mantissa.chars().filter(|&c| c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1;

    let mut out = String::with_capacity(28);
    if neg {
        out.push('-');
    }

    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        if k == 1 {
            out.push_str(&digits);
        } else {
            out.push_str(&digits[..1]);
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        let e = n - 1;
        if e >= 0 {
            out.push('+');
            out.push_str(&e.to_string());
        } else {
            out.push('-');
            out.push_str(&(-e).to_string());
        }
    }

    Ok(out)
}

fn print_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

/// Canonically print a Pal Language 2 AST form (exact parity with `parse.ts` `print`).
pub fn print(ast: &PalAst) -> Result<String, String> {
    match ast {
        PalAst::Num(v) => print_number(*v),
        PalAst::Text(t) => Ok(print_text(t)),
        PalAst::Word(w) => {
            if w.is_empty() || w.chars().any(is_token_delimiter) || is_pal_number(w) {
                return Err(format!("\"{w}\" cannot be written as a word."));
            }
            Ok(w.clone())
        }
        PalAst::List(items) => {
            let mut out = String::new();
            out.push('(');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(' ');
                }
                out.push_str(&print(item)?);
            }
            out.push(')');
            Ok(out)
        }
    }
}

/// Canonicalize a Pal Language 2 source file (`print(parse(source))`).
pub fn canonical_form(source: &str) -> Result<String, String> {
    print(&parse(source)?)
}

fn is_valid_capability(item: &str) -> bool {
    // ^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*@[1-9][0-9]*$
    let Some((left, version)) = item.split_once('@') else {
        return false;
    };
    let Some((group, name)) = left.split_once('/') else {
        return false;
    };
    let valid_part = |p: &str| {
        let mut bytes = p.bytes();
        let Some(first) = bytes.next() else {
            return false;
        };
        first.is_ascii_lowercase()
            && bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
    };
    let mut vbytes = version.bytes();
    let valid_ver = match vbytes.next() {
        Some(b'1'..=b'9') => vbytes.all(|b| b.is_ascii_digit()),
        _ => false,
    };
    valid_part(group) && valid_part(name) && valid_ver
}

fn parse_capabilities(node: Option<&PalAst>) -> Result<Vec<String>, String> {
    let Some(ast) = node else {
        return Ok(Vec::new());
    };
    let PalAst::List(items) = ast else {
        return Err("Use a list of capabilities.".into());
    };
    let mut seen_keys = BTreeSet::new();
    let mut result = Vec::with_capacity(items.len());
    for item in items {
        let PalAst::Word(w) = item else {
            return Err("Name each capability with its version, such as layer/rings@1.".into());
        };
        if !is_valid_capability(w) {
            return Err("Name each capability with its version, such as layer/rings@1.".into());
        }
        let key = w.split_once('@').unwrap().0;
        if !seen_keys.insert(key.to_owned()) {
            return Err(format!("More than one declaration of {key}"));
        }
        result.push(w.clone());
    }
    result.sort();
    Ok(result)
}

/// Parse and validate `scape.pal` header (Language 2 ONLY, matching `header.ts`).
pub fn parse_header(source: &str) -> Result<PalHeader, String> {
    let form = parse(source)?;
    let PalAst::List(items) = form else {
        return Err("Use (scape \"Name\") in scape.pal.".into());
    };
    if items.len() < 2 {
        return Err("Use (scape \"Name\") in scape.pal.".into());
    }
    if !matches!(&items[0], PalAst::Word(w) if w == "scape") {
        return Err("Use (scape \"Name\") in scape.pal.".into());
    }
    let PalAst::Text(raw_title) = &items[1] else {
        return Err("Use (scape \"Name\") in scape.pal.".into());
    };
    let title = raw_title.trim().to_owned();
    if title.is_empty() {
        return Err("Use (scape \"Name\") in scape.pal.".into());
    }

    // Split remaining arguments into plain and named (matching `splitArguments`).
    let mut named: BTreeMap<String, &PalAst> = BTreeMap::new();
    let mut i = 2usize;
    while i < items.len() {
        match &items[i] {
            PalAst::Word(w) if w.starts_with(':') => {
                let Some(val) = items.get(i + 1) else {
                    return Err(format!("\"{w}\" has no value after it."));
                };
                let key = &w[1..];
                if named.contains_key(key) {
                    return Err(format!("\"{w}\" occurs twice. Keep one value."));
                }
                if !matches!(key, "language" | "used" | "requires") {
                    return Err("Use :language, :used or :requires after the Scape name.".into());
                }
                named.insert(key.to_owned(), val);
                i += 2;
            }
            _ => {
                return Err("Use :language, :used or :requires after the Scape name.".into());
            }
        }
    }

    // `:language` must be 2 or absent (Language 1 is strictly refused).
    if let Some(lang_ast) = named.get("language") {
        let ok =
            matches!(lang_ast, PalAst::Num(v) if *v == 2.0 && v.to_bits() == 2.0_f64.to_bits());
        if !ok {
            return Err(
                "The player knows Scape language 2 only. Write :language 2 or leave it out.".into(),
            );
        }
    }

    let requires = parse_capabilities(named.get("requires").copied())?;
    let used = if named.contains_key("used") {
        parse_capabilities(named.get("used").copied())?
    } else {
        requires.clone()
    };

    if requires.iter().any(|req| !used.contains(req)) {
        return Err("Each required capability must be in the used list.".into());
    }

    Ok(PalHeader {
        title,
        language: PAL_LANGUAGE,
        used,
        requires,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pal_language_2_numbers_escapes_and_ecma_printing() {
        assert_eq!(parse("1e-7").unwrap(), PalAst::Num(1e-7));
        assert_eq!(canonical_form("1e-7").unwrap(), "1e-7");
        assert_eq!(canonical_form("1e-6").unwrap(), "0.000001");
        assert_eq!(canonical_form("1.0").unwrap(), "1");
        assert_eq!(canonical_form("1").unwrap(), "1");
        assert_eq!(canonical_form("0.55").unwrap(), "0.55");
        assert_eq!(canonical_form("-0").unwrap(), "-0");
        assert_eq!(canonical_form("1e20").unwrap(), "100000000000000000000");
        assert_eq!(canonical_form("1e21").unwrap(), "1e+21");
        assert_eq!(
            canonical_form("(0 . 3 . 5 . 3 .)").unwrap(),
            "(0 . 3 . 5 . 3 .)"
        );
        assert_eq!(canonical_form("\"a\\nb\"").unwrap(), "\"a\\nb\"");
        assert_eq!(
            canonical_form("\"say \\\"yes\\\"\"").unwrap(),
            "\"say \\\"yes\\\"\""
        );
        // Preserves raw NFC vs NFD UTF-8 verbatim
        assert_eq!(
            canonical_form("(\"Cafe\u{0301}\")").unwrap(),
            "(\"Cafe\u{0301}\")"
        );
        assert_eq!(
            canonical_form("(\"Caf\u{00e9}\")").unwrap(),
            "(\"Caf\u{00e9}\")"
        );

        // Rejections matching conformance-v1.json
        assert!(parse("\"\\r\"").is_err());
        assert!(parse("1e9999").is_err());
        assert!(parse("(a) (b)").is_err());
        assert!(parse("").is_err());
        assert!(parse("; comment only\n").is_err());

        // Exact depth boundary: 256 allowed, 257 rejected
        let depth_256 = format!("{}{}{}", "(".repeat(256), "x", ")".repeat(256));
        assert!(parse(&depth_256).is_ok());
        let depth_257 = format!("{}{}{}", "(".repeat(257), "x", ")".repeat(257));
        assert!(parse(&depth_257).is_err());
    }

    #[test]
    fn scape_header_enforces_language_2_only() {
        let h1 = parse_header("(scape \"Night\")").unwrap();
        assert_eq!(h1.title, "Night");
        assert_eq!(h1.language, 2);

        let h2 = parse_header("(scape \"Night\" :language 2)").unwrap();
        assert_eq!(h1, h2);

        let h3 = parse_header("(scape \"Night\" :requires (layer/rings@1))").unwrap();
        assert_eq!(h3.used, vec!["layer/rings@1"]);
        assert_eq!(h3.requires, vec!["layer/rings@1"]);

        for bad in [
            "(scape \"Night\" :language 1)",
            "(scape \"Night\" :language 3)",
            "(scape \"Night\" :language \"2\")",
            "(scape \"Night\" :language 2 :language 2)",
            "(scape \"Night\" :future 2)",
            "(scape \"Night\" :used (rings))",
            "(scape \"Night\" :used (layer/rings@1 layer/rings@2))",
            "(scape \"Night\" :requires (voice/sub@1) :used ())",
            "(scape \"Night\" :requires (\"voice/sub@1\"))",
        ] {
            assert!(parse_header(bad).is_err(), "Expected error for: {bad}");
        }
    }
}
