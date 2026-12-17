# XP Scapes Node (`@xpscapes/node`)

A self-hostable, accountless node implementing `xpscapes-node@1`:

- **Identities** (`GET/POST /api/v1/identities`): verifies KERI-inspired hardware key logs (`verifyLog` + `compareLogs`), refuses rollbacks and conflicts, enforces hardware `sk-*` suites by default, and refreshes bare Git `xpscapes-signers` automatically on key rotation.
- **Accountless Git + Static Mirrors** (`POST /api/v1/repos`, `/git/<name>.git/*`, `/mirrors/<name>.git/*`): pins the ownership `policy`, `project`, and `releaseBranch` inside the signed `xpscapes-repo-create@1` record, requires signed pushes (`git push --signed`) checked by `pre-receive`, caps push streams at 256 MiB, and updates a read-only dumb-HTTP mirror automatically.
- **Signed `.scape` Releases** (`POST /api/v1/repos/:name/uploads`, `PUT /api/v1/repos/:name/packages/:manifestHex.scape?upload=<ticket>`, `GET/POST /api/v1/repos/:name/releases`, `GET /api/v1/repos/:name/releases/:releaseId`, `GET /api/v1/repos/:name/meta`): uses body-authorized single-use upload tickets to stream packages up to 256 MiB, enforces strict monotonic freshness (`first` / `next` / `same`, returning `409` on gap, rollback, or conflict), checks `git merge-base --is-ancestor` on `refs/heads/<branch>`, commits the release index before indexing expressions, and serves immutable `.scape`, `.proof.json`, and preview `.trust.json` artifacts.
- **Shared Expressions** (`GET /api/v1/expressions[?summary=1&limit=50&cursor=<id>]`, `GET /api/v1/expressions/:id[?summary=1]`): indexes every valid `.pal` entry on publish strictly via `borrow(packageBytes, entry, { pin })` from `@xpscapes/scape-core/reuse` (`closure1:<sha256>` IDs only), serving short `Cache-Control: public, max-age=30` headers and cursor pagination.
- **Private Ciphertext-Only Vault CAS** (`PUT/GET /api/v1/vault/:id`): stores opaque `cipher1:` and `env1:` blobs after verifying the signed `xpscapes-vault-put@1` `X-XP-Auth` header and exact SHA-256 content hash. Never inspects plaintext.
- **Public Catalog & Ops** (`GET /api/v1/catalog`, `GET /api/v1/metrics`): lists published repos, latest releases, mirror URLs, preview `trustUrl`, and zero-PII operational counts/request metrics.
- **Release Pagination & Rate Limiting**: `GET /api/v1/repos/:name/releases?limit=50&cursor=<seq>` supports forward cursor pagination; write endpoints (`POST`/`PUT`) enforce a per-IP token bucket (`XPS_NODE_RATE_LIMIT`, default 120/min, returning `429` + `Retry-After`).
- **Cryptographic Peer Mirror Federation** (`node apps/node/src/tools/mirror-peer.ts --peer <url> (--repo <name> | --all) [--data <dir>]`): pulls owner key logs, pinned repo metadata (`/meta`), bare Git objects (from the peer's dumb-HTTP mirror), and paginated signed releases from another node, independently re-verifying every signature, policy hash, commit ancestry, and manifest digest from scratch before storing.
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

## Module layout

- `src/lib/` — configuration, HTTP body/response helpers, atomic temp-file + rename filesystem helpers
- `src/modules/identities/` — key log validation, hardware check, storage, signer sync
- `src/modules/repos/` — canonical `policy1:` computation, signed repo creation, bare Git + mirror setup
- `src/modules/releases/` — streaming package staging, strict freshness & commit verification, static release artifacts
- `src/modules/expressions/` — canonical `borrow()` `closure1:` indexing and lookup
- `src/modules/vault/` — signed batch `vault-put` authorization and dumb ciphertext-hash CAS
- `src/modules/git/` — smart HTTP (`git-http-backend` with 256 MiB cap) and read-only dumb-HTTP mirror
- `src/modules/catalog/` — public catalog summary
