//! Pure-Rust bounded Pal Lisp v2 evaluator for signal, math, and curve expressions.
//!
//! Supports:
//! - Math & curves: `+`, `-`, `*`, `/`, `sin`, `cos`, `abs`, `min`, `max`, `clamp`, `mix`,
//!   `smoothstep`, `pow`, `sqrt`, `floor`, `ceil`, `mod`, constants `pi` / `tau`
//! - Logic & control: `<`, `<=`, `>`, `>=`, `=`, `and`, `or`, `not`, `let`, `if`
//! - Scape signal words: `sig/lfo`, `sig/smooth`, `sig/env`, `bars`, `range`, user `define` words
//! - Strict DoS caps: `MAX_EVAL_STEPS = 10_000`, `MAX_EVAL_DEPTH = 64` (fail-closed)

use std::collections::BTreeMap;
use std::f64::consts::{PI, TAU};
use std::fmt;

use crate::pal::{split_arguments, PalExpr};

pub const MAX_EVAL_STEPS: usize = 10_000;
pub const MAX_EVAL_DEPTH: usize = 64;

#[derive(Debug, Clone, PartialEq)]
pub enum EvalValue {
    Num(f64),
    Bool(bool),
    Str(String),
    List(Vec<EvalValue>),
}

impl EvalValue {
    pub fn as_num(&self) -> Result<f64, EvalError> {
        match self {
            Self::Num(n) if n.is_finite() => Ok(*n),
            Self::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
            _ => Err(EvalError::TypeError("Expected a finite number.".into())),
        }
    }

    pub fn as_bool(&self) -> bool {
        match self {
            Self::Bool(b) => *b,
            Self::Num(n) => *n != 0.0,
            Self::Str(s) => !s.is_empty(),
            Self::List(items) => !items.is_empty(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EvalError {
    StepLimitExceeded { max: usize },
    DepthLimitExceeded { max: usize },
    UnknownSymbol(String),
    UnknownOperation(String),
    ArityError(String),
    TypeError(String),
    DivisionByZero,
    NonFiniteResult,
    InvalidForm(String),
}

impl fmt::Display for EvalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::StepLimitExceeded { max } => {
                write!(f, "Evaluation exceeded maximum step limit ({max}).")
            }
            Self::DepthLimitExceeded { max } => {
                write!(f, "Evaluation exceeded maximum recursion depth ({max}).")
            }
            Self::UnknownSymbol(s) => write!(f, "Unknown symbol: {s}"),
            Self::UnknownOperation(op) => write!(f, "Unknown operation: {op}"),
            Self::ArityError(m) | Self::TypeError(m) | Self::InvalidForm(m) => f.write_str(m),
            Self::DivisionByZero => write!(f, "Division by zero."),
            Self::NonFiniteResult => write!(f, "Non-finite numeric result."),
        }
    }
}

impl std::error::Error for EvalError {}

/// A parsed `(define <name> :param <default>... <body>)` reusable word.
#[derive(Debug, Clone, PartialEq)]
pub struct UserWord {
    pub name: String,
    pub defaults: BTreeMap<String, PalExpr>,
    pub body: PalExpr,
}

/// Parse a `(define name :param default ... body)` form (e.g. `content/words/swell.pal`).
pub fn parse_define_word(expr: &PalExpr) -> Result<UserWord, EvalError> {
    let PalExpr::List(items) = expr else {
        return Err(EvalError::InvalidForm("Expected (define ...) list.".into()));
    };
    if items.len() < 3 {
        return Err(EvalError::InvalidForm(
            "define requires a name and body expression.".into(),
        ));
    }
    let PalExpr::Symbol(head) = &items[0] else {
        return Err(EvalError::InvalidForm("Expected define symbol.".into()));
    };
    if head != "define" {
        return Err(EvalError::InvalidForm("Expected define form.".into()));
    }
    let PalExpr::Symbol(name) = &items[1] else {
        return Err(EvalError::InvalidForm(
            "define name must be a symbol.".into(),
        ));
    };
    let args = split_arguments(&items[2..])
        .map_err(|e| EvalError::InvalidForm(e.message))?;
    if args.plain.len() != 1 {
        return Err(EvalError::InvalidForm(
            "define must have exactly one body expression.".into(),
        ));
    }
    let mut defaults = BTreeMap::new();
    for (k, v) in args.named {
        defaults.insert(k, v.clone());
    }
    Ok(UserWord {
        name: name.clone(),
        defaults,
        body: args.plain[0].clone(),
    })
}

/// Runtime evaluation context carrying clock/bars, signal variables, user words, and stateful smoothers.
#[derive(Debug, Clone)]
pub struct EvalContext {
    pub time_sec: f64,
    pub dt_sec: f64,
    pub tempo_bpm: f64,
    pub bars: f64,
    pub vars: BTreeMap<String, EvalValue>,
    pub words: BTreeMap<String, UserWord>,
    pub smooth_state: BTreeMap<String, f64>,
    pub max_steps: usize,
    pub max_depth: usize,
    steps: usize,
}

impl Default for EvalContext {
    fn default() -> Self {
        Self {
            time_sec: 0.0,
            dt_sec: 1.0 / 60.0,
            tempo_bpm: 120.0,
            bars: 0.0,
            vars: BTreeMap::new(),
            words: BTreeMap::new(),
            smooth_state: BTreeMap::new(),
            max_steps: MAX_EVAL_STEPS,
            max_depth: MAX_EVAL_DEPTH,
            steps: 0,
        }
    }
}

impl EvalContext {
    pub fn new(tempo_bpm: f64) -> Self {
        Self {
            tempo_bpm: if tempo_bpm.is_finite() && tempo_bpm > 0.0 {
                tempo_bpm
            } else {
                120.0
            },
            ..Self::default()
        }
    }

    pub fn set_time(&mut self, time_sec: f64, dt_sec: f64) {
        self.time_sec = time_sec;
        self.dt_sec = dt_sec;
        // 4 beats per bar: bars = time_sec * (bpm / 60) / 4
        self.bars = time_sec * (self.tempo_bpm / 240.0);
    }

    pub fn reset_step_budget(&mut self) {
        self.steps = 0;
    }

    pub fn steps_used(&self) -> usize {
        self.steps
    }

    pub fn register_word(&mut self, word: UserWord) {
        self.words.insert(word.name.clone(), word);
    }

    fn tick_step(&mut self) -> Result<(), EvalError> {
        self.steps += 1;
        if self.steps > self.max_steps {
            return Err(EvalError::StepLimitExceeded {
                max: self.max_steps,
            });
        }
        Ok(())
    }
}

fn check_finite(n: f64) -> Result<EvalValue, EvalError> {
    if n.is_finite() {
        Ok(EvalValue::Num(n))
    } else {
        Err(EvalError::NonFiniteResult)
    }
}

/// Evaluates a Pal Lisp v2 expression to a numeric value.
pub fn eval_pal(expr: &PalExpr, ctx: &mut EvalContext) -> Result<f64, EvalError> {
    ctx.reset_step_budget();
    eval_value(expr, ctx, 0)?.as_num()
}

/// Evaluates a Pal Lisp v2 expression to a general `EvalValue`.
pub fn eval_pal_value(expr: &PalExpr, ctx: &mut EvalContext) -> Result<EvalValue, EvalError> {
    ctx.reset_step_budget();
    eval_value(expr, ctx, 0)
}

fn eval_value(expr: &PalExpr, ctx: &mut EvalContext, depth: usize) -> Result<EvalValue, EvalError> {
    if depth >= ctx.max_depth {
        return Err(EvalError::DepthLimitExceeded { max: ctx.max_depth });
    }
    ctx.tick_step()?;

    match expr {
        PalExpr::Number(n) => check_finite(*n),
        PalExpr::Bool(b) => Ok(EvalValue::Bool(*b)),
        PalExpr::String(s) => Ok(EvalValue::Str(s.clone())),
        PalExpr::Keyword(k) => Ok(EvalValue::Str(format!(":{k}"))),
        PalExpr::Symbol(sym) => match sym.as_str() {
            "pi" => Ok(EvalValue::Num(PI)),
            "tau" => Ok(EvalValue::Num(TAU)),
            "time" => Ok(EvalValue::Num(ctx.time_sec)),
            "bars" => Ok(EvalValue::Num(ctx.bars)),
            "tempo" => Ok(EvalValue::Num(ctx.tempo_bpm)),
            "dt" => Ok(EvalValue::Num(ctx.dt_sec)),
            _ => {
                if let Some(val) = ctx.vars.get(sym) {
                    Ok(val.clone())
                } else {
                    Err(EvalError::UnknownSymbol(sym.clone()))
                }
            }
        },
        PalExpr::List(items) => {
            if items.is_empty() {
                return Ok(EvalValue::List(Vec::new()));
            }
            let PalExpr::Symbol(op) = &items[0] else {
                return Err(EvalError::InvalidForm(
                    "List head must be an operation symbol.".into(),
                ));
            };
            let rest = &items[1..];
            match op.as_str() {
                "let" => eval_let(rest, ctx, depth + 1),
                "if" => eval_if(rest, ctx, depth + 1),
                "and" => {
                    for arg in rest {
                        if !eval_value(arg, ctx, depth + 1)?.as_bool() {
                            return Ok(EvalValue::Bool(false));
                        }
                    }
                    Ok(EvalValue::Bool(true))
                }
                "or" => {
                    for arg in rest {
                        if eval_value(arg, ctx, depth + 1)?.as_bool() {
                            return Ok(EvalValue::Bool(true));
                        }
                    }
                    Ok(EvalValue::Bool(false))
                }
                "not" => {
                    if rest.len() != 1 {
                        return Err(EvalError::ArityError("not expects 1 argument.".into()));
                    }
                    Ok(EvalValue::Bool(
                        !eval_value(&rest[0], ctx, depth + 1)?.as_bool(),
                    ))
                }
                // Scape parameter helpers: `(bars 4)` -> 4.0, `(range min max default step)` -> default
                "bars" => {
                    if rest.len() != 1 {
                        return Err(EvalError::ArityError("bars expects 1 argument.".into()));
                    }
                    eval_value(&rest[0], ctx, depth + 1)
                }
                "range" => {
                    if rest.len() < 3 || rest.len() > 4 {
                        return Err(EvalError::ArityError(
                            "range expects (range min max default [step]).".into(),
                        ));
                    }
                    let lo = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    let hi = eval_value(&rest[1], ctx, depth + 1)?.as_num()?;
                    let def = eval_value(&rest[2], ctx, depth + 1)?.as_num()?;
                    check_finite(def.clamp(lo.min(hi), lo.max(hi)))
                }
                "+" => {
                    let mut sum = 0.0;
                    for a in rest {
                        sum += eval_value(a, ctx, depth + 1)?.as_num()?;
                    }
                    check_finite(sum)
                }
                "-" => {
                    if rest.is_empty() {
                        return Err(EvalError::ArityError("- expects at least 1 argument.".into()));
                    }
                    let first = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    if rest.len() == 1 {
                        return check_finite(-first);
                    }
                    let mut acc = first;
                    for a in &rest[1..] {
                        acc -= eval_value(a, ctx, depth + 1)?.as_num()?;
                    }
                    check_finite(acc)
                }
                "*" => {
                    let mut prod = 1.0;
                    for a in rest {
                        prod *= eval_value(a, ctx, depth + 1)?.as_num()?;
                    }
                    check_finite(prod)
                }
                "/" => {
                    if rest.is_empty() {
                        return Err(EvalError::ArityError("/ expects at least 1 argument.".into()));
                    }
                    let first = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    if rest.len() == 1 {
                        if first == 0.0 {
                            return Err(EvalError::DivisionByZero);
                        }
                        return check_finite(1.0 / first);
                    }
                    let mut acc = first;
                    for a in &rest[1..] {
                        let d = eval_value(a, ctx, depth + 1)?.as_num()?;
                        if d == 0.0 {
                            return Err(EvalError::DivisionByZero);
                        }
                        acc /= d;
                    }
                    check_finite(acc)
                }
                "sin" => unary_math("sin", rest, ctx, depth, f64::sin),
                "cos" => unary_math("cos", rest, ctx, depth, f64::cos),
                "abs" => unary_math("abs", rest, ctx, depth, f64::abs),
                "sqrt" => unary_math("sqrt", rest, ctx, depth, f64::sqrt),
                "floor" => unary_math("floor", rest, ctx, depth, f64::floor),
                "ceil" => unary_math("ceil", rest, ctx, depth, f64::ceil),
                "min" => {
                    if rest.is_empty() {
                        return Err(EvalError::ArityError("min expects at least 1 argument.".into()));
                    }
                    let mut m = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    for a in &rest[1..] {
                        m = m.min(eval_value(a, ctx, depth + 1)?.as_num()?);
                    }
                    check_finite(m)
                }
                "max" => {
                    if rest.is_empty() {
                        return Err(EvalError::ArityError("max expects at least 1 argument.".into()));
                    }
                    let mut m = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    for a in &rest[1..] {
                        m = m.max(eval_value(a, ctx, depth + 1)?.as_num()?);
                    }
                    check_finite(m)
                }
                "pow" => {
                    if rest.len() != 2 {
                        return Err(EvalError::ArityError("pow expects 2 arguments.".into()));
                    }
                    let a = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    let b = eval_value(&rest[1], ctx, depth + 1)?.as_num()?;
                    check_finite(a.powf(b))
                }
                "mod" => {
                    if rest.len() != 2 {
                        return Err(EvalError::ArityError("mod expects 2 arguments.".into()));
                    }
                    let a = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    let b = eval_value(&rest[1], ctx, depth + 1)?.as_num()?;
                    if b == 0.0 {
                        return Err(EvalError::DivisionByZero);
                    }
                    check_finite(a.rem_euclid(b))
                }
                "clamp" => {
                    if rest.len() != 3 {
                        return Err(EvalError::ArityError(
                            "clamp expects (clamp x min max).".into(),
                        ));
                    }
                    let x = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    let lo = eval_value(&rest[1], ctx, depth + 1)?.as_num()?;
                    let hi = eval_value(&rest[2], ctx, depth + 1)?.as_num()?;
                    check_finite(x.clamp(lo.min(hi), lo.max(hi)))
                }
                "mix" => {
                    if rest.len() != 3 {
                        return Err(EvalError::ArityError("mix expects (mix a b t).".into()));
                    }
                    let a = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    let b = eval_value(&rest[1], ctx, depth + 1)?.as_num()?;
                    let t = eval_value(&rest[2], ctx, depth + 1)?.as_num()?;
                    check_finite(a + (b - a) * t)
                }
                "smoothstep" => {
                    if rest.len() != 3 {
                        return Err(EvalError::ArityError(
                            "smoothstep expects (smoothstep edge0 edge1 x).".into(),
                        ));
                    }
                    let e0 = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
                    let e1 = eval_value(&rest[1], ctx, depth + 1)?.as_num()?;
                    let x = eval_value(&rest[2], ctx, depth + 1)?.as_num()?;
                    if (e1 - e0).abs() < f64::EPSILON {
                        return check_finite(if x >= e1 { 1.0 } else { 0.0 });
                    }
                    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
                    check_finite(t * t * (3.0 - 2.0 * t))
                }
                "<" | "<=" | ">" | ">=" | "=" => eval_cmp(op, rest, ctx, depth + 1),
                "sig/lfo" => eval_sig_lfo(rest, ctx, depth + 1),
                "sig/smooth" => eval_sig_smooth(rest, ctx, depth + 1),
                "sig/env" => eval_sig_env(rest, ctx, depth + 1),
                other => {
                    if let Some(word) = ctx.words.get(other).cloned() {
                        eval_user_word(&word, rest, ctx, depth + 1)
                    } else {
                        Err(EvalError::UnknownOperation(other.to_owned()))
                    }
                }
            }
        }
    }
}

fn unary_math(
    name: &str,
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
    f: fn(f64) -> f64,
) -> Result<EvalValue, EvalError> {
    if rest.len() != 1 {
        return Err(EvalError::ArityError(format!("{name} expects 1 argument.")));
    }
    let x = eval_value(&rest[0], ctx, depth + 1)?.as_num()?;
    check_finite(f(x))
}

fn eval_cmp(
    op: &str,
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
) -> Result<EvalValue, EvalError> {
    if rest.len() != 2 {
        return Err(EvalError::ArityError(format!("{op} expects 2 arguments.")));
    }
    let a = eval_value(&rest[0], ctx, depth)?.as_num()?;
    let b = eval_value(&rest[1], ctx, depth)?.as_num()?;
    let res = match op {
        "<" => a < b,
        "<=" => a <= b,
        ">" => a > b,
        ">=" => a >= b,
        "=" => (a - b).abs() <= 1e-12,
        _ => unreachable!(),
    };
    Ok(EvalValue::Bool(res))
}

fn eval_if(
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
) -> Result<EvalValue, EvalError> {
    if rest.len() != 3 {
        return Err(EvalError::ArityError(
            "if expects (if cond then else).".into(),
        ));
    }
    if eval_value(&rest[0], ctx, depth)?.as_bool() {
        eval_value(&rest[1], ctx, depth)
    } else {
        eval_value(&rest[2], ctx, depth)
    }
}

fn restore_bindings(ctx: &mut EvalContext, saved: Vec<(String, Option<EvalValue>)>) {
    for (name, prev) in saved.into_iter().rev() {
        if let Some(val) = prev {
            ctx.vars.insert(name, val);
        } else {
            ctx.vars.remove(&name);
        }
    }
}

fn eval_let(
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
) -> Result<EvalValue, EvalError> {
    if rest.len() != 2 {
        return Err(EvalError::ArityError(
            "let expects (let bindings body).".into(),
        ));
    }
    let PalExpr::List(bindings) = &rest[0] else {
        return Err(EvalError::InvalidForm(
            "let bindings must be a list.".into(),
        ));
    };

    let mut saved: Vec<(String, Option<EvalValue>)> = Vec::new();
    let bind_result: Result<(), EvalError> = (|| {
        // Supports both `(let ((x 1) (y 2)) body)` and `(let (x 1 y 2) body)`.
        if bindings.iter().all(|b| matches!(b, PalExpr::List(_))) && !bindings.is_empty() {
            for pair in bindings {
                let PalExpr::List(items) = pair else {
                    unreachable!()
                };
                if items.len() != 2 {
                    return Err(EvalError::InvalidForm(
                        "Each let binding must be (name value).".into(),
                    ));
                }
                let PalExpr::Symbol(name) = &items[0] else {
                    return Err(EvalError::InvalidForm(
                        "let binding name must be a symbol.".into(),
                    ));
                };
                let val = eval_value(&items[1], ctx, depth)?;
                let prev = ctx.vars.insert(name.clone(), val);
                saved.push((name.clone(), prev));
            }
        } else {
            if bindings.len() % 2 != 0 {
                return Err(EvalError::InvalidForm(
                    "Flat let bindings must have an even number of items.".into(),
                ));
            }
            let mut i = 0;
            while i < bindings.len() {
                let PalExpr::Symbol(name) = &bindings[i] else {
                    return Err(EvalError::InvalidForm(
                        "let binding name must be a symbol.".into(),
                    ));
                };
                let val = eval_value(&bindings[i + 1], ctx, depth)?;
                let prev = ctx.vars.insert(name.clone(), val);
                saved.push((name.clone(), prev));
                i += 2;
            }
        }
        Ok(())
    })();

    let result = match bind_result {
        Ok(()) => eval_value(&rest[1], ctx, depth),
        Err(e) => Err(e),
    };
    restore_bindings(ctx, saved);
    result
}

/// `(sig/lfo :rate 0.5 :phase 0 :shape "sine" :min 0 :max 1)` or `(sig/lfo rate)`
fn eval_sig_lfo(
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
) -> Result<EvalValue, EvalError> {
    let args = split_arguments(rest).map_err(|e| EvalError::InvalidForm(e.message))?;
    let rate = if let Some(r) = args.named.get("rate") {
        eval_value(r, ctx, depth)?.as_num()?
    } else if let Some(r) = args.plain.first() {
        eval_value(r, ctx, depth)?.as_num()?
    } else {
        1.0
    };
    let phase = if let Some(p) = args.named.get("phase") {
        eval_value(p, ctx, depth)?.as_num()?
    } else {
        0.0
    };
    let min_v = if let Some(m) = args.named.get("min") {
        eval_value(m, ctx, depth)?.as_num()?
    } else {
        0.0
    };
    let max_v = if let Some(m) = args.named.get("max") {
        eval_value(m, ctx, depth)?.as_num()?
    } else {
        1.0
    };
    let shape = match args.named.get("shape") {
        Some(PalExpr::Symbol(s)) | Some(PalExpr::String(s)) => s.as_str(),
        _ => "sine",
    };

    let cyc = (ctx.time_sec * rate + phase).rem_euclid(1.0);
    let unit = match shape {
        "triangle" | "tri" => 1.0 - (2.0 * cyc - 1.0).abs(),
        "saw" => cyc,
        "square" => {
            if cyc < 0.5 {
                1.0
            } else {
                0.0
            }
        }
        _ => 0.5 + 0.5 * (TAU * cyc).sin(),
    };
    check_finite(min_v + (max_v - min_v) * unit)
}

/// `(sig/smooth x :alpha 0.15 :id "glow")` or `(sig/smooth x alpha)`
fn eval_sig_smooth(
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
) -> Result<EvalValue, EvalError> {
    let args = split_arguments(rest).map_err(|e| EvalError::InvalidForm(e.message))?;
    if args.plain.is_empty() {
        return Err(EvalError::ArityError(
            "sig/smooth expects an input signal.".into(),
        ));
    }
    let target = eval_value(args.plain[0], ctx, depth)?.as_num()?;
    let alpha = if let Some(a) = args.named.get("alpha") {
        eval_value(a, ctx, depth)?.as_num()?
    } else if let Some(a) = args.plain.get(1) {
        eval_value(a, ctx, depth)?.as_num()?
    } else {
        0.15
    }
    .clamp(0.0, 1.0);

    let key = match args.named.get("id") {
        Some(PalExpr::String(s)) | Some(PalExpr::Symbol(s)) => s.clone(),
        _ => format!("smooth@{depth}"),
    };
    let prev = ctx.smooth_state.get(&key).copied().unwrap_or(target);
    let next = prev + alpha * (target - prev);
    let out = check_finite(next)?;
    ctx.smooth_state.insert(key, next);
    Ok(out)
}

/// `(sig/env :attack 0.05 :decay 0.2 :sustain 0.5 :release 0.4 :gate 1 :t 0.1)`
fn eval_sig_env(
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
) -> Result<EvalValue, EvalError> {
    let args = split_arguments(rest).map_err(|e| EvalError::InvalidForm(e.message))?;
    let mut num_arg = |key: &str, default: f64| -> Result<f64, EvalError> {
        if let Some(expr) = args.named.get(key) {
            eval_value(expr, ctx, depth)?.as_num()
        } else {
            Ok(default)
        }
    };
    let attack = num_arg("attack", 0.02)?.max(1e-6);
    let decay = num_arg("decay", 0.15)?.max(1e-6);
    let sustain = num_arg("sustain", 0.5)?.clamp(0.0, 1.0);
    let release = num_arg("release", 0.3)?.max(1e-6);
    let gate = num_arg("gate", 1.0)?;
    let t = if let Some(expr) = args.named.get("t") {
        eval_value(expr, ctx, depth)?.as_num()?
    } else if let Some(expr) = args.plain.first() {
        eval_value(expr, ctx, depth)?.as_num()?
    } else {
        ctx.time_sec
    };

    let val = if t <= 0.0 {
        0.0
    } else if gate > 0.0 {
        if t < attack {
            t / attack
        } else if t < attack + decay {
            let u = (t - attack) / decay;
            1.0 + (sustain - 1.0) * u
        } else {
            sustain
        }
    } else {
        let u = (t / release).clamp(0.0, 1.0);
        sustain * (1.0 - u)
    };
    check_finite(val.clamp(0.0, 1.0))
}

fn eval_user_word(
    word: &UserWord,
    rest: &[PalExpr],
    ctx: &mut EvalContext,
    depth: usize,
) -> Result<EvalValue, EvalError> {
    let args = split_arguments(rest).map_err(|e| EvalError::InvalidForm(e.message))?;
    let mut saved: Vec<(String, Option<EvalValue>)> = Vec::new();
    let bind_result: Result<(), EvalError> = (|| {
        for (param, default_expr) in &word.defaults {
            let expr = args.named.get(param).copied().unwrap_or(default_expr);
            let val = eval_value(expr, ctx, depth)?;
            let prev = ctx.vars.insert(param.clone(), val);
            saved.push((param.clone(), prev));
        }
        Ok(())
    })();
    let result = match bind_result {
        Ok(()) => eval_value(&word.body, ctx, depth),
        Err(e) => Err(e),
    };
    restore_bindings(ctx, saved);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pal::parse_pal;

    #[test]
    fn evaluates_math_curves_let_if_and_signals() {
        let mut ctx = EvalContext::new(96.0);
        ctx.set_time(0.25, 1.0 / 60.0);

        let e1 = parse_pal("(let ((a 0.25) (b 0.75)) (mix a b (smoothstep 0 1 0.5)))").unwrap();
        let v1 = eval_pal(&e1, &mut ctx).unwrap();
        assert!((v1 - 0.5).abs() < 1e-9);

        let e2 = parse_pal("(if (> 3 2) (clamp (+ 0.8 0.5) 0 1) 0)").unwrap();
        assert!((eval_pal(&e2, &mut ctx).unwrap() - 1.0).abs() < 1e-9);

        let lfo = parse_pal("(sig/lfo :rate 1.0 :min 0 :max 1)").unwrap();
        let lv = eval_pal(&lfo, &mut ctx).unwrap();
        assert!((lv - 1.0).abs() < 1e-9); // sin(2*pi*0.25) = 1 -> 0.5 + 0.5*1 = 1.0

        let sm = parse_pal("(sig/smooth 1.0 :alpha 0.5 :id \"test\")").unwrap();
        assert!((eval_pal(&sm, &mut ctx).unwrap() - 1.0).abs() < 1e-9);
        let sm0 = parse_pal("(sig/smooth 0.0 :alpha 0.5 :id \"test\")").unwrap();
        assert!((eval_pal(&sm0, &mut ctx).unwrap() - 0.5).abs() < 1e-9);

        let env = parse_pal("(sig/env :attack 0.5 :decay 0.2 :sustain 0.4 :t 0.25)").unwrap();
        assert!((eval_pal(&env, &mut ctx).unwrap() - 0.5).abs() < 1e-9);
    }

    #[test]
    fn evaluates_first_light_swell_word() {
        let swell_src = "(define swell :length (bars 4) :depth (range 0 0.5 0.35 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))";
        let word = parse_define_word(&parse_pal(swell_src).unwrap()).unwrap();
        let mut ctx = EvalContext::new(96.0);
        ctx.register_word(word);
        // At bars = 0: 0.5 - 0.35 * cos(0) = 0.15
        ctx.set_time(0.0, 1.0 / 60.0);
        let call = parse_pal("(swell)").unwrap();
        assert!((eval_pal(&call, &mut ctx).unwrap() - 0.15).abs() < 1e-9);
        // At bars = 2 (half of 4 bars): 0.5 - 0.35 * cos(pi) = 0.85
        ctx.bars = 2.0;
        assert!((eval_pal(&call, &mut ctx).unwrap() - 0.85).abs() < 1e-9);
    }

    #[test]
    fn fail_closed_on_recursive_dos() {
        let loop_src = "(define bomb (bomb))";
        let word = parse_define_word(&parse_pal(loop_src).unwrap()).unwrap();
        let mut ctx = EvalContext::new(120.0);
        ctx.register_word(word);
        let err = eval_pal(&parse_pal("(bomb)").unwrap(), &mut ctx).unwrap_err();
        assert!(matches!(err, EvalError::DepthLimitExceeded { .. }));
    }
}
