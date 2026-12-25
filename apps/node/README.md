# XP Scapes Node (`@xpscapes/node`)

A self-hostable, accountless node implementing `xpscapes-node@1`:

- **Cryptographic Node Identity & Operator Statements** (`GET /api/v1/health`, `POST /api/v1/challenge`, `GET/POST /api/v1/operator`): generates an Ed25519 `nodeKey` (`nodekey1:<sha256>`) stored strictly outside `/data` (`XPS_NODE_KEY_PATH`, never included in data backups), signs fresh client liveness nonces, and serves the operator's hardware-signed `xpscapes-node-operator@1` statement.
- **Identities** (`GET/POST /api/v1/identities`): verifies KERI-inspired hardware key logs (`verifyLog` + `compareLogs`) plus optional hardware-signed `xpscapes-vault-key@1` PQ vault key bindings, refuses rollbacks and conflicts, enforces hardware `sk-*` suites by default, and refreshes bare Git `xpscapes-signers` automatically on key rotation.
- **Accountless Git + Static Mirrors** (`POST /api/v1/repos`, `/git/<name>.git/*`, `/mirrors/<name>.git/*`): requires the first policy (`version` absent) on repo/branch creation, pins `policy`, `project`, and `releaseBranch` inside the signed `xpscapes-repo-create@1` record, requires signed pushes (`git push --signed`) checked by `pre-receive` against TOP-step active owners, caps push streams at 256 MiB, and updates a read-only dumb-HTTP mirror automatically.
- **Changes of owners** (`GET/POST /api/v1/repos/:name/owners`, `GET /api/v1/repos/:name/meta`). The node checks each change against the previous owners’ rules. The active owners control Git pushes on that branch. See [how a branch changes hands](#how-a-branch-changes-hands).
- **Scoped delegation for role projects** (`POST /api/v1/scope`, `POST /api/v1/scope/heads`, `GET /api/v1/scope?rootProject=&rootBranch=&chain=&project=&branch=`). Operators pin root bootstraps in a read-only `roots.json` file outside `/data` via `XPS_NODE_ROOTS`. The node verifies root changes, scope grants and revokes, delegate owner changes, and pooled heads, serves portable evidence files (`Cache-Control: no-store`, up to 2 MiB), and checks role releases against the pinned root walk and node clock.
- **Signed releases** (`POST /api/v1/repos/:name/uploads`, `PUT /api/v1/repos/:name/packages/:manifestHex.scape?upload=<ticket>`, `GET/POST /api/v1/repos/:name/releases`, `GET /api/v1/repos/:name/releases/:releaseId`). The client presents a signed proof to get a single-use upload ticket. Before publishing, the node checks the proof again, verifies the package digest and checks that the Git commit belongs to the branch history.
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

## How a guardian recovery reaches this node

A guardian is a person you choose to help you recover your identity. At least two guardians must approve a recovery. Your signed key history sets the exact number. The node can check their signatures immediately. It waits before it gives the new devices access.

1. Register each signing guardian's public key history on this node. Each signature names the exact entry the guardian used. A later device change does not invalidate an earlier approval.
2. Send the person's full signed history to `POST /api/v1/identities`. The node checks the signatures and the hardware policy. HTTP 423 means the node started a wait or an earlier wait still applies. The reply gives the recovery ID in `pendingGuardianRotation.head` and the deadline in `finalAt`.
3. Check `GET /api/v1/identities/:person/guardian-hold`. Replace `:person` with the person's ID. The reply includes the signed history through the pending recovery. The normal identity endpoint continues to show the active devices. If the person has no active identity here, it returns 404 with a link to the pending recovery.
4. Submit the full history again at or after the deadline. Include any vault binding for the new head. The node checks the evidence again before it updates access. The clock alone never activates a device.

The default wait is 48 hours. Set `XPS_NODE_GUARDIAN_HOLD_HOURS` to a value from 48 through 72 for the node and its administration tool. Each recovery has its own deadline. Restarts, retries, and later device changes preserve it. Other nodes set their own deadlines. Offline readers can check the signatures without waiting.

If a valid owner rotation competes with a pending recovery, the node publishes the owner rotation immediately. The status endpoint shows both signed histories in `conflict.left` and `conflict.right`. Compare them at `conflict.at` before trusting either. Two competing guardian recoveries require local review. The administration tool also observes the wait. The node keeps vault bindings and private operator notes out of the public notice.

The node looks up at most 32 distinct signing guardians per history. It checks each guardian's history through the last required entry. If that check itself needs guardian evidence, the node cannot verify the recovery. It does not fetch missing histories from peers. Register the recovery before using it in an ownership or scope request.

## How a branch changes hands

Jane publishes release 0 and transfers her branch to Ben. The transfer starts at release 1 and names release 0 by its signed ID. The next release must link back to that same ID. A change of owners can also start at 0 if the branch has no releases yet.

- Each repository stores ownership records by project ID and release branch. The node checks both fields on every read, including when it opens an older backup.
- The branch keeps Jane’s original policy as the starting point. A policy lists who can sign and how many approvals a release needs. The catalog lists the policy that signed **each release**. A reader can still check Jane’s older release after Ben takes over.
- A client sends each change with its public key histories to `POST /api/v1/repos/:name/owners`. A proposal without any owner approval belongs in Git. A partially approved proposal needs an approval in a previous owner’s signed key history before the node will store it. Storage alone gives Ben no authority. The node checks every required approval before the change takes effect.
- A repeated record returns 200. For a conflict, send the signed decision first, then the changes it sets aside, then the change it keeps. The reader needs those earlier records to check what the owners decided. To store a partial decision, the node needs an approval from someone who was an owner under the disputed rules and still owns the branch. At a split it checks the last rules both sides shared.
- Each request can carry up to 32 key histories. The complete reply to `GET /api/v1/repos/:name/owners?branch=<releaseBranch>` must fit in 2 MiB, 64 changes and 64 histories. If a history grows after the node saved the change, the node still sends every record. It lists the IDs of any people whose histories no longer fit in `logsLeftOut`. Obtain those histories from another trusted source before relying on them.
- A mirror fetches the records and verifies them before it accepts releases. It keeps its own choices. The preview trust file carries the first policy, public logs and records. Its `follow` list is empty. Compare the first policy ID with the owners independently before relying on the file.

If the node lacks a record, a release request returns 422 with the missing information. A conflict between valid changes returns 409 and identifies the competing records. At a split, `/meta` keeps `current` empty and gives the ID of the last shared policy in `conflict.previousPolicy`. Git pushes remain blocked. A rejected proof cannot create a release or move the latest release forward.

### Resolve a conflict on your node

Stop the node before using the local administration tool. Use the same data directory and external key path that the node uses. The examples assume you are in the repository root. Replace the example names and IDs with the ones you checked.

1. Read `GET /api/v1/repos/:name/meta` before stopping the service. Compare the competing IDs through a channel you already use with the owners.
2. Run `node apps/node/src/tools/admin.ts --data <dir> --key-path <pem> follow <repo> <branch> <record-id>` to choose a valid rival. The tool saves this choice with the local operator settings. Visitors make their own choices. Use `follow --none <repo> <branch> <record-id>` to remove one choice.
3. If the previous release no longer fits the history, run the same tool with `rewind <repo> <branch>`. This previews the exact releases that would leave the active index. It can only propose the last release allowed by the verified history. A target of `none` means no release on this branch would remain active.
4. Check the old tip and the proposed target. To apply that preview, use `rewind <repo> <branch> --confirm <old-tip-id> <target-id|none>`. The tool stops if either value changed. It keeps the affected entries, packages, proofs and trust files on disk as evidence. Other branches and the Git history stay in place. Copies that people already saved remain with them.
5. Restart the node. Check the active release and its policy in the catalog before accepting another release.

If two copies of one person’s public key history disagree, the node keeps the copy it already trusts. Use `evidence <person-id>` to inspect the alternatives locally. Confirm the last entry directly with that person before using `replace-log <person-id> --head <entry-id>`.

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
