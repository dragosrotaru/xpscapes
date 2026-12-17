//! Independent reader for the numeric conformance fixtures. No generated code or crates.
use std::collections::BTreeMap;
use std::io::{self, Read};
use std::iter::Peekable;
use std::str::SplitWhitespace;

enum Form {
    Num(f64),
    Word(String),
    List(Vec<Form>),
}

type Test<T> = Result<T, &'static str>;

fn read(tokens: &mut Peekable<SplitWhitespace>, language: u8, depth: usize) -> Test<Form> {
    if depth > 32 {
        return Err("parse");
    }
    let token = tokens.next().ok_or("parse")?;
    if token == ")" {
        return Err("parse");
    }
    if token == "(" {
        let mut parts = Vec::new();
        while tokens.peek() != Some(&")") {
            parts.push(read(tokens, language, depth + 1)?);
        }
        tokens.next();
        return Ok(Form::List(parts));
    }
    // Rust also accepts leading +, NaN and infinity, which are symbols in Pal.
    if !token.starts_with('+')
        && token.bytes().all(|b| {
            b.is_ascii_digit()
                || matches!(b, b'.' | b'-')
                || (language == 2 && matches!(b, b'e' | b'E' | b'+'))
        })
    {
        if let Ok(x) = token.parse::<f64>() {
            return if x.is_finite() {
                Ok(Form::Num(x))
            } else {
                Err("parse")
            };
        }
    }
    Ok(Form::Word(token.to_owned()))
}

fn parse(text: &str, language: u8) -> Test<Form> {
    let bare = text
        .lines()
        .map(|line| line.split(';').next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n");
    let source = bare.replace('(', " ( ").replace(')', " ) ");
    let mut tokens = source.split_whitespace().peekable();
    let form = read(&mut tokens, language, 0)?;
    if tokens.next().is_some() {
        return Err("parse");
    }
    Ok(form)
}

type Scope<'a> = BTreeMap<&'a str, f64>;

fn value(form: &Form, scope: &Scope) -> Test<f64> {
    let items = match form {
        Form::Num(n) => return Ok(*n),
        Form::Word(s) => return scope.get(s.as_str()).copied().ok_or("value"),
        Form::List(items) => items,
    };
    let [Form::Word(op), args @ ..] = items.as_slice() else {
        return Err("value");
    };
    if args.len() > 99 {
        return Err("value");
    }
    let numbers: Vec<_> = args
        .iter()
        .map(|arg| value(arg, scope))
        .collect::<Test<_>>()?;
    Ok(match (op.as_str(), numbers.as_slice()) {
        ("+", [x, rest @ ..]) => rest.iter().fold(*x, |a, b| a + b),
        ("*", [x, rest @ ..]) => rest.iter().fold(*x, |a, b| a * b),
        ("-", [x]) => -x,
        ("-", [x, rest @ ..]) => rest.iter().fold(*x, |a, b| a - b),
        ("/", [a, b]) => a / b,
        ("mod", [a, b]) => a - b * (a / b).floor(),
        ("floor", [x]) => x.floor(),
        ("sin", [x]) => x.sin(),
        ("cos", [x]) => x.cos(),
        ("=", [a, b]) => {
            if a == b {
                1.0
            } else {
                0.0
            }
        }
        ("<", [a, b]) => {
            if a < b {
                1.0
            } else {
                0.0
            }
        }
        ("if", [condition, a, b]) => {
            if *condition > 0.0 {
                *a
            } else {
                *b
            }
        }
        _ => return Err("value"),
    })
}

// The corpus calls one word without overrides. Bind the defaults from its source.
fn call_default(call: &Form, definition: &Form, scope: &Scope) -> Test<f64> {
    let (Form::List(call), Form::List(def)) = (call, definition) else {
        return Err("value");
    };
    let [Form::Word(op)] = call.as_slice() else {
        return Err("value");
    };
    let [Form::Word(kind), Form::Word(name), inputs @ .., body] = def.as_slice() else {
        return Err("value");
    };
    if kind != "define" || name != op || inputs.len() % 2 != 0 {
        return Err("value");
    }
    let mut local = scope.clone();
    for input in inputs.chunks_exact(2) {
        let [Form::Word(key), Form::List(spec)] = input else {
            return Err("value");
        };
        let fallback = match spec.as_slice() {
            [Form::Word(unit), Form::Num(n)] if unit == "bars" => n,
            [Form::Word(unit), _, _, Form::Num(n), ..] if unit == "range" => n,
            _ => return Err("value"),
        };
        local.insert(key.strip_prefix(':').ok_or("value")?, *fallback);
    }
    value(body, &local)
}

fn fraction(n: u64, d: u64) -> String {
    let (mut a, mut b) = (n, d);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    format!("{}/{}", n / a, d / a)
}

fn run(input: &str, language: u8, bpm: u64) -> Test<()> {
    let forms = input
        .split('\0')
        .map(|s| parse(s, language))
        .collect::<Test<Vec<_>>>()?;
    let (form, deps) = forms.split_first().ok_or("parse")?;
    for step in 0..=if bpm == 0 { 0 } else { 128 } {
        let bars = step as f64 / 16.0;
        let mut scope = Scope::from([
            ("pi", std::f64::consts::PI),
            ("bars", bars),
            ("step", (step % 16) as f64),
            ("partbar", bars),
            ("dream", 1.0),
        ]);
        if let Some((light, rest)) = deps.split_first() {
            let x = match rest {
                [] => value(light, &scope)?,
                [definition] => call_default(light, definition, &scope)?,
                _ => return Err("value"),
            };
            scope.insert("control/light", x);
        }
        let n = value(form, &scope)?;
        if !n.is_finite() {
            return Err("value");
        }
        if bpm == 0 {
            println!("{n}");
        } else {
            println!("{}\t{}\t{n}", fraction(step, 16), fraction(15 * step, bpm));
        }
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let language = args.next().ok_or("language")?.parse()?;
    let bpm = args.next().ok_or("tempo")?.parse()?;
    let mut input = String::new();
    io::stdin().take(8193).read_to_string(&mut input)?;
    if input.len() > 8192 || !matches!(language, 1 | 2) {
        return Err("outside fixture bounds".into());
    }
    if let Err(stage) = run(&input, language, bpm) {
        println!("{stage}");
    }
    Ok(())
}
