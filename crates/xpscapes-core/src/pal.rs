//! Pure-Rust Pal Lisp v2 tokenizer, AST parser with source spans, and canonical printer.
//!
//! Matches `packages/scape-core/src/modules/lisp/_domain/parse.ts`:
//! - Comments starting with `;` to end of line
//! - Lists `(...)`, keywords `:name`, booleans `true`/`false`, symbols, strings with strict escapes
//!   (`\"`, `\\`, `\n`, `\t`), finite numbers (int & float including scientific notation `1e-7`)
//! - Hard nesting depth cap (`MAX_PARSE_DEPTH = 256`)

use std::collections::BTreeMap;
use std::fmt;

pub const PAL_LANGUAGE: i64 = 2;
pub const MAX_PARSE_DEPTH: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub start: usize,
    pub end: usize,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone)]
pub enum PalExpr {
    Number(f64),
    Bool(bool),
    Keyword(String),
    Symbol(String),
    String(String),
    List(Vec<PalExpr>),
}

impl PartialEq for PalExpr {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Number(a), Self::Number(b)) => a.to_bits() == b.to_bits(),
            (Self::Bool(a), Self::Bool(b)) => a == b,
            (Self::Keyword(a), Self::Keyword(b)) => a == b,
            (Self::Symbol(a), Self::Symbol(b)) => a == b,
            (Self::String(a), Self::String(b)) => a == b,
            (Self::List(a), Self::List(b)) => a == b,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpannedExpr {
    pub expr: PalExpr,
    pub span: Span,
    pub children: Vec<SpannedExpr>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PalError {
    pub message: String,
    pub span: Option<Span>,
}

impl PalError {
    fn new(message: impl Into<String>, span: Option<Span>) -> Self {
        Self {
            message: message.into(),
            span,
        }
    }
}

impl fmt::Display for PalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(span) = self.span {
            write!(f, "{} (line {}, col {})", self.message, span.line, span.col)
        } else {
            f.write_str(&self.message)
        }
    }
}

impl std::error::Error for PalError {}

fn is_ws(c: char) -> bool {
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

fn is_delim(c: char) -> bool {
    is_ws(c) || matches!(c, '(' | ')' | '"' | ';')
}

/// Matches `parse.ts`: `/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/`.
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

#[derive(Debug, Clone)]
enum TokenKind {
    LParen,
    RParen,
    String(String),
    Atom(String),
}

#[derive(Debug, Clone)]
struct Token {
    kind: TokenKind,
    span: Span,
}

fn tokenize(source: &str) -> Result<Vec<Token>, PalError> {
    let mut out = Vec::new();
    let mut chars = source.char_indices().peekable();
    let mut line = 1usize;
    let mut col = 1usize;

    while let Some(&(idx, c)) = chars.peek() {
        if is_ws(c) {
            chars.next();
            if c == '\n' {
                line += 1;
                col = 1;
            } else {
                col += 1;
            }
        } else if c == ';' {
            while let Some(&(_, ch)) = chars.peek() {
                if ch == '\n' {
                    break;
                }
                chars.next();
                col += 1;
            }
        } else if c == '(' {
            let span = Span {
                start: idx,
                end: idx + 1,
                line,
                col,
            };
            chars.next();
            col += 1;
            out.push(Token {
                kind: TokenKind::LParen,
                span,
            });
        } else if c == ')' {
            let span = Span {
                start: idx,
                end: idx + 1,
                line,
                col,
            };
            chars.next();
            col += 1;
            out.push(Token {
                kind: TokenKind::RParen,
                span,
            });
        } else if c == '"' {
            let start = idx;
            let start_line = line;
            let start_col = col;
            chars.next();
            col += 1;
            let mut text = String::new();
            let mut closed = false;
            let mut end = start;
            while let Some((ci, ch)) = chars.next() {
                if ch == '"' {
                    end = ci + 1;
                    col += 1;
                    closed = true;
                    break;
                }
                if ch == '\\' {
                    col += 1;
                    match chars.next() {
                        Some((_, '"')) => {
                            text.push('"');
                            col += 1;
                        }
                        Some((_, '\\')) => {
                            text.push('\\');
                            col += 1;
                        }
                        Some((_, 'n')) => {
                            text.push('\n');
                            col += 1;
                        }
                        Some((_, 't')) => {
                            text.push('\t');
                            col += 1;
                        }
                        Some((_, other)) => {
                            return Err(PalError::new(
                                format!(
                                    "\"\\{other}\" is not known in a text. Write \\\" for a quote and \\\\ for a backslash."
                                ),
                                Some(Span {
                                    start,
                                    end: ci + 1,
                                    line: start_line,
                                    col: start_col,
                                }),
                            ));
                        }
                        None => {
                            return Err(PalError::new(
                                "A text has no closing quote.",
                                Some(Span {
                                    start,
                                    end: source.len(),
                                    line: start_line,
                                    col: start_col,
                                }),
                            ));
                        }
                    }
                } else {
                    if ch == '\n' {
                        line += 1;
                        col = 1;
                    } else {
                        col += 1;
                    }
                    text.push(ch);
                }
            }
            if !closed {
                return Err(PalError::new(
                    "A text has no closing quote.",
                    Some(Span {
                        start,
                        end: source.len(),
                        line: start_line,
                        col: start_col,
                    }),
                ));
            }
            out.push(Token {
                kind: TokenKind::String(text),
                span: Span {
                    start,
                    end,
                    line: start_line,
                    col: start_col,
                },
            });
        } else {
            let start = idx;
            let start_line = line;
            let start_col = col;
            let mut end = idx;
            while let Some(&(ci, ch)) = chars.peek() {
                if is_delim(ch) {
                    break;
                }
                chars.next();
                end = ci + ch.len_utf8();
                col += 1;
            }
            out.push(Token {
                kind: TokenKind::Atom(source[start..end].to_owned()),
                span: Span {
                    start,
                    end,
                    line: start_line,
                    col: start_col,
                },
            });
        }
    }

    Ok(out)
}

fn parse_node(tokens: &[Token], at: &mut usize, depth: usize) -> Result<SpannedExpr, PalError> {
    let tok = tokens
        .get(*at)
        .ok_or_else(|| PalError::new("A parenthesis is not closed.", None))?;
    *at += 1;

    match &tok.kind {
        TokenKind::RParen => Err(PalError::new(
            "There is a \")\" with no \"(\" before it.",
            Some(tok.span),
        )),
        TokenKind::String(s) => Ok(SpannedExpr {
            expr: PalExpr::String(s.clone()),
            span: tok.span,
            children: Vec::new(),
        }),
        TokenKind::Atom(atom) => {
            let expr = if atom == "true" {
                PalExpr::Bool(true)
            } else if atom == "false" {
                PalExpr::Bool(false)
            } else if let Some(kw) = atom.strip_prefix(':') {
                if kw.is_empty() {
                    PalExpr::Symbol(atom.clone())
                } else {
                    PalExpr::Keyword(kw.to_owned())
                }
            } else if is_pal_number(atom) {
                let value: f64 = atom
                    .parse()
                    .map_err(|_| PalError::new(format!("The number {atom} is invalid."), Some(tok.span)))?;
                if !value.is_finite() {
                    return Err(PalError::new(
                        format!("The number {atom} is too large."),
                        Some(tok.span),
                    ));
                }
                PalExpr::Number(value)
            } else {
                PalExpr::Symbol(atom.clone())
            };
            Ok(SpannedExpr {
                expr,
                span: tok.span,
                children: Vec::new(),
            })
        }
        TokenKind::LParen => {
            if depth >= MAX_PARSE_DEPTH {
                return Err(PalError::new(
                    "The form is nested too deeply.",
                    Some(tok.span),
                ));
            }
            let mut children = Vec::new();
            let mut exprs = Vec::new();
            loop {
                let next = tokens
                    .get(*at)
                    .ok_or_else(|| PalError::new("A parenthesis is not closed.", Some(tok.span)))?;
                if matches!(next.kind, TokenKind::RParen) {
                    let close_span = next.span;
                    *at += 1;
                    let span = Span {
                        start: tok.span.start,
                        end: close_span.end,
                        line: tok.span.line,
                        col: tok.span.col,
                    };
                    return Ok(SpannedExpr {
                        expr: PalExpr::List(exprs),
                        span,
                        children,
                    });
                }
                let child = parse_node(tokens, at, depth + 1)?;
                exprs.push(child.expr.clone());
                children.push(child);
            }
        }
    }
}

/// Parses a single Pal Lisp v2 form with source spans.
pub fn parse_pal_with_spans(source: &str) -> Result<SpannedExpr, PalError> {
    let source = source.strip_prefix('\u{FEFF}').unwrap_or(source);
    let tokens = tokenize(source)?;
    if tokens.is_empty() {
        return Err(PalError::new("The file is empty.", None));
    }
    let mut at = 0usize;
    let node = parse_node(&tokens, &mut at, 0)?;
    if at < tokens.len() {
        return Err(PalError::new(
            "The file has more than one form. Put them in one list.",
            Some(tokens[at].span),
        ));
    }
    Ok(node)
}

/// Parses a single Pal Lisp v2 form.
pub fn parse_pal(source: &str) -> Result<PalExpr, PalError> {
    parse_pal_with_spans(source).map(|s| s.expr)
}

/// Splits plain positional arguments and named `:keyword value` pairs matching `splitArguments`.
#[derive(Debug, Clone, PartialEq)]
pub struct PalArgs<'a> {
    pub plain: Vec<&'a PalExpr>,
    pub named: BTreeMap<String, &'a PalExpr>,
}

pub fn split_arguments(items: &[PalExpr]) -> Result<PalArgs<'_>, PalError> {
    let mut plain = Vec::new();
    let mut named = BTreeMap::new();
    let mut i = 0;
    while i < items.len() {
        if let PalExpr::Keyword(kw) = &items[i] {
            let value = items.get(i + 1).ok_or_else(|| {
                PalError::new(format!("\":{kw}\" has no value after it."), None)
            })?;
            if named.contains_key(kw) {
                return Err(PalError::new(
                    format!("\":{kw}\" occurs twice. Keep one value."),
                    None,
                ));
            }
            named.insert(kw.clone(), value);
            i += 2;
        } else {
            plain.push(&items[i]);
            i += 1;
        }
    }
    Ok(PalArgs { plain, named })
}

/// Prints a `PalExpr` back into Pal v2 source text.
pub fn print_pal(expr: &PalExpr) -> Result<String, PalError> {
    match expr {
        PalExpr::Number(n) => {
            if !n.is_finite() {
                return Err(PalError::new(
                    "A number that is not finite cannot be written.",
                    None,
                ));
            }
            if n.to_bits() == (-0.0f64).to_bits() {
                Ok("-0".into())
            } else {
                Ok(n.to_string())
            }
        }
        PalExpr::Bool(b) => Ok(if *b { "true" } else { "false" }.into()),
        PalExpr::Keyword(k) => Ok(format!(":{k}")),
        PalExpr::Symbol(s) => {
            if s.is_empty() || s.chars().any(is_delim) || is_pal_number(s) {
                return Err(PalError::new(
                    format!("\"{s}\" cannot be written as a word."),
                    None,
                ));
            }
            Ok(s.clone())
        }
        PalExpr::String(s) => {
            let mut out = String::with_capacity(s.len() + 2);
            out.push('"');
            for ch in s.chars() {
                match ch {
                    '"' => out.push_str("\\\""),
                    '\\' => out.push_str("\\\\"),
                    '\n' => out.push_str("\\n"),
                    '\t' => out.push_str("\\t"),
                    other => out.push(other),
                }
            }
            out.push('"');
            Ok(out)
        }
        PalExpr::List(items) => {
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                parts.push(print_pal(item)?);
            }
            Ok(format!("({})", parts.join(" ")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_first_light_forms_and_spans() {
        let src = "; comment\n(scape \"First Light\" :language 2)";
        let spanned = parse_pal_with_spans(src).unwrap();
        assert_eq!(spanned.span.line, 2);
        assert_eq!(spanned.span.col, 1);
        assert_eq!(
            spanned.expr,
            PalExpr::List(vec![
                PalExpr::Symbol("scape".into()),
                PalExpr::String("First Light".into()),
                PalExpr::Keyword("language".into()),
                PalExpr::Number(2.0),
            ])
        );
        assert_eq!(print_pal(&spanned.expr).unwrap(), "(scape \"First Light\" :language 2)");
    }

    #[test]
    fn enforces_max_parse_depth() {
        let deep = format!("{}{}", "(".repeat(260), ")".repeat(260));
        let err = parse_pal(&deep).unwrap_err();
        assert!(err.message.contains("nested too deeply"));
    }
}
