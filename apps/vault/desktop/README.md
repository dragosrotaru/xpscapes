# XP SCAPES Desktop Shell (Tauri v2 · Rust)

A lightweight native desktop wrapper around the local XP SCAPES companion daemon (`apps/vault`).

- Uses the OS WebView (WKWebView on macOS, WebView2 on Windows, WebKitGTK on Linux) instead of bundling Chromium (~8 MB binary vs ~180 MB Electron).
- Spawns the local companion daemon on `127.0.0.1:4190`, waits for `/api/health`, opens the strict-CSP companion UI, and terminates the child daemon cleanly when you quit the window.
- Never stores private SSH keys or PINs; hardware touch + PIN stays on your YubiKey / FIDO2 authenticator.

## Prerequisites

- Rust toolchain (`rustc >= 1.80`, `cargo`)
- Tauri CLI (`cargo install tauri-cli --version "^2"`)
- Node 24+ on `PATH`

## Run in development

```bash
cd apps/vault/desktop/src-tauri
cargo run
```

## Build a native bundle

```bash
cd apps/vault/desktop
cargo tauri build
```
