# Seed Node Hosting, Retention, and Complaint Policy (Template)

Fill in your operator contact details and publish this policy before your node mirrors repositories from other people.

## 1. Operator Identity

- **Operator Person ID:** `keylog1:<replace-with-operator-person-id>` (pinned via `XPS_NODE_OPERATOR` and external `/keys` anti-rollback pins)
- **Node Key ID:** `nodekey1:<replace-with-node-key-id>` (stored strictly outside `/data` in `/keys`)
- **Signed Operator Statement:** `GET /api/v1/operator`
- **Signed Tombstone Log:** `GET /api/v1/tombstones`
- **Jurisdiction / Region:** `<replace-with-region>`
- **Abuse / Legal Contact:** `<replace-with-contact-email-or-address>`

## 2. What This Node Hosts

- Official project repositories mirrored from approved peers (`main` and published Scapes).
- Repositories created by identities that meet this node's hardware-key requirement (`requireHardware: true`) and, when `XPS_NODE_REQUIRE_GRANTS=1`, hold an active operator-signed Friend Hosting Grant (`xpscapes-host-grant@1`).
- Signed Curated Venue feeds (`xpscapes-venue@1`) and encrypted vault blobs (`cipher1:` and `env1:`) uploaded under a valid signed `xpscapes-vault-put@1` record. This node cannot decrypt vault blobs and never sees their plaintext.

## 3. Storage Limits, Grants, and Retention

- Maximum single release package or Git push: `256 MiB` (Git packs stay packed with `transfer.unpackLimit=1` and physical disk size is checked inside `pre-receive`).
- Maximum single encrypted vault blob: `64 MiB` (multi-owner blobs charge each uploading guest's quota independently).
- Default Friend Hosting Grant (`xpscapes-host-grant@1`): `512 MiB` total quota (Git repos + mirrors + releases + vault blobs), `16` repositories, `90`-day TTL, and `14`-day read-only grace window after expiry (existing `GET` reads stay online during grace; writes pause until renewed).
- Grant revocation (`maxBytes: 0, maxRepos: 0`) and anti-rollback high-water marks are pinned in `/keys` outside `/data`, so restoring an older `/data` backup never re-enables a revoked grant.
- This node does not guarantee eternal storage. Creators must keep local copies and mirror onto at least two independent nodes or friends' nodes (`R = 3`).

## 4. Privacy and Logs

- This node collects no user accounts, cookies, analytics, or attention telemetry.
- Write rate limits operate in memory only and discard IP counters after the rate window expires.
- Standard reverse-proxy logs rotate and delete within `<replace-with-days, e.g. 7>` days.

## 5. Complaints and Operator-Signed Removals

- A node operator can remove a repository, release, venue, or vault blob from this node to comply with applicable law or local hosting rules by posting a hardware-signed tombstone (`xpscapes-node-tombstone@1`) to `POST /api/v1/tombstones`.
- Tombstones are stored outside `/data` in `/keys` and published transparently at `GET /api/v1/tombstones`. Tombstoned items return `410 Gone`, are deleted from local disk immediately, and cannot be resurrected by backup restore, re-upload, or peer federation.
- Removing data from this node stops future distribution from this host. It cannot change or delete copies held on other nodes or devices.
- Send written complaints with the exact repository name, release ID, venue ID, or blob ID to the operator contact above.
