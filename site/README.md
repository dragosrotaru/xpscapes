# The site

The public website of XP Scapes: a Next.js app, hosted on Vercel.

## Run

```bash
pnpm install
pnpm --dir site dev
```

Open `http://localhost:3000`.

## How a change goes live

1. Make a branch and push it. Vercel builds a preview of each branch and puts its address on the pull request.
2. Merge the pull request into `main`. Vercel then builds the public site.

The branch `main` is protected: each change goes through a pull request.

## Hosting

| Part          | Where                                                                                                                                           | What                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Site          | Vercel, project `xpscapes`                                                                                                                      | Builds the folder `site/` of the branch `main`. Each other branch gets a preview.                        |
| Main domain   | `xpscapes.com`                                                                                                                                  | The public address of the site                                                                           |
| Other domains | `www.xpscapes.com`, and `xpscapes.net`, `.ca`, `.ai`, `.io`, `.org`, `.art`, `.live`, `.online`, `.space`, `.tech`, `.xyz`, each with its `www` | Vercel sends each one to `xpscapes.com` with a permanent redirect (308)                                  |
| DNS           | Cloudflare, one zone for each of the 12 domains (free plan)                                                                                     | `A` record of the domain: `216.150.1.1`. `CNAME` record of `www`: `f12f8f6266859d85.vercel-dns-016.com`. |
| Registrar     | Namecheap                                                                                                                                       | Each domain uses the Cloudflare nameservers `may.ns.cloudflare.com` and `stan.ns.cloudflare.com`         |
| Analytics     | Vercel                                                                                                                                          | Web Analytics and Speed Insights are on for the project                                                  |

- **The Cloudflare proxy must stay off for the two Vercel records** ("DNS only", the grey cloud). With the proxy on, Vercel cannot make or renew the certificate of the domain.
- **A new domain needs three steps:** add it to the Vercel project, add its zone with the two records in Cloudflare, and set the Cloudflare nameservers at the registrar.
- **Each Cloudflare zone also holds the mail records that Namecheap made** (5 `MX` records and 1 `TXT` record for mail forwarding). No mail forwarding is set up.

## Facts that the code does not show

- **Vercel builds only this folder.** The Vercel project has the Root Directory `site`. [vercel.json](vercel.json) installs only the packages of the site, and skips a build when a push changes nothing in `site/` or in the lockfile.
- **Analytics need no key.** `@vercel/analytics` and `@vercel/speed-insights` in [src/app/layout.tsx](src/app/layout.tsx) send the page views and the load times to the Vercel project. They send nothing from `localhost`.
- **Run the checks before a push:** `pnpm format:check`, `pnpm typecheck`, `pnpm lint` and `pnpm build`, from this folder.
