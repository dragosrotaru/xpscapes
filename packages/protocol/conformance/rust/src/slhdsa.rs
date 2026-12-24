//! Pure SLH-DSA-SHAKE-192s signature verification for the offline reader.
//! See [NIST FIPS 205](https://doi.org/10.6028/NIST.FIPS.205), Table 2 and §11.1.

use crate::shake::shake256;

const N: usize = 24;
const LAYERS: usize = 7;
const XMSS_HEIGHT: usize = 9;
const FORS_HEIGHT: usize = 14;
const FORS_TREES: usize = 17;
const WOTS_LEN: usize = 2 * N + 3;
const FORS_NODES: usize = FORS_TREES * (1 + FORS_HEIGHT);
const XMSS_NODES: usize = WOTS_LEN + XMSS_HEIGHT;
const SIGNATURE_BYTES: usize = N * (1 + FORS_NODES + LAYERS * XMSS_NODES);

const TREE_BITS: usize = (LAYERS - 1) * XMSS_HEIGHT;
const LEAF_MASK: u32 = (1 << XMSS_HEIGHT) - 1;
const FORS_BYTES: usize = (FORS_TREES * FORS_HEIGHT).div_ceil(8);
const TREE_BYTES: usize = TREE_BITS.div_ceil(8);
const DIGEST_BYTES: usize = FORS_BYTES + TREE_BYTES + XMSS_HEIGHT.div_ceil(8);

type Node = [u8; N];

/// FIPS 205, Algorithm 24. Even an empty context requires the two prefix bytes.
pub fn verify(public: &[u8], signature: &[u8], message: &[u8], context: &[u8]) -> bool {
    let Ok(length) = u8::try_from(context.len()) else {
        return false;
    };
    if public.len() != 2 * N || signature.len() != SIGNATURE_BYTES {
        return false;
    }
    let formatted = [&[0, length][..], context, message].concat();
    verify_internal(public, signature, &formatted)
}

/// Algorithm 20. The NIST internal examples supply the complete message directly.
pub(crate) fn verify_internal(public: &[u8], signature: &[u8], message: &[u8]) -> bool {
    if public.len() != 2 * N || signature.len() != SIGNATURE_BYTES {
        return false;
    }
    let (seed, expected) = public.split_at(N);
    let (randomizer, body) = signature.split_at(N);
    let (nodes, _) = body.as_chunks::<N>();
    let (fors, hypertree) = nodes.split_at(FORS_NODES);

    // H_msg packs three fields separately. FORS takes the first 238 bits,
    // while the tree and leaf take the low 54 and 9 bits of their fields.
    let digest = shake256(&[randomizer, public, message].concat(), DIGEST_BYTES);
    let (md, indices) = digest.split_at(FORS_BYTES);
    let (tree, leaf) = indices.split_at(TREE_BYTES);
    let mut address = Address {
        seed,
        layer: 0,
        tree: integer(tree) & ((1 << TREE_BITS) - 1),
        leaf: integer(leaf) as u32 & LEAF_MASK,
    };
    let mut root = address.fors_root(md, fors);

    // Algorithm 13. Each layer authenticates the root from the layer below.
    for (layer, xmss) in hypertree.chunks_exact(XMSS_NODES).enumerate() {
        address.layer = layer as u32;
        let (wots, path) = xmss.split_at(WOTS_LEN);
        let leaf = address.wots_leaf(&root, wots);
        root = address.follow_path(TREE, address.leaf, leaf, path);
        address.leaf = address.tree as u32 & LEAF_MASK;
        address.tree >>= XMSS_HEIGHT;
    }
    root.as_slice() == expected
}

fn integer(bytes: &[u8]) -> u64 {
    bytes
        .iter()
        .fold(0, |acc, &byte| (acc << 8) | u64::from(byte))
}

// Algorithm 4. Read one base-2^width digit, most significant bit first.
fn digit(bytes: &[u8], index: usize, width: usize) -> u32 {
    let start = index * width;
    let mut value = 0;
    for bit in start..start + width {
        value = (value << 1) | u32::from((bytes[bit / 8] >> (7 - bit % 8)) & 1);
    }
    value
}

const WOTS_HASH: u32 = 0;
const WOTS_PK: u32 = 1;
const TREE: u32 = 2;
const FORS_TREE: u32 = 3;
const FORS_ROOTS: u32 = 4;

struct Address<'a> {
    seed: &'a [u8],
    layer: u32,
    tree: u64,
    leaf: u32,
}

impl Address<'_> {
    // F, H and T use the same SHAKE256 construction. Build all eight address
    // words on each call so no fields carry over when the type changes.
    fn hash(&self, kind: u32, first: u32, second: u32, data: &[u8]) -> Node {
        let address = [
            self.layer,
            0, // The high word of the 96-bit tree address is always zero here.
            (self.tree >> 32) as u32,
            self.tree as u32,
            kind,
            if kind == TREE { 0 } else { self.leaf },
            first,
            second,
        ]
        .map(u32::to_be_bytes);
        let input = [self.seed, address.as_flattened(), data].concat();
        let mut result = [0; N];
        result.copy_from_slice(&shake256(&input, N));
        result
    }

    // Algorithms 11 and 17 use the same sibling order and parent numbering.
    fn follow_path(&self, kind: u32, mut index: u32, mut node: Node, path: &[Node]) -> Node {
        for (level, &sibling) in path.iter().enumerate() {
            let children = if index & 1 == 0 {
                [node, sibling]
            } else {
                [sibling, node]
            };
            index >>= 1;
            node = self.hash(kind, level as u32 + 1, index, children.as_flattened());
        }
        node
    }

    // Algorithm 17 numbers leaves continuously across all 17 FORS trees.
    fn fors_root(&self, md: &[u8], signature: &[Node]) -> Node {
        let mut roots = [[0; N]; FORS_TREES];
        for (i, tree) in signature.chunks_exact(FORS_HEIGHT + 1).enumerate() {
            let index = ((i as u32) << FORS_HEIGHT) | digit(md, i, FORS_HEIGHT);
            let leaf = self.hash(FORS_TREE, 0, index, &tree[0]);
            roots[i] = self.follow_path(FORS_TREE, index, leaf, &tree[1..]);
        }
        self.hash(FORS_ROOTS, 0, 0, roots.as_flattened())
    }

    // Algorithm 8. The 48 message digits and three checksum digits each
    // determine how far along a base-16 WOTS+ chain the signature starts.
    fn wots_leaf(&self, message: &Node, signature: &[Node]) -> Node {
        let mut starts = [0; WOTS_LEN];
        let mut checksum = 0;
        for (i, start) in starts[..2 * N].iter_mut().enumerate() {
            *start = digit(message, i, 4);
            checksum += 15 - *start;
        }
        starts[2 * N..].copy_from_slice(&[checksum >> 8, (checksum >> 4) & 15, checksum & 15]);

        let mut ends = [[0; N]; WOTS_LEN];
        for (i, &start) in starts.iter().enumerate() {
            let mut node = signature[i];
            for step in start..15 {
                node = self.hash(WOTS_HASH, i as u32, step, &node);
            }
            ends[i] = node;
        }
        self.hash(WOTS_PK, 0, 0, ends.as_flattened())
    }
}
