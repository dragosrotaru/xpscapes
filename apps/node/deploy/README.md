# Deploy an XP Scapes Seed Node (`xpscapes-node@1`)

Use these templates to run an `xpscapes-node@1` server on a homelab (with Cloudflare Tunnel) or on a single GCP Compute Engine VM (with Caddy automatic HTTPS).

Read [HOSTING_POLICY.md](HOSTING_POLICY.md) before you mirror other people's repositories.

## Security Rules

- Keep `/keys/node-key.pem` outside `/data` so data backups never contain the node private key.
- Set `XPS_NODE_ORIGIN` to your exact public `https://` origin.
- Never place your personal hardware signing key or recovery key on a server.

---

## Option 1 · Homelab with Cloudflare Tunnel (No Open Router Ports)

1. Create a Cloudflare Tunnel in the Cloudflare Zero Trust dashboard and point your hostname (for example `https://homelab.node.example.com`) to `http://xpscapes-node:4180`.
2. Copy the tunnel token into `CLOUDFLARE_TUNNEL_TOKEN`.
3. Run from the repository root:

```bash
XPS_NODE_ORIGIN=https://homelab.node.example.com \
CLOUDFLARE_TUNNEL_TOKEN="<your-tunnel-token>" \
XPS_NODE_PEERS="https://gcp.node.example.com" \
docker compose -f apps/node/deploy/docker-compose.homelab.yml up -d --build
```

4. Check the node key and health:

```bash
curl https://homelab.node.example.com/api/v1/health
```

---

## Option 2 · Single GCP Compute Engine VM with Automatic HTTPS (Caddy)

1. Create a small Debian or Ubuntu VM (for example `e2-small`) with a persistent disk and open TCP ports `80` and `443`.
2. Point an `A` DNS record (for example `gcp.node.example.com`) to the VM IP address.
3. Install Docker and Docker Compose on the VM, clone the repository, and run:

```bash
XPS_NODE_DOMAIN=gcp.node.example.com \
XPS_NODE_ORIGIN=https://gcp.node.example.com \
XPS_NODE_PEERS="https://homelab.node.example.com" \
docker compose -f apps/node/deploy/docker-compose.gcp.yml up -d --build
```

Caddy obtains and renews TLS certificates automatically and allows package uploads up to `256 MiB`.

---

## Using Cloudflare CDN and R2 Safely

- **CDN Caching:** Cache `GET /api/v1/repos/*/scapes/*`, `GET /api/v1/repos/*/proofs/*`, `GET /api/v1/vault/*`, and `GET /mirrors/*` (immutable content-addressed files). Keep `GET /api/v1/expressions*` and `GET /api/v1/catalog` short-lived (`max-age=15..30`). Bypass cache on `/git/*`, `POST`, and `PUT`.
- **Read-Only R2 Edge Mirror:** Standard Cloudflare Workers cannot execute the `git` binary for smart-HTTP pushes, so keep full Git writes on your homelab or GCP container. You can still sync static `mirrors/`, `releases/`, `expressions/`, and `vault/` blobs to Cloudflare R2 to serve read-only downloads globally at low cost.

## Backups and Restore

Back up only `/data` (never `/keys`):

```bash
node apps/node/src/tools/backup.ts create --data /path/to/data --out /path/to/backup
node apps/node/src/tools/backup.ts verify --backup /path/to/backup
```
