# XP SCAPES Local Companion & Vault (`@xpscapes/vault`)

Your Bitwarden-style local-first companion app for self-sovereign identity, verified contacts, friend-of-friend discovery, local telemetry-free inbox, Scape checkpoints, and hybrid post-quantum private storage.

## Run locally

```bash
pnpm vault
```

Open `http://127.0.0.1:4190` (or `http://127.0.0.1:4190/#identity`).

## Security model

- Listens on `127.0.0.1:4190` only.
- Emits zero CORS headers and enforces strict `Host`, `Origin`, `Sec-Fetch-Site`, and per-session `X-XP-Token` CSRF checks on every mutating request.
- Stores local state under `$XPSCAPES_HOME` (`~/.xpscapes`) with `0700` directories and `0600` files, sharing the exact Contract 1 format with `tooling/cli`.
- Never stores private SSH keys, passphrases, or YubiKey PINs.

## Native desktop shell (Tauri v2)

See [desktop/README.md](desktop/README.md) for the lightweight Rust Tauri v2 desktop wrapper that launches this local companion daemon and renders the UI in a native macOS/Windows/Linux window.
