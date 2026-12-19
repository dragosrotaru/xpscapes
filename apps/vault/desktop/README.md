# XP SCAPES Vault Desktop Packaging Runbook (Tauri v2)

This desktop app wraps the local XP SCAPES Vault daemon (`apps/vault`) in a native Tauri v2 shell.

- Uses the system WebView (WKWebView on macOS, WebView2 on Windows, WebKitGTK on Linux).
- Starts a private local daemon on an OS-assigned `127.0.0.1` port (`XPS_VAULT_PORT=0`) with a per-launch 256-bit HMAC proof.
- Checks `/api/health` against that proof before opening the strict-CSP (`connect-src 'self'`) window.
- Stops the daemon when you close the app.
- Never stores private SSH keys or PINs; hardware touch and PIN stay on your YubiKey or FIDO2 authenticator.

## Prerequisites

Install these tools on your build machine:

- Rust toolchain (`rustc >= 1.80`, `cargo`)
- Tauri v2 CLI (`cargo install tauri-cli --version "^2"`)
- Node.js 24 or later (required to bundle `vault-daemon.mjs` and stage the `xpscapes-node` sidecar)

## Run the preflight check

Run the preflight script before each build:

```bash
node apps/vault/desktop/scripts/package-desktop.mjs --preflight
```

The script checks Node.js 24+, Rust, Cargo, Tauri CLI, `tauri.conf.json`, all six brand icons, `entitlements.plist`, and the SHA-256 of built daemon resources. It checks only whether signing environment variables are set and never prints their values. Add `--strict` in CI to fail if the Tauri CLI or daemon bundle is missing.

## Regenerate brand icons

The repository stores deterministic PNG, ICO, and ICNS icons in `apps/vault/desktop/src-tauri/icons/`. To regenerate them from exact brand tokens (`#18191D`, `#292B30`, `#C1FF00`):

```bash
node apps/vault/desktop/scripts/generate-icons.mjs
```

## Run in development

```bash
cd apps/vault/desktop/src-tauri
cargo run
```

## Build native installers

1. Bundle the standalone single-file daemon (`resources/vault-daemon.mjs`), UI files (`resources/ui/`), manifest (`resources/daemon-manifest.json`), and host Node 24 sidecar (`binaries/xpscapes-node-<target-triple>`):

```bash
pnpm --dir apps/vault build:daemon
```

2. Verify the bundled daemon digest and packaging configuration:

```bash
node apps/vault/desktop/scripts/package-desktop.mjs --preflight --strict
```

3. Build platform installers with Tauri v2:

```bash
cd apps/vault/desktop
cargo tauri build
```

Tauri writes macOS `.dmg` bundles to `src-tauri/target/release/bundle/dmg/` and Windows installers to `src-tauri/target/release/bundle/nsis/` (`.exe`) and `src-tauri/target/release/bundle/msi/` (`.msi`).

## Sign and notarize on macOS

`tauri.conf.json` enables Hardened Runtime (`bundle.macOS.hardenedRuntime: true`), sets `minimumSystemVersion` to `13.0`, and applies `src-tauri/entitlements.plist`. That plist grants only the three minimal permissions required by WKWebView and the bundled Node 24 sidecar (`allow-jit`, `allow-unsigned-executable-memory`, `network.client`).

1. Set your Developer ID identity and notarization credentials in your CI secret store or shell environment (never commit values):
   - Signing: `APPLE_SIGNING_IDENTITY` (for example, `Developer ID Application: <Organization> (<TEAMID>)`)
   - Notarization (App Store Connect API key): `APPLE_API_KEY`, `APPLE_API_ISSUER`
   - Or notarization (Apple ID): `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`
2. Run `pnpm --dir apps/vault build:daemon` and `cargo tauri build`. Tauri signs the app bundle, re-signs the `xpscapes-node` sidecar with the same team identity, and submits the `.dmg` for Apple notarization.
3. Verify the signed and notarized disk image before publication:

```bash
xcrun stapler validate path/to/XP-SCAPES-Vault.dmg
spctl -a -t open --context context:primary-signature -v path/to/XP-SCAPES-Vault.dmg
```

## Sign on Windows (Authenticode)

`tauri.conf.json` configures SHA-256 Authenticode digests (`digestAlgorithm: "sha256"`), WebView2 `downloadBootstrapper`, per-user NSIS `.exe` installation (`installMode: "currentUser"`), and English WiX `.msi` packaging.

1. Provide a code-signing certificate through your hardware token, cloud KMS, or CI secret store:
   - Local certificate store thumbprint: set `WINDOWS_CERTIFICATE_THUMBPRINT` (and configure your RFC 3161 timestamp server in your signing command or Tauri signing options).
   - Custom signing tool (Azure Trusted Signing, DigiCert, KMS): set `WINDOWS_SIGNING_COMMAND`.
2. Build on a Windows runner with `pnpm --dir apps/vault build:daemon` and `cargo tauri build`.
3. Verify the Authenticode signature on the resulting `.exe` and `.msi` installers:

```powershell
signtool verify /pa /v path\to\XP-SCAPES-Vault_0.1.0_x64-setup.exe
signtool verify /pa /v path\to\XP-SCAPES-Vault_0.1.0_x64_en-US.msi
```

## Generate the release manifest and checksum

After signing and verifying an installer, generate its reproducible release manifest and `.sha256` file:

```bash
node apps/vault/desktop/scripts/package-desktop.mjs \
  --manifest path/to/XP-SCAPES-Vault_0.1.0_aarch64.dmg \
  --url https://downloads.example.org/vault/XP-SCAPES-Vault_0.1.0_aarch64.dmg \
  --target aarch64-apple-darwin \
  --version 0.1.0 \
  --out path/to/xpscapes-vault-desktop.release.json
```

The command enforces an `https://` URL with no embedded credentials, computes exact byte size and lowercase SHA-256, and writes both the JSON manifest and `<filename>.sha256`.

Verify the checksum file locally:

```bash
shasum -a 256 -c path/to/XP-SCAPES-Vault_0.1.0_aarch64.dmg.sha256
```

To publish the installer on the website (`apps/site`), copy `siteEnv.XPSCAPES_DESKTOP_URL` and `siteEnv.XPSCAPES_DESKTOP_SHA256` from the release manifest into the website deployment environment.
