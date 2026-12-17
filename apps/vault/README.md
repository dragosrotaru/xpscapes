# XP SCAPES Local Companion & Vault (`@xpscapes/vault`)

Your Bitwarden-style local-first companion app for self-sovereign identity, verified contacts, friend-of-friend discovery, local telemetry-free inbox, Scape checkpoints, and hybrid post-quantum private storage.

## Run locally

```bash
pnpm vault
```

Open `http://127.0.0.1:4190` (or `http://127.0.0.1:4190/#identity`).

## Capabilities

- **Contract 1 Shared Identity (`$XPSCAPES_HOME/identity/{config.json,keylog.json}`)**: shares the exact identity config, key log, `contacts/<hex>.json` (`log` + `keylog`), and `releases/<project>/<branch>/checkpoint.json` store with `tooling/cli` (`xpscapes`).
- **Hardware-Signed Identity & PQ Vault Cards (`POST /api/identity/card/sign`, `POST /api/contacts/import-card`)**: binds your ML-KEM-1024 + X25519 vault public key (`vaultkey1:`) to your hardware identity with a signed `xpscapes-vault-key@1` record, defeating MITM key substitution and requiring explicit `confirmKeyChange` before replacing a contact's pinned encryption key.
- **Verified Contacts, Withdrawal & 2-Hop Discovery (`POST /api/contacts/refresh-node`, `POST /api/contacts/met`, `POST /api/contacts/withdraw`, `POST /api/contacts/discovery/preview`)**: private by default; previews exact second-hop reachability before you touch your hardware key; salted `withdraw` records revoke meetings and tear down 2-hop paths immediately.
- **Local Telemetry-Free Inbox & Pinned Scape Checkpoints (`/api/inbox`, `/api/scapes/verify-remote`, `/api/scapes/export-trust`, `/api/scapes/expressions`)**: ranks updates strictly on your device with local-only mutes, verifies detached proofs + pinned policies, and advances checkpoints monotonically forward only.
- **Hybrid Post-Quantum Private Vault (`/api/vault/seal`, `/api/vault/rewrap`, `/api/vault/open`, `/api/vault/sync-node`)**: seals items locally with ML-KEM-1024 + X25519 + ChaCha20-Poly1305 STREAM, lets you seal or re-wrap envelopes to saved PQ contacts without re-encrypting `cipher1:`, and syncs opaque ciphertext blobs to any `xpscapes-node@1` server under one hardware-signed `xpscapes-vault-put@1` batch record.

## Security model

- Listens on `127.0.0.1:4190` only.
- Emits zero CORS headers and enforces strict `Host`, `Origin`, `Sec-Fetch-Site`, and per-session `X-XP-Token` CSRF checks on every mutating request.
- Stores local state under `$XPSCAPES_HOME` (`~/.xpscapes`) with `0700` directories and `0600` files.
- Never stores private SSH keys, passphrases, or YubiKey PINs.

## Native desktop shell (Tauri v2)

See [desktop/README.md](desktop/README.md) for the lightweight Rust Tauri v2 desktop wrapper that verifies `/api/health`, launches this local companion daemon if needed, renders the strict-CSP UI in a native macOS/Windows/Linux window, and reaps the child daemon cleanly on exit.
