# XP Scapes website

Use the root publishing rules. The site runs its own checks from this folder. Run `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`.

Explorer reads Scape packages with the shared core. Keep local files and prompts on the device unless the person chooses to share them. Keep the same review step for edits made by hand and suggestions from an AI.

Mirage is the Scape on the homepage. Its story format and limits belong to that example. Use the shared package format when you describe what any Scape can contain.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
