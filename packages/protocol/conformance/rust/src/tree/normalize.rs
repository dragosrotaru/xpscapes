//! Canonical normalization for the optional Rust reader. Use the checked-in
//! Unicode 16 data so the reader does not depend on host Unicode libraries.
use std::collections::BTreeMap;
use std::sync::LazyLock;

#[derive(Default)]
struct Data {
    class: BTreeMap<char, u8>,
    decomposition: BTreeMap<char, Vec<char>>,
    composition: BTreeMap<(char, char), char>,
}

static DATA: LazyLock<Data> = LazyLock::new(|| {
    let mut data = Data::default();
    let scalar = |s: &str| char::from_u32(u32::from_str_radix(s, 16).unwrap()).unwrap();
    for line in include_str!("../../data/normalization-16.txt")
        .lines()
        .filter(|s| !s.starts_with('#'))
    {
        let mut fields = line.trim_end_matches(" +").split_ascii_whitespace();
        let c = scalar(fields.next().unwrap());
        let class = fields.next().unwrap().parse().unwrap();
        if class != 0 {
            data.class.insert(c, class);
        }
        let parts: Vec<_> = fields.map(scalar).collect();
        if line.ends_with(" +") {
            data.composition.insert((parts[0], parts[1]), c);
        }
        if !parts.is_empty() {
            data.decomposition.insert(c, parts);
        }
    }
    data
});

// Unicode Hangul syllables are indexed by leading consonant, vowel and
// trailing consonant. Index zero for the trailing consonant means none.
const S: u32 = 0xac00;
const L: u32 = 0x1100;
const V: u32 = 0x1161;
const T: u32 = 0x11a7;
const V_COUNT: u32 = 21;
const T_COUNT: u32 = 28;
const N_COUNT: u32 = V_COUNT * T_COUNT;
const S_COUNT: u32 = 19 * N_COUNT;

fn decompose(c: char, out: &mut Vec<char>) {
    let cp = c as u32;
    if (S..S + S_COUNT).contains(&cp) {
        let offset = cp - S;
        out.push(char::from_u32(L + offset / N_COUNT).unwrap());
        out.push(char::from_u32(V + offset % N_COUNT / T_COUNT).unwrap());
        if !offset.is_multiple_of(T_COUNT) {
            out.push(char::from_u32(T + offset % T_COUNT).unwrap());
        }
    } else if let Some(parts) = DATA.decomposition.get(&c) {
        for &part in parts {
            decompose(part, out);
        }
    } else {
        out.push(c);
    }
}

fn compose(a: char, b: char) -> Option<char> {
    let (x, y) = (a as u32, b as u32);
    if (L..L + 19).contains(&x) && (V..V + V_COUNT).contains(&y) {
        return char::from_u32(S + (x - L) * N_COUNT + (y - V) * T_COUNT);
    }
    if (S..S + S_COUNT).contains(&x)
        && (x - S).is_multiple_of(T_COUNT)
        && (T + 1..T + T_COUNT).contains(&y)
    {
        return char::from_u32(x + y - T);
    }
    DATA.composition.get(&(a, b)).copied()
}

fn class(c: char) -> u8 {
    DATA.class.get(&c).copied().unwrap_or(0)
}

pub(super) fn nfd(text: &str) -> Vec<char> {
    let mut out = Vec::with_capacity(text.len());
    for c in text.chars() {
        decompose(c, &mut out);
    }
    // Stable order inside each run of marks, including any before the first starter.
    for run in out.split_mut(|c| class(*c) == 0) {
        run.sort_by_key(|c| class(*c));
    }
    out
}

pub(super) fn nfc(text: &str) -> String {
    let mut out = Vec::with_capacity(text.len());
    let mut starter: Option<usize> = None;
    let mut last = 0;
    for c in nfd(text) {
        let cc = class(c);
        // A mark that combined is gone. It cannot block the next composition.
        if let Some(i) = starter.filter(|_| last == 0 || last < cc) {
            if let Some(combined) = compose(out[i], c) {
                out[i] = combined;
                continue;
            }
        }
        if cc == 0 {
            starter = Some(out.len());
        }
        out.push(c);
        last = cc;
    }
    out.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frozen_normalization_table() {
        use crate::sha256::{sha256, to_hex};
        let bytes = include_bytes!("../../data/normalization-16.txt");
        assert_eq!(
            to_hex(&sha256(bytes)),
            "bbca19c9dcbecab5db47215657c22b27acdbe324027507910ece380a0bb87497"
        );
        assert_eq!(
            (
                DATA.class.len(),
                DATA.decomposition.len(),
                DATA.composition.len()
            ),
            (934, 2081, 961)
        );
    }

    #[test]
    fn canonical_composition() {
        for (input, expected) in [
            ("A\u{30a}\u{301}", "Ǻ"),
            ("\u{16d67}\u{16d67}", "\u{16d68}"),
            ("\u{1100}\u{1161}\u{11a8}", "각"),
            ("가\u{11a8}", "각"),
            ("\u{0301}\u{0323}", "\u{0323}\u{0301}"),
            ("a\u{0305}\u{0301}", "a\u{0305}\u{0301}"),
            ("\u{0958}", "\u{0915}\u{093c}"),
            ("ﬀ①ⅢＡ", "ﬀ①ⅢＡ"),
        ] {
            assert_eq!(nfc(input), expected);
            assert_eq!(nfd(input), nfd(expected));
        }
        assert_eq!(nfd("Ǻ"), ['A', '\u{030a}', '\u{0301}']);
        assert_eq!(nfd("각"), ['\u{1100}', '\u{1161}', '\u{11a8}']);
    }
}
