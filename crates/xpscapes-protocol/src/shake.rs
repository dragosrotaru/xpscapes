//! FIPS 202 SHAKE, for the offline signature reader only.
//! Lane x + 5*y holds little-endian bytes. The state is 1600 bits.

pub(crate) fn shake128(input: &[u8], bytes: usize) -> Vec<u8> {
    shake::<168>(input, bytes)
}

pub(crate) fn shake256(input: &[u8], bytes: usize) -> Vec<u8> {
    shake::<136>(input, bytes)
}

fn shake<const RATE: usize>(input: &[u8], bytes: usize) -> Vec<u8> {
    let mut state = [0u64; 25];
    let mut blocks = input.chunks_exact(RATE);
    let mut absorb = |block: &[u8]| {
        for (lane, chunk) in state.iter_mut().zip(block.as_chunks::<8>().0) {
            *lane ^= u64::from_le_bytes(*chunk);
        }
        permute(&mut state);
    };
    for block in &mut blocks {
        absorb(block);
    }
    let tail = blocks.remainder();
    let mut last = [0; RATE];
    last[..tail.len()].copy_from_slice(tail);
    last[tail.len()] = 0x1f; // SHAKE domain suffix and first padding bit
    last[RATE - 1] |= 0x80;
    absorb(&last);

    let mut out = Vec::with_capacity(bytes);
    while out.len() < bytes {
        for word in &state[..RATE / 8] {
            let n = 8.min(bytes - out.len());
            out.extend_from_slice(&word.to_le_bytes()[..n]);
            if out.len() == bytes {
                return out;
            }
        }
        permute(&mut state);
    }
    out
}

fn permute(a: &mut [u64; 25]) {
    const ROT: [u32; 25] = [
        0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56,
        14,
    ];
    const RC: [u64; 24] = [
        0x0000000000000001,
        0x0000000000008082,
        0x800000000000808a,
        0x8000000080008000,
        0x000000000000808b,
        0x0000000080000001,
        0x8000000080008081,
        0x8000000000008009,
        0x000000000000008a,
        0x0000000000000088,
        0x0000000080008009,
        0x000000008000000a,
        0x000000008000808b,
        0x800000000000008b,
        0x8000000000008089,
        0x8000000000008003,
        0x8000000000008002,
        0x8000000000000080,
        0x000000000000800a,
        0x800000008000000a,
        0x8000000080008081,
        0x8000000000008080,
        0x0000000080000001,
        0x8000000080008008,
    ];
    for rc in RC {
        let c: [u64; 5] =
            std::array::from_fn(|x| a[x] ^ a[x + 5] ^ a[x + 10] ^ a[x + 15] ^ a[x + 20]);
        let mut b = [0u64; 25];
        for x in 0..5 {
            let delta = c[(x + 4) % 5] ^ c[(x + 1) % 5].rotate_left(1);
            for y in 0..5 {
                let i = x + 5 * y;
                b[y + 5 * ((2 * x + 3 * y) % 5)] = (a[i] ^ delta).rotate_left(ROT[i]);
            }
        }
        for (dst, row) in a.chunks_exact_mut(5).zip(b.chunks_exact(5)) {
            for x in 0..5 {
                dst[x] = row[x] ^ (!row[(x + 1) % 5] & row[(x + 2) % 5]);
            }
        }
        a[0] ^= rc;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sha256::{sha256, to_hex};

    #[test]
    fn multiple_blocks_and_padding_boundaries() {
        // Cross-checked with Python hashlib. Each result covers a partial
        // final lane, two full output blocks, and both forms of padding.
        let outputs: Vec<_> = [0, 167, 168, 169, 335, 336, 337]
            .into_iter()
            .flat_map(|len| shake128(&vec![0xa3; len], 341))
            .collect();
        assert_eq!(
            to_hex(&sha256(&outputs)),
            "f3f1e694dd6cd69dedc03f0e01ec98a62472681a17fee9d588610575cbc59061"
        );
        let outputs: Vec<_> = [0, 135, 136, 137, 271, 272, 273]
            .into_iter()
            .flat_map(|len| shake256(&vec![0xa3; len], 277))
            .collect();
        assert_eq!(
            to_hex(&sha256(&outputs)),
            "6f8f86d91e23f6488194c3081fb74abba4ee6793b55d5a0dc7bfc6d8901e7348"
        );
    }
}
