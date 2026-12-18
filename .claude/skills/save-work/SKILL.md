---
name: save-work
description: Save an approved edit and verify its published commit when sharing is authorized.
---

# Save work

Check the path, branch, status and diff. Include new files in the active Scape's `content/` folder (`examples/first-light/content/` on `main`, or `content/` on a root-layout Scape branch) when intended. Keep credentials and unrelated work out. Run `pnpm work:check` for the player or `pnpm work:check --all` for the whole project. Stop on a failed check and explain it.

Stage the intended files and commit on the author's branch. Follow the [publication rules](../../../AGENTS.md#who-publishes). Only the owner and designated architecture session publish directly to `main`. A routine save requires no new pull request.

With permission, push the named branch and use `pnpm work:handoff`. Say what was saved, where it is, how to play it and what still lives only on this computer.
