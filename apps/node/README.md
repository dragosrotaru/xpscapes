# XP Scapes Node (`@xpscapes/node`)

A self-hostable, accountless node implementing `xpscapes-node@1`:

- **Cryptographic Node Identity & Operator Statements** (`GET /api/v1/health`, `POST /api/v1/challenge`, `GET/POST /api/v1/operator`): generates an Ed25519 `nodeKey` (`nodekey1:<sha256>`) stored strictly outside `/data` (`XPS_NODE_KEY_PATH`, never included in data backups), signs fresh client liveness nonces, and serves the operator's hardware-signed `xpscapes-node-operator@1` statement.
- **Identities** (`GET/POST /api/v1/identities`): verifies KERI-inspired hardware key logs (`verifyLog` + `compareLogs`) plus optional hardware-signed `xpscapes-vault-key@1` PQ vault key bindings, refuses rollbacks and conflicts, enforces hardware `sk-*` suites by default, and refreshes bare Git `xpscapes-signers` automatically on key rotation.
- **Accountless Git + Static Mirrors** (`POST /api/v1/repos`, `/git/<name>.git/*`, `/mirrors/<name>.git/*`): requires the first policy (`version` absent) on repo/branch creation, pins `policy`, `project`, and `releaseBranch` inside the signed `xpscapes-repo-create@1` record, requires signed pushes (`git push --signed`) checked by `pre-receive` against TOP-step active owners, caps push streams at 256 MiB, and updates a read-only dumb-HTTP mirror automatically.
- **Ownership Rotation, Conflict Resolution & L1 Fork Evidence** (`GET/POST /api/v1/repos/:name/owners`, `GET /api/v1/repos/:name/meta`, `node apps/node/src/tools/admin.ts`): verifies `{ record, logs }` `policy-rotate` and `policy-resolve` files with L1 first-seen key-log merging, isolates diverging key logs strictly under `identities/evidence/` (never served publicly), enforces release cut conflicts (`409`), refreshes TOP-step Git push access (`xpscapes-owners` / `xpscapes-signers`) and branch-add authority, exposes per-branch `current` / `conflict` on `/meta`, and provides a local-only operator CLI (`admin.ts follow|replace-log|evidence`) storing conflict picks in external `/keys` pins.
- **Signed `.scape` Releases** (`POST /api/v1/repos/:name/uploads`, `PUT /api/v1/repos/:name/packages/:manifestHex.scape?upload=<ticket>`, `GET/POST /api/v1/repos/:name/releases`, `GET /api/v1/repos/:name/releases/:releaseId`, `GET /api/v1/repos/:name/meta`): requires body-authorized single-use `?upload=<ticket>` upload tickets from `POST /uploads` to stream packages up to 256 MiB, enforces strict monotonic freshness (`first` / `next` / `resolved` / `same`, returning `409` on gap, rollback, or conflict), checks `git merge-base --is-ancestor` on `refs/heads/<branch>`, commits the release index before indexing expressions, and serves immutable `.scape`, `.proof.json`, and preview `.trust.json` artifacts.
- **Shared Expressions** (`GET /api/v1/expressions[?summary=1&repo=<name>&entry=<path>&limit=50&cursor=<id>]`, `GET /api/v1/expressions/:id[?summary=1]`): indexes every valid lowercase `.pal` entry and standalone media entry under `content/` on publish strictly via `borrow(packageBytes, entry, { pin })` from `@xpscapes/scape-core/reuse` (`closure2:<sha256>` IDs only), recording deduplicated multi-publisher provenance in `sources[]`, and serving short `Cache-Control: public, max-age=30` headers and cursor pagination.
- **Private Ciphertext-Only Vault CAS** (`PUT/GET /api/v1/vault/:id`): stores opaque `cipher1:` and `env1:` blobs after verifying the signed `xpscapes-vault-put@1` `X-XP-Auth` header and exact SHA-256 content hash. Never inspects plaintext.
- **Public Catalog & Ops** (`GET /api/v1/catalog`, `GET /api/v1/metrics`): lists published repos, latest releases, mirror URLs, preview `trustUrl`, and zero-PII operational counts/request metrics.
- **Release Pagination & Rate Limiting**: `GET /api/v1/repos/:name/releases?limit=50&cursor=<seq>` supports forward cursor pagination; write endpoints (`POST`/`PUT`) enforce a per-IP token bucket (`XPS_NODE_RATE_LIMIT`, default 120/min, returning `429` + `Retry-After`).
- **Cryptographic Peer Mirror Federation & Scheduler** (`node apps/node/src/tools/mirror-peer.ts (--peer <url>... | --peers <file>) (--repo <name> | --all) [--interval <sec>] [--data <dir>]`, or env `XPS_NODE_PEERS` + `XPS_NODE_MIRROR_INTERVAL_SEC`): pulls owner key logs, owner-signed `xpscapes-repo-create@1` creation proofs, bare Git objects, and paginated signed releases from peer nodes, independently re-verifying every signature, policy hash, commit ancestry, and manifest digest from scratch before storing.
- **Homelab, GCP & Cloudflare Deployment Templates** (`apps/node/deploy/`): ready-to-run Docker Compose files for homelab (`cloudflared` tunnel) and GCP Compute Engine (Caddy automatic HTTPS), plus a seed-node hosting/retention/complaint policy template (`HOSTING_POLICY.md`).
- **SHA-256 Verified Backup & Restore** (`node apps/node/src/tools/backup.ts create|verify|restore`): snapshots all persistent node directories with a SHA-256 `manifest.json`, rejects tampered or unexpected files, and restores cleanly to a fresh data directory.

## Run locally

```bash
XPS_NODE_DATA=/tmp/xps-node XPS_NODE_PORT=4180 node apps/node/src/server.ts
```

For TLS behind a custom domain or directly in Node, set `XPS_NODE_ORIGIN=https://node.example.com`, `XPS_NODE_TLS_CERT`, and `XPS_NODE_TLS_KEY`.

## Run with Docker

```bash
docker compose -f apps/node/docker-compose.yml up --build
```

## Curated venues

A venue is a signed collection of releases. Upgrade the node, Explorer and Vault together. The directory used to include all signed issues. It now gives clients enough information to request them in small batches.

- `GET /api/v1/venues` returns `{ venues, nextCursor }`. Each entry has a stable `venue` ID, the latest statement `id` and `historyCount`. The node sorts by venue ID. Use `?limit=12` for up to 12 entries and pass the last ID as `cursor` to continue. A null cursor ends the list.
- `GET /api/v1/venues/:venue/history?cursor=0&limit=16` starts at the first issue. Each reply has `venue`, `tip`, `historyCount`, `history` and `nextCursor`. Each history entry has an `id` and signed `statement`. The next cursor is the index of the next issue or null. A reply contains up to 16 issues and takes at most 2 MiB.
- `GET /api/v1/venues/:venue` and a successful `POST /api/v1/venues` return the current issue with `historyCount`.

Treat the directory as a hint. Check the signed history from the first issue through the advertised latest statement. If the ID, count or venue changes between pages, discard the download and read a fresh directory. The curator signs the selection. Verify each release separately.

Vault accepts `{ nodeUrl, cursor? }` at `POST /api/inbox/venues/pull-node` and returns `{ verified, skipped, nextCursor }`. It checks up to 12 collections and 128 issues per call. Pass its returned cursor to continue. Vault keeps the last verified copy if an update fails.

## Module layout

- `src/lib/` — configuration, HTTP body/response helpers, hardened `peer-fetch` (`redirect: 'error'`, timeouts, streaming byte caps), atomic temp-file + rename filesystem helpers
- `src/modules/identities/` — key log validation, hardware check, storage, L1 fork evidence, signer sync
- `src/modules/owners/` — Step 3 `policy-rotate` / `policy-resolve` verification, `/owners` routes, TOP-step branch policy walk
- `src/modules/repos/` — canonical `policy1:` computation, signed repo creation, bare Git + mirror setup
- `src/modules/releases/` — streaming package staging, strict freshness & commit verification, static release artifacts
- `src/modules/expressions/` — canonical `borrow()` `closure2:` indexing and multi-source (`sources[]`) lookup
- `src/modules/vault/` — signed batch `vault-put` authorization and dumb ciphertext-hash CAS
- `src/modules/git/` — smart HTTP (`git-http-backend` with 256 MiB cap) and read-only dumb-HTTP mirror
- `src/modules/catalog/` — public catalog summary
