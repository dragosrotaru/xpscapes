# Contributing to XP Scapes

**One Scape lives on one published branch.** Each branch includes the program that plays the piece. This keeps the music, picture and code together as they change. A commit ID selects a version. A local worktree gives each person or agent a place to work.

For a first visit, see [Welcome](docs/welcome.md). You can ask an agent to open a Scape, change it in plain words, show the result and save it on your branch.

For example, someone changing the sound of Aurora can start from the published version.

```bash
git fetch origin
pnpm work:new aurora-bells --from origin/scape/aurora
pnpm work:open aurora-bells
```

Open the folder that the first workspace command prints. Its edits stay separate from the original. Keep the result on the author’s Scape branch. Give the owner a commit and steps to reproduce any new capability. The owner and the designated architecture session integrate reusable changes directly on `main` during this phase. Other contributors use their own branches and keep the owner review process for changes to the shared code.

For a new piece, use `pnpm work:scape <name>`. Keep the complete piece on `scape/<name>`. Publish that branch to `origin` when authorized. The [branch guide](docs/workspaces.md#share-a-branch) explains how to publish and check it.

Run `pnpm work:check` before a commit. At handoff, `pnpm work:handoff` compares the branch on `origin` with the local commit. Share the branch, commit, checks, how to play it and anything that remains local. Only the owner merges.

Read [the design notes](docs/design.md) for the reasons behind the controls. The [agent instructions](AGENTS.md) apply to work in this repository.

For the website and identity, see the [brand guide](apps/site/README.md#brand). Keep approved words and art rights intact. Use the [agent guides](.claude/skills/) to help people who do not write code.
