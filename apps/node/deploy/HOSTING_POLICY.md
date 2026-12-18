# Seed Node Hosting, Retention, and Complaint Policy (Template)

Fill in your operator contact details and publish this policy before your node mirrors repositories from other people.

## 1. Operator Identity

- **Operator Person ID:** `keylog1:<replace-with-operator-person-id>`
- **Node Key ID:** `nodekey1:<replace-with-node-key-id>`
- **Signed Operator Statement:** `GET /api/v1/operator`
- **Jurisdiction / Region:** `<replace-with-region>`
- **Abuse / Legal Contact:** `<replace-with-contact-email-or-address>`

## 2. What This Node Hosts

- Official project repositories mirrored from approved peers (`main` and published Scapes).
- Repositories created by identities that meet this node's hardware-key requirement (`requireHardware: true`) or hold a signed hosting grant (`xpscapes-host-grant@1`).
- Encrypted vault blobs (`cipher1:` and `env1:`) uploaded under a valid signed `xpscapes-vault-put@1` record. This node cannot decrypt vault blobs and never sees their plaintext.

## 3. Storage Limits and Retention

- Maximum single release package or Git push: `256 MiB`.
- Maximum single encrypted vault blob: `64 MiB`.
- Public releases and Git mirrors stay online while the repository remains within node disk capacity and policy.
- This node does not guarantee eternal storage. Creators must keep local copies and mirror onto at least two independent nodes or friends' nodes.

## 4. Privacy and Logs

- This node collects no user accounts, cookies, analytics, or attention telemetry.
- Write rate limits operate in memory only and discard IP counters after the rate window expires.
- Standard reverse-proxy logs rotate and delete within `<replace-with-days, e.g. 7>` days.

## 5. Complaints and Removals

- A node operator can remove a repository, release, or blob from this node to comply with applicable law or local hosting rules.
- Removing data from this node stops future distribution from this host. It cannot change or delete copies held on other nodes or devices.
- Send written complaints with the exact repository name, release ID, or blob ID to the operator contact above.
