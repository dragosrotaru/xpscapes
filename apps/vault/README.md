# XP SCAPES Local Companion & Vault (`@xpscapes/vault`)

Your Bitwarden-style local-first companion app for self-sovereign identity, verified contacts, friend-of-friend discovery, local telemetry-free inbox, Scape checkpoints, and hybrid post-quantum private storage.

## Run locally

```bash
pnpm vault
```

Open `http://localhost:4191` (or `http://localhost:4191/#identity`).

## Open an account after guardian recovery

If your guardians helped you change devices, Vault can check the completed recovery when you open or import your account. It reads the same contact files as the [command line](../../docs/tooling/cli.md#check-a-completed-guardian-recovery). Add or update each guardian who signed. Keep those contacts with the account when you move to a new computer.

Vault checks each guardian’s history up to the entry named in the approval. A later device change does not cancel an earlier approval. This check works offline and goes one level deep. If the evidence is missing or needs another recovery to verify it, Vault stops. It ignores guardian histories supplied in the import request.

For an account with guardians, an import must match or continue the history on this computer. If the histories disagree, compare them with your guardians before you continue. In **Identity**, select a device listed in the current history before you sign.

The same local checks apply when you add or refresh a contact, check a curator’s signed venue, or review two conflicting copies of a contact’s history. If Vault cannot verify the saved copy, it keeps it. Restore the missing guardian records before you try again.

Vault does not collect guardian approvals.

### Verify a release after an owner recovers

A regular Scape must explicitly allow guardians in its first ownership policy (`forbidGuardians: false`). Vault can use the guardian histories already saved for that branch. It checks them up to the entries named by the owner’s recovery. The check still needs the owner’s signature on the release.

A new download cannot supply its own missing evidence in the same step. Vault does not copy unrelated contacts into the branch. If the branch has no saved evidence, Vault cannot verify the recovered owner from that download alone. The default policy and the rules for software and registry releases stay the same.

## Publish a downloaded Scape

In Explorer, keep your edits, check **Package ID and file list**, then download the `.scape` file. In the companion, open **Scapes** and choose the file under **Option A**. The local companion checks the package and shows its ID. Compare that ID with Explorer and open **Files to publish**. Check the files, enter the repository name and the address of the node, then select **Publish Scape**. Use **Clear file** to switch to a folder. Publishing needs a configured signing identity and a hardware key. Compare the manifest ID in the result with the package ID in Explorer.

If the branch has changed owners, Vault checks the current owners before it asks for a signature. On a new device, confirm the first policy ID with the owners, then check and accept a release on that branch before publishing. Pending approvals, conflicting key histories or a disagreement with the node stop signing. Vault supports one owner signing with one hardware key. Use the creator CLI when a release needs more signatures.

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

Choose **Check signatures** to review a release. Vault checks the selected project, branch, sequence, release ID and package ID against the signature. It reads the branch’s public ownership records from that node. It starts with your own key history, your saved contacts and the keys you accepted on this branch. A server can offer signed changes and newer key histories. Your choice between competing records stays on your device.

On your first visit, compare the full first policy ID with the owners through another channel. A new owner can sign only after the previous owners have approved a change. The review shows which rules applied to this release. If two changes disagree, ask the owners which record to follow. **Follow record** saves your choice for this branch in `follow.json`. Vault and the command-line client both read this file. The release still needs a separate check.

Choose **Accept this release** to check again and save the result. Vault stores the release, the signing policy and the ownership change in `checkpoint.json`. It keeps the verified key histories of owners on that path in `logs.json` and updates matching contacts only when their history continues the one you saved. It never adds a contact this way. **Download trust file** saves a portable copy that includes your choices and checkpoint. Keep it private.

The local `POST /api/scapes/verify-remote` handler takes the five selected fields as `expected`. Pass `first` to check the first policy ID independently. Only `accept: true` saves a checkpoint. A direct caller can omit `expected` for standalone files. In that case Vault uses the supplied signed records without an additional lookup. The separate `POST /api/scapes/follow` action requires `first`, `expected` and a competing record ID as `choice`. It leaves your saved release unchanged.

Vault allows two minutes for the download. It refuses redirects. A Scape can be up to 256 MiB. A proof or owner file can be up to 2 MiB. If you supply later proofs, their combined limit is 32 MiB across up to 1,024 files.

## Recover a checkpoint or a contact

When a change of owners makes a saved release stale, choose **Review checkpoint reset**. Compare the current and earlier release IDs with the owners. Vault requests the proof of the earlier release from the same node. If the change starts at release zero, going back leaves this branch without an accepted release. **Confirm checkpoint reset** checks the records again and keeps a private copy of the old checkpoint. Your key histories and branch choices stay in place. Check the signatures again before accepting another release.

If an existing contact has two different key histories, ask the person which copy to trust. In **People**, open **Compare a different key history**. Choose their signed JSON log or contact card. Compare the entries from the first difference onward. Ask the person for the full new head ID through another trusted channel and enter it. **Replace saved key history** changes the contact and its copies in local branch histories. Vault keeps the earlier files beside the updated ones. The name and encryption key stay the same. This action also allows an older copy, so confirm that the person wants to trust those earlier devices again.

Both actions affect the command-line client on this computer. Finish any edits there first. The local endpoints `POST /api/scapes/reset` and `POST /api/contacts/replace-log` return a preview. To apply it, repeat the request with the returned `review` and `confirm: true`. Replacing a contact log also requires the confirmed full `head`. The node receives no local choices or contact files.

## Security model

- Binds TCP strictly to `127.0.0.1:4191` and advertises `http://localhost:4191` (port `4190` is avoided because browsers block it as ManageSieve `ERR_UNSAFE_PORT`).
- Emits zero CORS headers and enforces strict `Host`, `Origin`, `Referer`, `Sec-Fetch-Site`, per-session `X-XP-Token` CSRF checks, and a separate unlock-only `X-XP-Vault-Session` header (never served on `GET /`) on every privileged vault decryption or mutation route.
- Stores local state under `$XPSCAPES_HOME` (`~/.xpscapes`) with `0700` directories and `0600` files.
- Never stores private SSH keys, passphrases, or YubiKey PINs.

## Native desktop shell (Tauri v2)

See [desktop/README.md](desktop/README.md) for the lightweight Rust Tauri v2 desktop wrapper that always spawns a private local companion daemon on an OS-assigned loopback port with a per-launch HMAC proof, verifies `/api/health` against that proof, renders the strict-CSP UI in a native macOS/Windows/Linux window, and reaps the child daemon cleanly on exit.
