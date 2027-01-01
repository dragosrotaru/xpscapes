# XP Scapes — Unified Desktop App (`@xpscapes/desktop`)

One local-first desktop app for anyone creating, collecting, or hosting Scapes. It composes the real workspace pillars in a single loopback daemon (`http://127.0.0.1:4195`):

1. **Explore** — Browse Curated Venues and public Scapes from the active network target (Official Ulysses & Odysseus nodes, your Built-in Local Node, or a custom `xpscapes-node@1` origin).
2. **Studio** — Open and switch local Scape folders (defaulting to `examples/first-light` when present), connect to a running Studio dev server (`127.0.0.1:5175`), launch generic display outputs, or preview verified `.scape` archives inside the app.
3. **Vault** — Direct embedded `@xpscapes/vault` mounted in-process at `/vault-api/*` for identity, keys, private and shared `.scape` encryption, people, inbox, and local backups.
4. **Local Node & Engine** — One-click embedded `@xpscapes/node` (`127.0.0.1:4192` by default) with live repo/venue/ciphertext counters, active network target selector, and a real TypeScript vs Rust benchmark runner.

## Quick start

```bash
pnpm --dir apps/desktop start
```

## Environment variables

- `XPS_DESKTOP_PORT` — Loopback port for the unified app (default `4195`).
- `XPS_DESKTOP_LOCAL_NODE_PORT` — Default loopback port for the built-in Local Node (default `4192`).
- `XPS_STUDIO_URL` — Running Studio dev server address (default `http://127.0.0.1:5175`).
- `XPSCAPES_HOME` — Local data root (default `~/.xpscapes`; desktop settings are stored at `$XPSCAPES_HOME/desktop/config.json` with `0600` permissions).

## Verification

```bash
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
```
