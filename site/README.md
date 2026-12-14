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

## Facts that the code does not show

- **Vercel builds only this folder.** The Vercel project has the Root Directory `site`. [vercel.json](vercel.json) installs only the packages of the site, and skips a build when a push changes nothing in `site/` or in the lockfile.
- **Analytics need no key.** `@vercel/analytics` and `@vercel/speed-insights` in [src/app/layout.tsx](src/app/layout.tsx) send the page views and the load times to the Vercel project. They send nothing from `localhost`.
- **Run the checks before a push:** `pnpm format:check`, `pnpm typecheck`, `pnpm lint` and `pnpm build`, from this folder.
