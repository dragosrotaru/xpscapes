# `xpscapes-protocol` (Pillar 1 — Verification & Protocol Core)

Zero-dependency pure-Rust implementation of the XP Scapes cryptographic verification and wire protocol layer, matching `@xpscapes/protocol` bit-for-bit.

## Included Modules

- **Primitives**: FIPS 180-4 `sha256` / `sha512`, FIPS 202 `shake`, RFC 8032 `ed25519`, FIPS 186-4 `p256` / `p384`, `rsa`, FIPS 204 `mldsa`, FIPS 205 `slhdsa`, and `suites`.
- **Canonical Wire Layer**: `csexp1` typed canonical S-expressions (`map@1` and tagged records), `codec` (strict RFC 8259 JSON + RFC 4648 Base64).
- **Signatures & Attestation**: `sshsig` (with WebAuthn RP-ID enforcement), `attestation` (FIDO2 CBOR/DER/X.509).
- **Identities, Releases & Scopes**: `keylog`, `keylog_form`, `release_policy`, `rotation`, `scope`, `tree` (`tree1:`), `closure2` (`closure2:`).
- **Curated Venues (`venue`)**: `xpscapes-venue@1` strict verify-before-parse validation, `venue1:` genesis ID derivation, VEN-5 `maxPerAuthor` (`1..=3`), and VEN-8 `nodekey1:`-only hints.
- **Hybrid PQ Vault Envelopes (`vault_envelope`)**: `vault-envelope@1`, `stanza@1` (`hybrid-mlkem1024-x25519@1`), `XPV1` STREAM ciphertext header inspection (`cipher1:` / `env1:`), and `private-cas-manifest@1`.
