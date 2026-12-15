---
name: start-work
description: Get the newest files and make a safe place for a new change, before any edit. Use when a person wants to begin a change to the brand bible, the site, a Scape or a doc, or says "let's work on" something.
---

# Start work

Do these steps before the first edit. Do not show the commands. At the end, tell the person in one line that they are ready and that the public site does not change until the owner approves.

## 1. Look for work that is not saved

Run `git status --short` and `git branch --show-current`.

- **Changes are present.** Do not discard them. Ask the person: continue that work, or save it first (skill `save-work`).
- **The branch is not `main` and has no changes.** Look for its pull request: `gh pr list --head <branch> --state all`. If it is open and this is the same work, continue on this branch and go to step 3. If it is merged or closed, go on to step 2.

## 2. Get the newest files and make a branch

```bash
git fetch origin
git switch -c <room>/<short-name> origin/main
```

- `<room>` is `brand`, `site`, `scape` or `docs`.
- `<short-name>` is two or three words with hyphens, for example `site/home-page-words`.
- If the person has an open pull request for the same work (`gh pr list --author @me --state open`), switch to its branch instead of a new one.

## 3. Make the packages current

Run `pnpm install` from the top folder when `node_modules` is absent or when `pnpm-lock.yaml` changed in step 2.

## 4. Read the room

Read the guide of the room before you change it.

| Room | Read |
| --- | --- |
| `xp-scapes-source/` | Its `README.md`, and [BRAND.md](../../../xp-scapes-source/BRAND.md) |
| `site/` | [site/README.md](../../../site/README.md) |
| `harness/` | [harness/AGENTS.md](../../../harness/AGENTS.md) |

Then open the work for the person with the skill `show-me`, so that they see each change.
