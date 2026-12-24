//! Offline XP Scapes conformance tests. See the README for coverage and limits.
//!
//! Implements from scratch using only Rust `std`:
//! - FIPS 180-4 SHA-256, SHA-384, and SHA-512 with domain-separated IDs (`closure2:`, `stmt1:`, `keylog1:`, `form1:`, `policy1:`, `sha256:`, `sha384:`)
//! - RFC 8032 Ed25519 and FIPS 186-4 NIST P-256 ECDSA-SHA256 verification
//! - Layer 0 `csexp1` typed canonical S-expression encoder, decoder, and UTF-8 key-sorted tagged records
//! - Pal Language 2 parser, ECMA-262 canonical printer, and `scape.pal` header validator
//! - `closure2:` record schema verification, canonical byte reconstruction, and strict lowercase package cross-checking
//! - OpenSSH `SSHSIG` parser & cryptographic verifier (`sha512`-only, `ssh:xpscapes` application, UP/UV/counter policy)
//! - Ownership policies (`policy1:`), releases (`stmt1:`), key logs (`keylog1:`), freshness/conflict rules, and kept-chain `chain_after`
//! - Strict RFC 8259 JSON parser and RFC 4648 Base64 codec

pub mod attestation;
pub mod closure2;
pub mod codec;
pub mod csexp1;
mod devices;
pub mod ed25519;
pub mod keylog;
mod keylog_form;
mod mldsa;
#[cfg(test)]
mod nist_vectors;
pub mod p256;
mod p384;
pub mod pal;
pub mod release_policy;
pub mod rotation;
mod rsa;
pub mod scope;
pub mod sha256;
pub mod sha512;
mod shake;
mod slhdsa;
pub mod sshsig;
pub mod suites;
pub mod tree;
