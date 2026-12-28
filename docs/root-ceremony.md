# Root ceremony and seed node runbook

This runbook explains how the owner builds the root of trust, ships a reproducible CLI release, and deploys the first seed nodes.
Follow these steps in order.
Do not skip any check step.

Read [Scopes](packages/protocol/scope.md) for the exact record rules and [The xpscapes tool](tooling/cli.md) for general CLI rules.
Read [Deploy an XP Scapes Seed Node](../apps/node/deploy/README.md) for container templates and [Hosting Policy](../apps/node/deploy/HOSTING_POLICY.md) for operator disclosures.

## Five decisions before the ceremony

Record these five decisions before you create any ceremony key.
A later change to the root place or first policy requires a new root bootstrap in every app.

1. **Always-on head signer host.**
   Choose one always-on computer to sign a daily `scope-head` record.
   Use a dedicated homelab host or a small cloud VM.
   Keep this host separate from your workstation and your owner keys.

2. **Year-one solo layout (two identities and five keys).**
   Decide to start year one alone with two identities and five keys:
   - **Owner identity (`1-of-1` root owner):** one hardware device key and one offline recovery key.
   - **Head signer identity (separate `keylog1:` person):** one daily signing key, one backup hardware key, and one offline recovery key.
   The owner recovery key signs root acts about once each year.

3. **Exact root and role project names.**
   Lock these three place names before you create the root bootstrap:
   - Root place: project `xpscapes`, branch `root`.
   - CLI software scope: project `software:xpscapes-cli`, branch `main`.
   - Node registry scope: project `registry:xpscapes`, branch `main`.
   The root project must have no role prefix.

4. **Initial seed node host list.**
   Choose the initial seed node origins built into each app.
   Start with at least two hosts on independent network providers, such as one homelab host and one GCP VM.
   Expand later to three independent providers across at least two jurisdictions.
   Do not count two hosts behind one CDN or proxy account as independent sources.

5. **Trigger to expand from `1-of-1` to `2-of-3`.**
   Set a clear trigger to rotate the root policy from `1-of-1` to `2-of-3`.
   Rotate to `2-of-3` once two trusted co-signers hold FIDO2 hardware keys and separate offline recovery keys.
   Keep the threshold below the owner count so one lost recovery key never locks the root.

> [!NOTE]
> Security limit: an attacker can withhold records from both a reader and the head signer channel.
> That reader then stays on the old authority until the grant ends, which is at most 400 days.

## Hardware key setup

Install these tools on your workstation before you create keys:

- Node.js `24.7` or later.
- Git `2.56.1` or later.
- OpenSSH `10.6` or later with FIDO2 (`libfido2`) support.

Do not use OpenSSH `10.5` for hybrid keys.
The protocol refuses the legacy `ssh-mldsa44-ed25519@openssh.com` key type.

### Owner identity keys

Use a FIDO2 hardware token such as a YubiKey 5C NFC with a PIN set.
Run these commands to create the owner keys:

```sh
ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f ~/.ssh/xpscapes_owner_sk
ssh-keygen -t mldsa44-ed25519 -f ~/.ssh/xpscapes_owner_pq
ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f /offline-storage/xpscapes_owner_recovery_sk
```

Follow these rules for the owner keys:

- Pass `-O verify-required` and `-O application=ssh:xpscapes` on every FIDO2 key.
- Set a strong passphrase on the hybrid `mldsa44-ed25519` key.
- Store the owner recovery key strictly offline.
- Use a second offline hardware token for recovery when possible.
- If you do not have a second token, create an offline Ed25519 key file (`ssh-keygen -t ed25519 -f /offline-storage/xpscapes_owner_recovery`).
- Never reuse a device key as a recovery key.
- Pass only the `.pub` file of the recovery key to `xpscapes init`.

### Head signer identity keys

Create a separate identity for the always-on head signer host.
The head signer must never be an owner of the root policy or of any delegate policy it covers.

Run these commands to create the three head signer keys:

```sh
# Preferred: dedicated hardware token on the always-on host (no touch required; stolen disk cannot sign heads)
ssh-keygen -t ed25519-sk -O no-touch-required -O application=ssh:xpscapes -f ~/.ssh/xpscapes_head_daily_sk

# Fallback if no dedicated hardware token is attached (mode 0600 key file)
ssh-keygen -t ed25519 -f ~/.ssh/xpscapes_head_daily

# On an offline hardware token (backup head signing with touch)
ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f /offline-storage/xpscapes_head_backup_sk

# On offline storage (rotates the head signer key log only)
ssh-keygen -t ed25519 -f /offline-storage/xpscapes_head_recovery
```

Follow these rules for the head signer keys:

- Keep the owner hardware key, the owner recovery key, and the head signer recovery key off the always-on host.
- Prefer the `-O no-touch-required` hardware token so a copied disk or stolen file cannot sign heads.
- If you use the fallback software key file, set mode `0600` on `~/.ssh/xpscapes_head_daily` under a dedicated service user.
- A `scope-head` is a machine freshness signal, so readers accept a head signature without a touch flag.

Run `xpscapes doctor` on your workstation before you start the ceremony.
Check that Node, Git, OpenSSH `10.6+`, and FIDO2 checks pass.

## Root ceremony

Run `xpscapes scope --help` on your installed CLI build before the ceremony to check exact flag names.

### Initialize both identities

Run `xpscapes init` on your workstation for the owner identity:

```sh
xpscapes init \
  --key ~/.ssh/xpscapes_owner_sk \
  --pq ~/.ssh/xpscapes_owner_pq \
  --recovery /offline-storage/xpscapes_owner_recovery_sk.pub
xpscapes init --show
```

Record the owner person ID (`keylog1:<64 hex>`).

Run `xpscapes init` in a separate `XPSCAPES_HOME` directory for the head signer identity:

```sh
XPSCAPES_HOME=~/.xpscapes-head xpscapes init \
  --key ~/.ssh/xpscapes_head_daily \
  --backup /offline-storage/xpscapes_head_backup_sk \
  --recovery /offline-storage/xpscapes_head_recovery.pub \
  --software
XPSCAPES_HOME=~/.xpscapes-head xpscapes init --show
```

Record the head signer person ID (`keylog1:<64 hex>`).
Copy the head signer `identity/keylog.json` to the owner workstation.
Add the head signer as a contact:

```sh
xpscapes contact add head-keylog.json --person keylog1:<head-signer-id> --name head-signer
```

Add the owner `identity/keylog.json` as a contact on the head signer host in the same way.

### Create the root bootstrap record

Run `xpscapes scope root` to create the first root policy and canonical `RootBootstrap` file for `xpscapes` / `root`:

```sh
xpscapes scope root \
  --project xpscapes \
  --branch root \
  --owner keylog1:<owner-id> \
  --threshold 1 \
  --head-signer keylog1:<head-signer-id> \
  --head-threshold 1 \
  --out root-bootstrap.json
```

Check these rules on `root-bootstrap.json`:

- `v` equals `1`, `project` equals `xpscapes`, and `branch` equals `root`.
- `first` has no `id`, no `version`, and no `chain`.
- `first.headSigners` names the head signer identity and shares no person ID with `first.owners`.
- `logs` holds the first key log entry of each owner and each head signer, sorted by person ID.

Record the root policy ID (`policy1:<64 hex>`).
Store a checked copy of the root policy ID on paper or offline media.

### Grant the software and registry scopes

Create one `scope-grant` record for `software:xpscapes-cli` and one for `registry:xpscapes`.
Set each end date within 399 days (the protocol limit is 400 days).

```sh
xpscapes scope grant \
  --root root-bootstrap.json \
  --project software:xpscapes-cli \
  --branch main \
  --delegate-owner keylog1:<owner-id> \
  --delegate-threshold 1 \
  --expires YYYY-MM-DDTHH:MM:SSZ \
  --out grants/software-cli-grant-1.json

xpscapes scope grant \
  --root root-bootstrap.json \
  --project registry:xpscapes \
  --branch main \
  --delegate-owner keylog1:<owner-id> \
  --delegate-threshold 1 \
  --expires YYYY-MM-DDTHH:MM:SSZ \
  --out grants/registry-grant-1.json
```

Check that the head signer does not appear in `delegate.owners` or `rotation.allowedOwners` on either grant.

Approve both grants in one owner key log entry with the offline recovery key:

```sh
xpscapes owners approve \
  grants/software-cli-grant-1.json \
  grants/registry-grant-1.json \
  --with /offline-storage/xpscapes_owner_recovery_sk \
  --dry-run

xpscapes owners approve \
  grants/software-cli-grant-1.json \
  grants/registry-grant-1.json \
  --with /offline-storage/xpscapes_owner_recovery_sk
```

Return the owner recovery key to offline storage right after approval finishes.

### Set `ROOT_BOOTSTRAP` in one reviewed commit

Every app reads one shared constant named `ROOT_BOOTSTRAP` in `packages/protocol`.
While `ROOT_BOOTSTRAP` stays empty, every app answers "no root" for `software:` and `registry:` projects.
No environment variable or runtime flag overrides it.

1. Convert `root-bootstrap.json` into lower-case hexadecimal canonical bytes and verify its policy ID:

   ```sh
   node --input-type=module -e '
     import { readFileSync } from "node:fs";
     import { encodeBootstrap, loadBootstrapHex } from "./packages/protocol/src/modules/release/_domain/scope.ts";
     const boot = JSON.parse(readFileSync("root-bootstrap.json", "utf8"));
     const hex = Buffer.from(encodeBootstrap(boot)).toString("hex");
     const loaded = await loadBootstrapHex(hex);
     console.log("ROOT_BOOTSTRAP =", hex);
     console.log("policyId       =", loaded.pin.first.id);
   '
   ```

2. Check that `policyId` matches the root `policy1:` ID you recorded on paper.
3. Place that lower-case hexadecimal string into `ROOT_BOOTSTRAP` in `packages/protocol/src/modules/release/_domain/scope-records.ts`.
4. Keep this commit focused on `ROOT_BOOTSTRAP` with no unrelated edits.
5. Run `pnpm work:check --all` and merge after review.

### Start the `root-acts` SSH channel and daily `scope-head` job

The head signer needs a direct, private channel for every root act.
Do not rely on public seed nodes alone to deliver grants, revokes, owner changes, or key logs.

1. Create a private SSH-only bare Git repository named `root-acts.git`.
2. Grant SSH access only to the owner workstation and the always-on head signer host.
3. Push `root-bootstrap.json`, `grants/*.json`, future `revokes/*.json`, policy changes, and updated `keylog.json` files to `root-acts.git`.
4. Add a daily cron job or `systemd` timer on the always-on head signer host:
   - Pull the latest `root-acts.git` over SSH.
   - Run `xpscapes scope head` with `~/.ssh/xpscapes_head_daily` to sign a fresh `scope-head`.
   - Keep the head expiry within 29 days (the protocol limit is 30 days) and refresh it daily.
   - Publish the signed head file and any new root records to every seed node.
5. Run the job once by hand.
6. Check that every seed node returns HTTP `200` and serves the new head.

## Reproducible CLI build and signed release

Standard `npm pack` and system `tar` vary across computers.
They depend on directory order, file modification times, owner IDs, umask bits, and gzip header metadata.
XP Scapes ships two deterministic archive tools to eliminate those differences:

- [`tooling/cli/build.ts`](../tooling/cli/build.ts): builds the CLI bundle and player pages as stored-block gzip (`mtime = 0`, OS byte `255`).
  [`apps/site/tools/downloads.mjs`](../apps/site/tools/downloads.mjs) invokes this builder for website downloads.
- [`tooling/cli/tools/pack-reproducible.mjs`](../tooling/cli/tools/pack-reproducible.mjs): zero-dependency deterministic builder, normalizer, and two-environment checker.
  It sorts POSIX paths by UTF-8 bytes and sets `uid = 0`, `gid = 0`, empty `uname`, and empty `gname`.
  It fixes tar `mtime` from `SOURCE_DATE_EPOCH`, Git `HEAD`, or `--epoch 0`.
  It normalizes file modes to `0o755` or `0o644` and refuses symlinks and path traversals.
  Default `--format gzip` writes zeroed gzip header `mtime` bytes `[4..7]` and UNIX OS byte `[9] = 3`.
  Passing `--format stored --epoch 0` matches `tooling/cli/build.ts` byte-for-byte.

### Independent two-computer SHA-256 check

Build the CLI from the exact same Git commit on two independent computers (Computer A and Computer B).

1. Run the local two-directory check first:

   ```sh
   node tooling/cli/tools/pack-reproducible.mjs --verify
   node tooling/cli/tools/pack-reproducible.mjs --verify --format stored --epoch 0
   ```

2. Build the release files on Computer A and Computer B from the tagged release commit:

   ```sh
   # Exact byte-for-byte match with apps/site/tools/downloads.mjs
   pnpm --dir tooling/cli run pack:reproducible --out ../downloads --format stored --epoch 0

   # Compact UNIX gzip mode pinned to the commit timestamp
   SOURCE_DATE_EPOCH=$(git log -1 --format=%ct) \
     pnpm --dir tooling/cli run pack:reproducible --out ../downloads
   ```

3. Compare `../downloads/xpscapes-cli-<version>.tgz.sha256` between Computer A and Computer B through a separate channel.
4. Stop and find the cause if any single hex digit differs.

### Sign the `software:xpscapes-cli` release

Publish the signed release under `software:xpscapes-cli` on branch `main` after both computers match:

1. Generate `statements/software.json` in the `software:xpscapes-cli` repository directly from the verified tarball:

   ```sh
   node apps/node/deploy/prepare-statements.mjs \
     --software \
     --tarball ../downloads/xpscapes-cli-0.3.0.tgz \
     --version 0.3.0 \
     --sequence 0 \
     --out statements/software.json
   ```

   Check that `statements/software.json` matches this canonical form:

   ```json
   {
     "v": 1,
     "kind": "software-release",
     "sequence": 0,
     "product": "xpscapes-cli",
     "version": "0.3.0",
     "issued": "2026-12-20T00:00:00.000Z",
     "artifacts": [
       {
         "id": "cli",
         "platform": "node",
         "filename": "xpscapes-cli-0.3.0.tgz",
         "sha256": "sha256:<64-hex-digits>",
         "bytes": 1611919
       }
     ]
   }
   ```

2. Commit `statements/software.json` to `main`.
3. Sign, check locally, and publish to every seed node:

   ```sh
   xpscapes sign
   xpscapes verify releases/<description>.scape --proof releases/<proof>.proof.json --source . --accept
   xpscapes publish releases/<description>.scape --proof releases/<proof>.proof.json --node https://homelab.node.example.com
   xpscapes publish releases/<description>.scape --proof releases/<proof>.proof.json --node https://gcp.node.example.com
   ```

### Offline check with `/verify.html`

`/verify.html` is a single HTML file with `connect-src 'none'` and built-in ML-DSA-44 checks.
Test every release on a clean or offline computer:

1. Open the saved `verify.html` file in a browser with no network connection.
2. Select `xpscapes-cli-<version>.tgz` under **CLI archive (.tgz)**.
3. Select **Owner signatures**.
4. Load the signed `.scape` description package, the `.proof.json` file, and a current trust `.json` file.
5. Enter the independently checked first policy ID (`policy1:...`) and click **Check owner signatures**.
6. Optional: run the displayed `git archive` command to create `source.tar`.
7. Load `source.tar` under **Compare the source files** and check that the signed `tree1:` digest matches.

## Independent seed node deployment and Node Registry publication

Deploy at least two seed nodes on independent network providers before you publish the Node Registry.

### Mount external read-only `roots.json` outside `/data`

Each node loads pinned root bootstraps once at startup from `XPS_NODE_ROOTS`.
No HTTP request can modify or add a pinned root.

1. Build `/etc/xpscapes/roots.json` from `root-bootstrap.json` using [`prepare-statements.mjs`](../apps/node/deploy/prepare-statements.mjs):

   ```sh
   node apps/node/deploy/prepare-statements.mjs \
     --roots root-bootstrap.json \
     --out roots.json
   ```

   The file wraps 1 to 16 `RootBootstrap` objects in `{ "v": 1, "roots": [...] }` sorted in strictly ascending `first.id` order:

   ```json
   {
     "v": 1,
     "roots": [
       {
         "v": 1,
         "project": "xpscapes",
         "branch": "root",
         "first": { "...": "first root policy content" },
         "logs": [{ "bytes": "...", "signatures": ["..."] }]
       }
     ]
   }
   ```

2. Install `roots.json` at `/etc/xpscapes/roots.json` on each node host with mode `0444`, owned by `root`.
3. Pass [`apps/node/deploy/docker-compose.roots.yml`](../apps/node/deploy/docker-compose.roots.yml) alongside your base compose file.
   It mounts `${XPS_NODE_ROOTS_HOST_PATH:-/etc/xpscapes/roots.json}` read-only at `/etc/xpscapes/roots.json:ro` and sets `XPS_NODE_ROOTS=/etc/xpscapes/roots.json`.
4. Keep both `/etc/xpscapes/roots.json` and `/keys/node-key.pem` strictly outside `/data`.
   The node refuses to start if either path or symlink resolves inside `/data`.

### Node 1: Homelab Docker with Cloudflare Tunnel

1. Create a Cloudflare Tunnel in Cloudflare Zero Trust pointing `https://homelab.node.example.com` to `http://xpscapes-node:4180`.
2. Layer [`apps/node/deploy/docker-compose.roots.yml`](../apps/node/deploy/docker-compose.roots.yml) onto [`docker-compose.homelab.yml`](../apps/node/deploy/docker-compose.homelab.yml) so `/etc/xpscapes/roots.json` mounts read-only outside `/data`.
3. Keep `XPS_NODE_TRUST_PROXY=cloudflare` and never expose port `4180` directly to the internet.
4. Start the node with `XPS_NODE_OPERATOR` set on first launch:

   ```sh
   XPS_NODE_ORIGIN=https://homelab.node.example.com \
   XPS_NODE_OPERATOR=keylog1:<owner-id> \
   XPS_NODE_PEERS="https://gcp.node.example.com" \
   CLOUDFLARE_TUNNEL_TOKEN="<tunnel-token>" \
   docker compose \
     -f apps/node/deploy/docker-compose.homelab.yml \
     -f apps/node/deploy/docker-compose.roots.yml \
     up -d --build
   ```

5. Check health, capabilities, and live Ed25519 challenge signing:

   ```sh
   node apps/node/deploy/verify-live-node.mjs https://homelab.node.example.com
   ```

6. Record the printed `nodekey1:<64 hex>` ID.
7. Publish your hardware-signed `xpscapes-node-operator@1` statement to `POST /api/v1/operator`.

### Node 2: GCP Compute Engine VM with Caddy TLS

1. Create a Debian or Ubuntu VM (for example `e2-small`) with a persistent disk.
2. Open TCP ports `80` and `443` and keep port `4180` closed on the VM firewall.
3. Point an `A` DNS record (`gcp.node.example.com`) to the VM IP address.
4. Layer [`apps/node/deploy/docker-compose.roots.yml`](../apps/node/deploy/docker-compose.roots.yml) onto [`docker-compose.gcp.yml`](../apps/node/deploy/docker-compose.gcp.yml) so `/etc/xpscapes/roots.json` mounts read-only outside `/data`.
5. Keep `XPS_NODE_TRUST_PROXY=forwarded` behind Caddy.
   Never enable `XPS_NODE_TRUST_PROXY` when port `4180` accepts direct internet traffic.
6. Start the node:

   ```sh
   XPS_NODE_DOMAIN=gcp.node.example.com \
   XPS_NODE_ORIGIN=https://gcp.node.example.com \
   XPS_NODE_OPERATOR=keylog1:<owner-id> \
   XPS_NODE_PEERS="https://homelab.node.example.com" \
   docker compose \
     -f apps/node/deploy/docker-compose.gcp.yml \
     -f apps/node/deploy/docker-compose.roots.yml \
     up -d --build
   ```

7. Check liveness and record the GCP node `nodekey1:<64 hex>` ID:

   ```sh
   node apps/node/deploy/verify-live-node.mjs https://gcp.node.example.com
   ```

8. Publish your hardware-signed `xpscapes-node-operator@1` statement to `POST /api/v1/operator`.

### Publish the signed Node Registry (`registry:xpscapes` / `main`)

1. Probe both live seed nodes and generate `statements/nodes.json` in the `registry:xpscapes` repository.
   [`prepare-statements.mjs`](../apps/node/deploy/prepare-statements.mjs) checks `/api/v1/health`, runs a live Ed25519 `/api/v1/challenge`, reads `/api/v1/operator`, requires at least two distinct `nodeKey`s, and enforces the 180-day expiry limit:

   ```sh
   node apps/node/deploy/prepare-statements.mjs \
     --registry \
     --node https://homelab.node.example.com \
     --node https://gcp.node.example.com \
     --sequence 0 \
     --ttl-days 180 \
     --out statements/nodes.json
   ```

   Check that `statements/nodes.json` matches `sequence` and keeps `expires` within 180 days of `issued`:

   ```json
   {
     "v": 1,
     "kind": "node-registry",
     "sequence": 0,
     "issued": "2026-12-20T00:00:00.000Z",
     "expires": "2027-06-15T00:00:00.000Z",
     "nodes": [
       {
         "nodeKey": "nodekey1:<homelab-node-key-hex>",
         "originHint": "https://homelab.node.example.com",
         "operator": "keylog1:<owner-id>",
         "operatorStatement": "stmt1:<homelab-operator-stmt-hex>",
         "roles": ["seed", "git", "releases", "expressions", "vault", "mirror"],
         "region": "eu-homelab",
         "since": "2026-12-20T00:00:00.000Z",
         "expires": "2027-06-15T00:00:00.000Z"
       },
       {
         "nodeKey": "nodekey1:<gcp-node-key-hex>",
         "originHint": "https://gcp.node.example.com",
         "operator": "keylog1:<owner-id>",
         "operatorStatement": "stmt1:<gcp-operator-stmt-hex>",
         "roles": ["seed", "git", "releases", "expressions", "vault", "mirror"],
         "region": "europe-west4",
         "since": "2026-12-20T00:00:00.000Z",
         "expires": "2027-06-15T00:00:00.000Z"
       }
     ]
   }
   ```

2. Commit `statements/nodes.json` to `main`.
3. Sign, check locally, and publish to both seed nodes:

   ```sh
   xpscapes sign
   xpscapes verify releases/<registry>.scape --proof releases/<registry>.proof.json --source . --accept
   xpscapes publish releases/<registry>.scape --proof releases/<registry>.proof.json --node https://homelab.node.example.com
   xpscapes publish releases/<registry>.scape --proof releases/<registry>.proof.json --node https://gcp.node.example.com
   ```

4. Publish a filled-in copy of [`HOSTING_POLICY.md`](../apps/node/deploy/HOSTING_POLICY.md) with your operator contact and retention window.
5. Set a reminder to renew `statements/nodes.json` at least 30 days before `expires`.
   Past `expires` or the scope deadline, apps stop and prompt the user instead of trusting a stale list.

### Mirror `main` first, then Scapes

1. Mirror the `main` repository first with manual hardware-signed pushes at official releases or scheduled peer pulls:

   ```sh
   node apps/node/src/tools/mirror-peer.ts \
     --peer https://homelab.node.example.com \
     --all \
     --interval 300 \
     --data /data
   ```

2. Never put a signing key in GitHub Actions or any CI runner.
3. Mirror published Scape branches only after `main` mirroring passes checks on both seed nodes.
4. Optional: publish a read-only static edge copy of `mirrors/`, `releases/`, `expressions/`, and `vault/` to Cloudflare R2 with [`sync-r2-mirror.mjs`](../apps/node/deploy/sync-r2-mirror.mjs):

   ```sh
   # Dry-run first (default) to inspect the upload plan and write mirror-manifest.json
   node apps/node/deploy/sync-r2-mirror.mjs --data /path/to/data --manifest ./mirror-manifest.json

   # Upload to R2 via Wrangler (or --tool rclone --remote <name>)
   node apps/node/deploy/sync-r2-mirror.mjs --data /path/to/data --bucket xpscapes-mirror --execute
   ```

### Failover and backup drill

Run the automated two-node failover and offline verification drill first in your checkout:

```sh
pnpm --dir apps/node exec vitest run src/seed-failover.test.ts src/deploy-tools.test.ts
```

Then run this live drill before you announce the seed nodes:

1. Publish a test release to Node 1.
2. Wait one mirror cycle (`XPS_NODE_MIRROR_INTERVAL_SEC`) and check that Node 2 pulled and checked every signature.
3. Stop Node 1 (`docker compose -f apps/node/deploy/docker-compose.homelab.yml stop xpscapes-node`).
4. Check that Explorer, Vault, and `xpscapes` load the signed registry, the latest `scope-head`, and the release from Node 2.
5. Start Node 1 again and run `node apps/node/deploy/verify-live-node.mjs https://homelab.node.example.com`.
6. Run a backup and restore check on `/data` only:

   ```sh
   node apps/node/src/tools/backup.ts create /path/to/data /path/to/backup
   node apps/node/src/tools/backup.ts verify /path/to/backup
   node apps/node/src/tools/backup.ts restore /path/to/backup /path/to/restored-data
   ```

7. Check that `/keys/node-key.pem` and `/etc/xpscapes/roots.json` are absent from `/path/to/backup`.
8. Store an encrypted offline copy of `/keys/node-key.pem` separately from `/data` backups.
