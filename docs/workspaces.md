# Parallel work on XP Scapes

The owner selects the work and merges the pull requests. Git holds the changes. Each person or agent uses the same commands. No command starts or directs an AI agent.

## Share a branch

Each Scape has one long-lived branch on `origin`. That branch holds the player and the piece together. A worktree, a preview address and a local commit each stay on one computer. The branch name and commit ID let another person find the same version.

| What changes | Where the work starts | Where the result goes |
| --- | --- | --- |
| A new Scape | The starter or another Scape | Publish `scape/<name>` on `origin`. Keep the branch. |
| Music or picture in an existing Scape | A task branch from that Scape | A draft pull request back to `scape/<name>`. |
| A shared harness rule or plugin | A task branch from the starter | A draft pull request to `main`. Each Scape can take the change separately. |

For example, the author of a new Scape named River runs these commands in its worktree after checking and committing the files. The push requires permission to publish.

```bash
git status --short --branch
git push --set-upstream origin scape/river
pnpm work:handoff
```

A match between `origin/scape/river` and `HEAD` confirms the published commit. The report lists uncommitted changes separately. If the two tips differ, fetch and compare them. A failed connection leaves publication unverified. The handoff command reads the remote. It never pushes or merges.

A second person runs `git fetch origin` and `git branch --remotes --list 'origin/scape/*'` to find the Scapes. For a new experiment from the published version, use `pnpm work:new tides --from origin/scape/river`. For an exact repeat, use the commit ID with `--from`.

## Start a task

Run the commands from a checkout that contains the workspace scripts. Use Node 24, pnpm and Git.

```bash
pnpm work:new spatial-audio
pnpm work:list
pnpm work:open spatial-audio
```

Open the folder printed by `work:new` in Codex, Claude Code, Antigravity or another editor. Give it the task and point it to [AGENTS.md](../AGENTS.md). The `CLAUDE.md` and `GEMINI.md` links lead to the same rules at the root and in the harness. If a tool does not load these files, give it the path to the rules.

Give each session write access only to its own folder and the Git operations it needs. A worktree separates files. It shares Git history, Git settings and the computer. Use a separate clone in a container or VM for code that you do not trust.

## Choose the branch

| Work | Command | Result |
| --- | --- | --- |
| Open Aurora | `pnpm work:scape aurora` | Check out `scape/aurora` in its own folder. |
| Make a new Scape | `pnpm work:scape river` | If no local or fetched branch exists, create `scape/river` from the starter. Give it a name in `scape.pal`. |
| Start with another Scape | `pnpm work:scape delta --from scape/river` | Create `scape/delta` at the selected commit. An existing branch keeps its history. |
| Try a change in Aurora | `pnpm work:new bells --from scape/aurora` | Create `work/bells`. Send the pull request to `scape/aurora`. |
| Change the shared player | `pnpm work:new timing --from main` | Create `work/timing` from local `main`. Send the pull request to `main`. |

Run `git fetch origin` to see newly published branches. A local Scape branch takes precedence over its fetched copy. When only the fetched copy exists, `work:scape` makes a local branch that tracks it. An existing local branch keeps its own commit. Use `work:list` if that branch is already open.

Inside a `scape/` branch, `work:new` uses that branch by default. For other tasks and new Scapes, the default is the latest fetched `origin/main`. The command fetches it first. With no origin it uses local `main`. Use `--from <ref>` for an explicit branch or commit. A new worktree contains committed files only.

Each worktree has a folder under `~/.codex/worktrees/<task>/<repo>`. Setup installs dependencies with the lockfile. Use `--skip-install` for a docs change. Run `pnpm work:setup` inside a linked checkout to register it or retry an install. Setup leaves `content/` intact.

## Share a change

The owner reviews changes to the starter on `main`. A Scape can take a shared change by merging `main` into its own branch. Review conflicts in `scape.pal` and `content/` against the creative intent of that Scape. Keep shared fixes in separate commits so a different branch can take one fix with `git cherry-pick`.

For a Lisp word, copy its definition and dependencies. In a checkout of `scape/inhale`, run `pnpm --dir harness --silent scape --entry words/breath --export /tmp/inhale-breath`. Review the files before adding them under `content/` in the receiving checkout. A TypeScript plugin also needs an entry in [plugins/index.ts](../plugins/index.ts). The [plugin guide](../plugins/README.md) gives the interface.

## Run and compare

The main checkout uses port 5181. Git lists the linked checkouts. Each registered task keeps its port in its own Git directory, even when the preview stops. Each preview listens on localhost by default. Use `--lan` only on a trusted network for a phone remote. The harness has no sign-in.

`work:open` runs the preview and opens the browser. Use `--no-browser` to run only the server. Stop it with Ctrl+C. Run each preview in its own terminal. Inside a task, `pnpm harness` uses its assigned port. For a website preview use `pnpm --dir site dev --port 3001` with a free port for that task.

- `pnpm work:list` shows the paths, branches, commits, ports, locks, Git changes and Scape names. A busy port has a listener that the command cannot identify as this checkout. An unassigned checkout needs setup. Older checkouts can have a legacy folder outside Git.
- `pnpm work:list --prs` reads open pull requests with the signed-in GitHub CLI. Use `--json` for tools.
- `pnpm --silent work:path spatial-audio` prints just the path.
- `pnpm work:check spatial-audio` runs the workspace tests and the five harness checks. Add `--site` for only the site checks or `--all` for both.
- `pnpm work:handoff spatial-audio` prints the checkout, base, commits, Scape name, Git status and result of the check against `origin`. Check for new files under `content/` before a commit.

The commands for opening, checking and handing off default to the current checkout. The task name stays the same if you change editors or models.

## Coordinate work

A GitHub issue holds a proposal, the files in scope and the result the owner can try. Name any other branch or commit that the change needs. Agree on shared names and file formats before two tasks use them. Two experiments can start from the same commit and take different approaches.

For example, one branch can add a synth form and its tests. A second branch can make a Scape that uses that form. Start the second branch from the tested synth commit. If the form changes, share the new commit with the second session. Worktrees do not exchange uncommitted edits or chat history.

For a handoff, stop the first writer. Give the next writer the path, the output of `work:handoff`, the checks and the open questions. For a review from another computer, share a pushed commit and a draft pull request. Include the Scape branch and the steps to hear or see the change. A localhost URL only works on its own computer.

## Finish a task

Run `pnpm work:remove spatial-audio` from another checkout after the owner accepts or discards the work. It keeps the branch and its commits. It refuses a locked worktree, a running preview, a changed branch, unsaved Git changes and unknown ignored files. Installed dependencies and build outputs go with the checkout.

Git tracks the work in `content/`. Commit new files and changes before removal. An older checkout can also have an ignored `harness/live/` folder. Removal stops when that folder exists. Use `--archive` to move that folder beside the checkout. The command prints its path. This archive stays outside Git.
