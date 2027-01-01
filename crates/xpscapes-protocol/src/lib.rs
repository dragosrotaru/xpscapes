//! Pillar 1 — Offline cryptographic verification & protocol core for XP Scapes.
//!
//! 100% pure Rust `std` with zero external dependencies, matching `@xpscapes/protocol` bit-for-bit:
//! - Cryptographic primitives: SHA-256/384/512, SHAKE, Ed25519, NIST P-256/P-384, RSA, ML-DSA, SLH-DSA
//! - Layer 0 `csexp1` typed canonical S-expression codec & strict RFC 8259 JSON / RFC 4648 Base64
//! - OpenSSH `SSHSIG` & WebAuthn verifier, FIDO2 attestation verifier
//! - KeyLog v2 (`keylog1:`), ownership policies (`policy1:`), releases (`stmt1:`), rotations, scopes, `tree1:`, `closure2:`
//! - Curated Venues (`xpscapes-venue@1`, `venue1:`) with strict verify-before-parse enforcement
//! - Hybrid Post-Quantum Vault Envelopes (`vault-envelope@1`, `XPV1`, `cipher1:`, `env1:`)

pub mod attestation;
pub mod closure2;
pub mod codec;
pub mod csexp1;
pub mod devices;
pub mod ed25519;
pub mod keylog;
pub mod keylog_form;
pub mod lock;
pub mod mldsa;
#[cfg(test)]
mod nist_vectors;
pub mod p256;
pub mod p384;
pub mod pal;
pub mod pkg;
pub mod prompt;
pub mod release_policy;
pub mod rotation;
pub mod rsa;
pub mod scope;
pub mod sha256;
pub mod sha512;
pub mod shake;
pub mod slhdsa;
pub mod sshsig;
pub mod suites;
pub mod tree;
pub mod vault_envelope;
pub mod venue;
