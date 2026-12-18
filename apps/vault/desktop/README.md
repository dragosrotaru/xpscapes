# XP SCAPES Desktop Shell (Tauri v2 · Rust)

A lightweight native desktop wrapper around the local XP SCAPES companion daemon (`apps/vault`).

- Uses the OS WebView (WKWebView on macOS, WebView2 on Windows, WebKitGTK on Linux) instead of bundling Chromium (~8 MB shell + bundled Node 24 sidecar vs ~180 MB Electron).
- Always spawns a private local companion daemon on an OS-assigned ephemeral `127.0.0.1` port (`XPS_VAULT_PORT=0`) with a per-launch 256-bit HMAC proof, verifies `/api/health` against that proof, navigates the strict-CSP (`connect-src 'self'`) webview to that origin, and terminates the child daemon cleanly when you quit the window.
- Never stores private SSH keys or PINs; hardware touch + PIN stays on your YubiKey / FIDO2 authenticator.

## Prerequisites

- Rust toolchain (`rustc >= 1.80`, `cargo`)
- Tauri CLI (`cargo install tauri-cli --version "^2"`)
- Node 24+ (for development and bundling the `xpscapes-node` sidecar)

## Run in development

```bash
cd apps/vault/desktop/src-tauri
cargo run
```

## Build a self-contained native bundle

First bundle the standalone single-file ESM daemon (`resources/vault-daemon.mjs`), UI assets (`resources/ui/`), manifest (`resources/daemon-manifest.json`), and host Node 24 sidecar binary (`binaries/xpscapes-node-<target-triple>`):

```bash
pnpm --dir apps/vault build:daemon
cd apps/vault/desktop
cargo tauri build
```
