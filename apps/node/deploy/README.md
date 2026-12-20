# Deploy an XP Scapes Seed Node (`xpscapes-node@1`)

Use these templates to run an `xpscapes-node@1` server on a homelab (with Cloudflare Tunnel) or on a single GCP Compute Engine VM (with Caddy automatic HTTPS).

Read [HOSTING_POLICY.md](HOSTING_POLICY.md) before you mirror other people's repositories.

## Security Rules

- Keep `/keys/node-key.pem` outside `/data` so data backups never contain the node private key. If `/data/operator/statement.json` already exists and `/keys/node-key.pem` is missing, the node refuses to start instead of generating an unnoticed replacement key; keep an encrypted offline backup of `/keys/node-key.pem` or rotate explicitly via a signed `replaces` operator statement.
- **Pinned Roots (`XPS_NODE_ROOTS`):** To serve role projects (`software:<name>` and `registry:<name>`), mount your signed `roots.json` file read-only outside `/data` (for example `/etc/xpscapes/roots.json:/etc/xpscapes/roots.json:ro`) and set `XPS_NODE_ROOTS=/etc/xpscapes/roots.json`. The node refuses to start if `XPS_NODE_ROOTS` lies inside `/data`, and it never pins a root from an HTTP request.
- Set `XPS_NODE_ORIGIN` to your exact public `https://` origin.
- Set `XPS_NODE_OPERATOR=keylog1:<your-person-id>` on first launch so a stranger cannot claim `POST /api/v1/operator` before you do (`HG-1`).
- Never place your personal hardware signing key or recovery key on a server.
- For private friend hosting (homelab), set `XPS_NODE_REQUIRE_GRANTS=1` and issue offline hardware-signed Friend Hosting Grants (`xpscapes-host-grant@1`, simulation defaults: `512 MiB`, `16 repos`, `90 days`, `14-day` read-only grace).
- **Per-IP Rate Limiting Behind Proxies:** `XPS_NODE_TRUST_PROXY` defaults to `none` (ignores forwarded headers). The compose templates set `forwarded` behind Caddy (uses the rightmost `X-Forwarded-For` entry) and `cloudflare` behind Cloudflare Tunnel (uses `CF-Connecting-IP`). Never enable `XPS_NODE_TRUST_PROXY` if port `4180` is reachable directly from the internet.
- **Provider Independence for `K = 3` Quorum:** Do not place two seed nodes behind the same Cloudflare proxy/CDN account when counting them as independent `K = 3` sources. Keep the GCP node direct behind Caddy TLS (Option 2) while the homelab uses Cloudflare Tunnel (Option 1).

---

## Option 1 · Homelab with Cloudflare Tunnel (No Open Router Ports)

1. Create a Cloudflare Tunnel in the Cloudflare Zero Trust dashboard and point your hostname (for example `https://homelab.node.example.com`) to `http://xpscapes-node:4180`.
2. Copy the tunnel token into `CLOUDFLARE_TUNNEL_TOKEN`.
3. Run from the repository root:

```bash
XPS_NODE_ORIGIN=https://homelab.node.example.com \
XPS_NODE_OPERATOR=keylog1:<your-person-id> \
CLOUDFLARE_TUNNEL_TOKEN="<your-tunnel-token>" \
XPS_NODE_PEERS="https://gcp.node.example.com" \
docker compose -f apps/node/deploy/docker-compose.homelab.yml up -d --build
```

4. Verify `/api/v1/health`, live Ed25519 `nodeKey` challenge, operator status, and tombstones:

```bash
node apps/node/deploy/verify-live-node.mjs https://homelab.node.example.com
```

---

## Option 2 · Single GCP Compute Engine VM with Automatic HTTPS (Caddy)

1. Create a small Debian or Ubuntu VM (for example `e2-small`) with a persistent disk and open TCP ports `80` and `443`.
2. Point an `A` DNS record (for example `gcp.node.example.com`) to the VM IP address.
3. Install Docker and Docker Compose on the VM, clone the repository, and run:

```bash
XPS_NODE_DOMAIN=gcp.node.example.com \
XPS_NODE_ORIGIN=https://gcp.node.example.com \
XPS_NODE_OPERATOR=keylog1:<your-person-id> \
XPS_NODE_PEERS="https://homelab.node.example.com" \
docker compose -f apps/node/deploy/docker-compose.gcp.yml up -d --build
```

4. Verify `/api/v1/health`, live Ed25519 `nodeKey` challenge, operator status, and tombstones:

```bash
node apps/node/deploy/verify-live-node.mjs https://gcp.node.example.com
```

Caddy obtains and renews TLS certificates automatically and allows package uploads up to `256 MiB`.

---

## Using Cloudflare CDN and R2 Safely

- **CDN Caching:** Cache `GET /api/v1/repos/*/scapes/*`, `GET /api/v1/repos/*/proofs/*`, `GET /api/v1/vault/*`, and `GET /mirrors/*` (immutable content-addressed files). Keep `GET /api/v1/expressions*` and `GET /api/v1/catalog` short-lived (`max-age=15..30`). Bypass cache on `/git/*`, `POST`, and `PUT`.
- **Read-Only R2 Edge Mirror:** Standard Cloudflare Workers cannot execute the `git` binary for smart-HTTP pushes, so keep full Git writes on your homelab or GCP container. You can still sync static `mirrors/`, `releases/`, `expressions/`, and `vault/` blobs to Cloudflare R2 to serve read-only downloads globally at low cost.

## Backups and Restore

Back up only `/data` (never `/keys`):

```bash
node apps/node/src/tools/backup.ts create /path/to/data /path/to/backup
node apps/node/src/tools/backup.ts verify /path/to/backup
node apps/node/src/tools/backup.ts restore /path/to/backup /path/to/restored-data
```
