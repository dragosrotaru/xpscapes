---
name: start-work
description: Give each writer a separate checkout of the right Scape or project.
---

# Start work

Check the path, branch, `git status --short --branch` and `pnpm work:list`. Leave live or unsaved work in place. Use the [branch guide](../../../docs/workspaces.md) and fetch origin before choosing a published version.

Use `pnpm work:scape <name>` for an existing piece. For a new one use a new name and select a starting point with `--from`. Give it a title in `scape.pal` (`examples/first-light/scape.pal` on `main`, or at the branch root on a root-layout Scape branch). For a local experiment use `pnpm work:new <task> --from origin/scape/<name>`.

Use the owner's architecture checkout only for designated work on `main`. For public words or artwork read the [brand guide](../../../apps/site/README.md#brand). Show the result in the assigned checkout.
