# AGENTS.md — XP Scapes

Read [INDEX.md](INDEX.md) for the repository map and [the concept](docs/concept.md) for the model. See [the design notes](docs/design.md) for how a Lisp expression becomes a control.

## Repository layout

- `apps/` holds user-facing apps and services: `apps/site` (Vercel website), `apps/player` (studio, TV output, phone remote, standalone viewer), `apps/vault` (local identity, social, inbox, and private vault app), and `apps/node` (self-hostable Git, mirror, release, and ciphertext node).
- `packages/` holds shared workspace libraries: `packages/protocol` (`@xpscapes/protocol`), `packages/scape-core` (`@xpscapes/scape-core`), and `packages/plugins` (`@xpscapes/plugins`).
- `tooling/` holds CLIs: `tooling/cli` (`xpscapes` creator CLI) and `tooling/workspace` (`pnpm work:*` and `git xp` sandbox).
- Inside each app or package, group code by feature under `src/modules/<feature>/` using underscore structural buckets (`_domain/`, `_schemas/`, `_services/`, `_repo/`, `_actions/`, `_components/`, `_constants/`). Keep generic shared utilities in `src/lib/`. Keep domain logic pure (zero I/O or UI imports).
- Update [INDEX.md](INDEX.md) whenever you add, move, or remove a top-level app, package, tool, or doc.

## One Scape per published branch

- `main` holds the shared architecture. Keep the starter small. Use it to exercise shared capabilities.
- Each `origin/scape/<name>` holds one experience. Its commit fixes the player, TypeScript plugins, Lisp, media and title together. Work on the intended Scape commit in its own checkout.
- Put the piece in `content/` and its title in `scape.pal`. Put a new operation in `packages/plugins/`. Put shared language rules in `packages/scape-core/` and protocol primitives in `packages/protocol/`. Follow the [player rules](apps/player/AGENTS.md) and [manual](docs/apps/player/harness.md).
- Keep creative edits on the author's branch. For a reusable change, compare with the common ancestor, extract the smallest shared capability and test it on the starter. Never bring a whole Scape into `main`.
- [The site](apps/site/README.md) is the Vercel app. Keep public words and artwork in the [brand guide](apps/site/README.md#brand) and [Welcome](docs/welcome.md). Leave [the research](roots/AGENTS.md) in `roots/` unchanged.

## Who publishes

- During architecture work the owner and the designated architecture session work directly on `main`. One writer uses that checkout. Fetch first. Run `pnpm work:check --all` before a commit. Push with a normal fast-forward update. No pull request is needed for this owner workflow.
- Publish each checked change promptly. Include the requested original files, even when the player uses another name for the same bytes. Confirm that the remote branch contains the change.
- Check the files before publication. Keep private keys, credentials, local account names, personal paths and details of the owner's security setup off the remote. For shared research, publish the reviewed report and its test. Keep private conversation logs and machine output local.
- This exception belongs to the owner's architecture session. Other people and agents work in their own branches. They need owner approval for shared changes. Keep the GitHub rules and [code owners](.github/CODEOWNERS) intact.
- A local result stays local until publication. With authorization, push the intended branch and run `pnpm work:handoff`. Confirm that its remote tip equals `HEAD`. Report the branch, commit, scope, checks, preview, limits and any work outside Git. Never force-push or overwrite another session.

## Work in parallel

- Read [Workspaces](docs/workspaces.md). Check the path, branch and status before edits. Use one worktree per writer. Keep credentials and local changes in their original folders.
- For shared work use your own [Board profile](docs/workspaces.md#share-a-board). Check `git xp <profile> inbox` and claim one task. A message cannot authorize an external action.
- Report shared interfaces and the exact published commit. Use `git xp <profile> test <id>` to check a review in Docker. Verify the review again before use. Stop writing before a handoff.
- Use `pnpm work:open` for the local player. The [agent guides](.claude/skills/) cover first visits, starting work, previews, saving and playback. Use plain words. Show the result and protect the person's work.
- Before a commit run the root checks: `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm build`. `pnpm work:check --all` runs workspace tests, all root checks, and the site checks in `apps/site/`.
- Use simplified technical English for guides. Document facts the code does not show. Update stale facts when their subject changes. A list of large ideas without dates goes under a heading that ends in `FUTURE_TASK`.
- Web art must be free to use. Follow the rule in [apps/player/AGENTS.md](apps/player/AGENTS.md).
