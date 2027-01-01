# `xpscapes-vault` (Pillar 4 — Local-First Identity, Contacts, Venues & Encrypted Index)

Zero-dependency pure-Rust local-first Vault storage matching the Contract 1 `~/.xpscapes` layout:
- Reads and cryptographically verifies `identity/config.json` and `identity/keylog.json` using `xpscapes-protocol::keylog::verify_log` (fail-closed on tampered keylogs, zero secret leakage).
- Manages contacts, curated venue subscriptions, and private/shared/public `.scape` ciphertext index records.
- Enforces path-traversal protection (`safe_vault_join`) and atomic persistence with `0700` directories and `0600` files on Unix.
