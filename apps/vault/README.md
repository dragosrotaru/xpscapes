# XP SCAPES Local Companion & Vault (`@xpscapes/vault`)

Your Bitwarden-style local-first companion app for self-sovereign identity, verified contacts, friend-of-friend discovery, local telemetry-free inbox, Scape checkpoints, and hybrid post-quantum private storage.

## Run locally

```bash
pnpm vault
```

Open `http://127.0.0.1:4191` (or `http://127.0.0.1:4191/#identity`).

## Publish a downloaded Scape

In Explorer, keep your edits, check **Package ID and file list**, then download the `.scape` file. In the companion, open **Scapes** and choose the file under **Option A**. The local companion checks the package and shows its ID. Compare that ID with Explorer and open **Files to publish**. Check the files, enter the repository name and the address of the node, then select **Publish Scape**. Use **Clear file** to switch to a folder. Publishing needs a configured signing identity and a hardware key. Compare the manifest ID in the result with the package ID in Explorer.

A text page contains `book.txt`. The published file keeps the original bytes. Its Git commit uses the repository name as the title. A Pal package carries its own title in `scape.pal`. The folder option still requires a Pal project. Publishing makes the files and Git history public.

The file picker sends the original file to the local companion twice. The first request to `POST /api/scapes/review-package` returns only the package ID and a list of paths, roles and byte counts. The second request to `POST /api/scapes/publish` sends the same file with `X-XP-Manifest`, `X-XP-Repo` and `X-XP-Node`. The companion checks the file against that ID before it signs or contacts a node. Both requests use `application/octet-stream`, a known length up to 256 MiB and the usual local session checks. Only one binary request runs at a time. The node can set a lower limit. JSON requests for a folder or a base64 package still have a 64 MiB request limit.

## Capabilities

- **Contract 1 Shared Identity (`$XPSCAPES_HOME/identity/{config.json,keylog.json}`)**: shares the exact identity config, key log, `contacts/<hex>.json` (`displayName` + `log`), and `releases/<project>/<branch>/checkpoint.json` store with `tooling/cli` (`xpscapes`).
- **Hardware-Signed Identity & PQ Vault Cards (`POST /api/identity/card/sign`, `POST /api/contacts/import-card`)**: binds your ML-KEM-1024 + X25519 vault public key (`vaultkey1:`) to your hardware identity with a signed `xpscapes-vault-key@1` record, defeating MITM key substitution and requiring explicit `confirmKeyChange` before replacing a contact's pinned encryption key.
- **Verified Contacts, Withdrawal & 2-Hop Discovery (`POST /api/contacts/refresh-node`, `POST /api/contacts/met`, `POST /api/contacts/withdraw`, `POST /api/contacts/discovery/preview`)**: private by default; previews exact second-hop reachability before you touch your hardware key; salted `withdraw` records revoke meetings and tear down 2-hop paths immediately.
- **Local Telemetry-Free Inbox & Pinned Scape Checkpoints (`/api/inbox`, `/api/scapes/verify-remote`, `/api/scapes/export-trust`, `/api/scapes/expressions`)**: ranks updates strictly on your device with local-only mutes, verifies detached proofs + pinned policies, and advances checkpoints monotonically forward only.
- **Encrypted Double-Wrapped Hybrid PQ Private Vault (`/api/vault/setup`, `/api/vault/unlock`, `/api/vault/lock`, `/api/vault/rotate-key`, `/api/vault/seal`, `/api/vault/rewrap`, `/api/vault/rekey`, `/api/vault/open`, `/api/vault/sync-node`)**: encrypts the ML-KEM-1024 + X25519 private keypair on disk inside an AEAD container (`keystore.v1.json`) wrapped under at least two independent unlock secrets (primary + recovery), starts locked behind an un-leaked `X-XP-Vault-Session` token, supports PQ keypair rotation with encrypted retired keys, adds recipients via `rewrap` without altering `cipher1:`, re-encrypts with a fresh symmetric content key via `rekey` whenever removing a recipient, and syncs opaque ciphertext blobs to any `xpscapes-node@1` server under one hardware-signed `xpscapes-vault-put@1` batch record.
- **SHA-256 Verified Local Home Backups (`GET /api/backup/list`, `POST /api/backup/create`, `POST /api/backup/verify`, `node apps/vault/src/tools/backup.ts`)**: snapshots allowlisted persistent state (`identity`, `contacts`, `records`, `releases`, `published-projects`, `nodes`, `inbox`, `vault`, `vault-config.json`) into `$XPSCAPES_HOME/backups/` (excluded from recursion and caches), checks the AEAD double-wrapped keystore header, refuses raw SSH/PEM private keys, and supports offline verified CLI restore (`backup.ts restore <backupDir> <targetHomeDir>`) with `0700`/`0600` permissions.

## Catalog and inbox

Opening a catalog and pulling inbox updates both read `GET /api/v1/catalog` on the selected node. Vault refuses redirects and replies over 2 MiB. It checks the repository, branch, release ID and manifest before offering download links. The node can still mislabel an author. A match with your contacts decides where to list the offer. Check the release separately before relying on that name.

A repeat pull keeps the first local receipt time and the source you received it from. A mirror cannot move an old offer to the top of the inbox by listing it again.

When you choose **Verify & Pin Checkpoint**, Vault sends the selected project, branch, sequence, release ID and manifest as `expected` to its local `POST /api/scapes/verify-remote` handler. It compares all five fields with the signed result before saving it. Only `accept: true` saves a checkpoint. A direct caller with its own file URLs can omit `expected` to verify without a catalog selection. On first use the node supplies the owner records. Check them independently before saving.

Vault allows two minutes for the download. It refuses redirects. A Scape can be up to 256 MiB. A proof or owner file can be up to 2 MiB. If you supply later proofs, their combined limit is 32 MiB across up to 1,024 files.

## Security model

- Listens on `127.0.0.1:4191` only (port `4190` is avoided because browsers block it as ManageSieve `ERR_UNSAFE_PORT`).
- Emits zero CORS headers and enforces strict `Host`, `Origin`, `Sec-Fetch-Site`, per-session `X-XP-Token` CSRF checks, and a separate unlock-only `X-XP-Vault-Session` header (never served on `GET /`) on every privileged vault decryption or mutation route.
- Stores local state under `$XPSCAPES_HOME` (`~/.xpscapes`) with `0700` directories and `0600` files.
- Never stores private SSH keys, passphrases, or YubiKey PINs.

## Native desktop shell (Tauri v2)

See [desktop/README.md](desktop/README.md) for the lightweight Rust Tauri v2 desktop wrapper that verifies `/api/health`, launches this local companion daemon if needed, renders the strict-CSP UI in a native macOS/Windows/Linux window, and reaps the child daemon cleanly on exit.
