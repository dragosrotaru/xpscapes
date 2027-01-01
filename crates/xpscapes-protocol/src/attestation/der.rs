//! Read bounded DER trees without accepting BER lengths, trailing bytes, or
//! noncanonical primitive values. Keep original bytes for signature checks.

use super::{ensure, Check};

pub(super) struct Node<'a> {
    pub tag: u8,
    pub raw: &'a [u8],
    pub body: &'a [u8],
    children: Vec<Self>,
}

impl<'a> Node<'a> {
    pub fn value(&self, tag: u8) -> Check<&'a [u8]> {
        ensure(self.tag == tag, "Unexpected DER tag.")?;
        Ok(self.body)
    }

    pub fn fields(&self, tag: u8) -> Check<&[Self]> {
        self.value(tag)?;
        Ok(&self.children)
    }

    pub fn sequence<const N: usize>(&self) -> Check<&[Self; N]> {
        Ok(self
            .fields(0x30)?
            .try_into()
            .map_err(|_| "Wrong DER sequence size.")?)
    }

    pub fn single(&self, tag: u8) -> Check<&Self> {
        let [only] = self.fields(tag)? else {
            return Err("Expected one explicit DER field.".into());
        };
        Ok(only)
    }

    pub fn bits(&self) -> Check<&'a [u8]> {
        match self.value(3)? {
            [0, bytes @ ..] if !bytes.is_empty() => Ok(bytes),
            _ => Err("Expected a byte-aligned nonempty BIT STRING.".into()),
        }
    }

    pub fn magnitude(&self) -> Check<&'a [u8]> {
        let body = self.value(2)?;
        ensure(body[0] < 0x80, "Negative DER integer.")?;
        Ok(body.strip_prefix(&[0]).unwrap_or(body))
    }

    pub fn number(&self) -> Check<u64> {
        let bytes = self.magnitude()?;
        ensure(bytes.len() <= 7, "Oversized DER integer.")?;
        let n = bytes.iter().fold(0u64, |n, &b| n << 8 | u64::from(b));
        ensure(n < 1 << 53, "DER integer exceeds the exact integer range.")?;
        Ok(n)
    }
}

pub(super) fn parse(input: &[u8]) -> Check<Node<'_>> {
    let (elem, rest) = read(input, 1)?;
    ensure(rest.is_empty(), "Trailing DER data.")?;
    Ok(elem)
}

fn read(input: &[u8], depth: u8) -> Check<(Node<'_>, &[u8])> {
    ensure(depth <= 12, "Too much DER nesting.")?;
    let &[tag, lead, ..] = input else {
        return Err("Truncated DER header.".into());
    };
    let mut rest = &input[2..];
    let low = tag & 31;
    let constructed = tag & 32 != 0;
    ensure(low != 31, "High DER tag numbers are unsupported.")?;
    if tag & 0xc0 == 0 {
        let allowed = if constructed {
            matches!(low, 8 | 11 | 16 | 17)
        } else {
            !matches!(low, 0 | 16 | 17)
        };
        ensure(allowed, "Invalid universal DER tag.")?;
    }

    let size = if lead < 128 {
        usize::from(lead)
    } else {
        let count = usize::from(lead & 127);
        ensure(
            (1..=4).contains(&count) && count <= rest.len(),
            "Invalid DER length.",
        )?;
        let (bytes, tail) = rest.split_at(count);
        rest = tail;
        let n = bytes.iter().fold(0usize, |v, &b| v << 8 | usize::from(b));
        ensure(bytes[0] != 0 && n >= 128, "Noncanonical DER length.")?;
        n
    };

    ensure(rest.len() >= size, "Truncated DER value.")?;
    let (body, tail) = rest.split_at(size);
    let raw = &input[..input.len() - tail.len()];
    let mut children: Vec<Node<'_>> = Vec::new();
    if constructed {
        let mut unread = body;
        while !unread.is_empty() {
            let (child, rest) = read(unread, depth + 1)?;
            if tag == 0x31 {
                ensure(
                    children.last().is_none_or(|prev| prev.raw <= child.raw),
                    "Unsorted DER SET.",
                )?;
            }
            children.push(child);
            unread = rest;
        }
    } else {
        validate_primitive(tag, body)?;
    }
    Ok((
        Node {
            tag,
            raw,
            body,
            children,
        },
        tail,
    ))
}

pub(super) fn bit_string(body: &[u8]) -> Check<()> {
    let Some((&unused, bits)) = body.split_first() else {
        return Err("Empty DER BIT STRING.".into());
    };
    ensure(
        unused < 8 && (unused == 0 || bits.last().is_some_and(|b| b & ((1 << unused) - 1) == 0)),
        "Invalid DER BIT STRING padding.",
    )
}

fn valid_oid(body: &[u8]) -> bool {
    let mut size = 0;
    for &b in body {
        if (size == 0 && b == 0x80) || size >= 16 {
            return false;
        }
        size = if b < 128 { 0 } else { size + 1 };
    }
    !body.is_empty() && size == 0
}

fn validate_primitive(tag: u8, body: &[u8]) -> Check<()> {
    let valid = match tag {
        1 => matches!(body, [0] | [0xff]),
        2 => !matches!(body, [] | [0, 0..=127, ..] | [0xff, 128..=255, ..]),
        3 => return bit_string(body),
        5 => body.is_empty(),
        6 => valid_oid(body),
        12 => std::str::from_utf8(body).is_ok(),
        18 => body.iter().all(|b| b.is_ascii_digit() || *b == b' '),
        19 => body
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b" '()+,-./:=?".contains(b)),
        22 => body.is_ascii(),
        28 => body.len().is_multiple_of(4),
        30 => body.len().is_multiple_of(2),
        _ => true,
    };
    ensure(valid, "Invalid primitive DER value.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_der_tree() {
        for malformed in [
            &[2, 0][..],
            &[2, 2, 0, 1],
            &[2, 2, 255, 254],
            &[3, 2, 1, 1],
            &[6, 1, 128],
            &[0x31, 6, 2, 1, 2, 2, 1, 1],
            &[0x30, 0x80, 0, 0],
            &[4, 0x81, 1, 1],
            &[4, 0x84, 255, 255, 255, 255],
            &[5, 0, 5, 0],
        ] {
            assert!(parse(malformed).is_err());
        }
        let mut data = vec![5, 0];
        for _ in 1..12 {
            data = [vec![0x30, data.len() as u8], data].concat();
        }
        assert!(parse(&data).is_ok());
        data = [vec![0x30, data.len() as u8], data].concat();
        assert!(parse(&data).is_err());
    }
}
