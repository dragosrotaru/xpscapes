# XP Scapes App (`@xpscapes/desktop`)

One local-first desktop app for anyone creating, collecting, or hosting Scapes. Available in a **TypeScript version** and a **Rust version** runtime, composing the workspace pillars in a single loopback daemon (`http://127.0.0.1:4195`):

1. **Explore** — Human-centered discovery through **Curated Venues** (private by default, shared with people you know, public discovery exclusively through Curated Venues), with an in-app cryptographic verified player, inspector, and local `.scape` file playback.
2. **Studio** — Full embedded live Studio & Rig Patchbay with one-click Start/Stop Studio, Display Output, Phone Remote, local folder switching, and deterministic Pack & Verify.
3. **Vault** — Full embedded `@xpscapes/vault` UI mounted at `/embedded-vault/` for identity, passkeys, hardware security keys, Meet QR, My Scapes (private, shared, and public sealing + one-click decrypt-and-play), Friends, Inbox, and hybrid post-quantum backups.
4. **Docs** — Built-in Manifesto and Guide served directly from `docs/manifesto.md` and `docs/guide/*.md`.
5. **Settings & Node** — One-click built-in Local Node (`127.0.0.1:4192` by default) with TypeScript / Rust engine toggle, active network selector, and a Developer & Advanced drawer for the TypeScript vs Rust benchmark and raw Node Catalog.

## Quick start

```bash
pnpm --dir apps/desktop start
```

## Environment variables

- `XPS_DESKTOP_PORT` — Loopback port for the XP Scapes App (default `4195`).
- `XPS_DESKTOP_LOCAL_NODE_PORT` — Default loopback port for the built-in Local Node (default `4192`).
- `XPS_STUDIO_URL` — Running Studio dev server address (default `http://127.0.0.1:5175`).
- `XPS_DESKTOP_LAUNCH_SECRET` — Optional 64-hex HMAC secret for native shell readiness handshake (`GET /api/desktop/health`).
- `XPSCAPES_HOME` — Local data root (default `~/.xpscapes`; app settings are stored at `$XPSCAPES_HOME/desktop/config.json` with `0600` permissions).

## Verification

```bash
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
```
