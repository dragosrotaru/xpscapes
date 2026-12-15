# Parallel work on XP Scapes

The owner selects the work and merges the pull requests. Git holds the changes. Each person or agent uses the same commands. No command starts or directs an AI agent.

## Start a task

Run the commands from a checkout that contains the workspace scripts. Use Node 24, pnpm and Git.

```bash
pnpm work:new spatial-audio
pnpm work:list
pnpm work:open spatial-audio
```

Open the folder printed by `work:new` in Codex, Claude Code, Antigravity or another editor. Give it the task and point it to [AGENTS.md](../AGENTS.md). The `CLAUDE.md` and `GEMINI.md` links lead to the same rules at the root and in the harness. If a tool does not load these files, give it the path to the rules.

Give each session write access only to its own folder and the Git operations it needs. A worktree separates files. It shares Git history, Git settings and the computer. Use a separate clone in a container or VM for code that you do not trust.

`work:new` fetches `origin/main` and starts a branch named `work/spatial-audio` at that commit. It leaves the local `main` branch and any open files alone. With no origin, it uses local `main`. If the fetch fails, it stops. For offline work, use `--from main`. To build on an unmerged change, use `--from <commit>`. New worktrees only get files in that commit.

Each task gets a folder under `~/.codex/worktrees/<task>/<repo>`. Any editor can use that folder. The command installs dependencies with the lockfile and copies `harness/shows/thermae` to the new `harness/live`. Use `--show <name>` for another saved Scape. Use `--skip-install` for a docs-only task. Run `pnpm work:setup` inside the new folder to retry an install. Setup also registers a linked checkout that an editor made. It keeps an existing live folder.

## Run and compare

The main checkout uses port 5181. Git lists the linked checkouts. Each registered task keeps its port in its own Git directory, even when the preview stops. A task preview listens on localhost. Use `--lan` only on a trusted network for a phone remote. The harness has no sign-in.

`work:open` runs the preview and opens the browser. Use `--no-browser` to run only the server. Stop it with Ctrl+C. Run each preview in its own terminal. Inside a task, `pnpm harness` uses its assigned port. For a website preview use `pnpm --dir site dev --port 3001` with a free port for that task.

- `pnpm work:list` shows the paths, branches, commits, ports, locks, Git changes and live folders. A busy port has a listener that the command cannot identify as this checkout. An unassigned checkout needs setup. A live folder marked `local` has no recorded starting copy.
- `pnpm work:list --prs` reads open pull requests with the signed-in GitHub CLI. Use `--json` for tools.
- `pnpm --silent work:path spatial-audio` prints just the path.
- `pnpm work:check spatial-audio` runs the workspace tests and the five harness checks. Add `--site` for only the site checks or `--all` for both.
- `pnpm work:handoff spatial-audio` prints the checkout, base, commits, file status and live Scape status. The Git status alone excludes the live folder.

The commands for opening, checking and handing off default to the current checkout. The task name stays the same if you change editors or models.

## Coordinate work

A GitHub issue holds a proposal, the files in scope and the result the owner can try. Name any other branch or commit that the change needs. Agree on shared names and file formats before two tasks use them. Two experiments can start from the same commit and take different approaches.

For example, one branch can add a synth form and its tests. A second branch can make a Scape that uses that form. Start the second branch from the tested synth commit. If the form changes, share the new commit with the second session. Worktrees do not exchange uncommitted edits or chat history.

For a handoff, stop the first writer. Give the next writer the path, the output of `work:handoff`, the checks and the open questions. For a review from another computer, share a pushed commit and a draft pull request. Include the saved Scape name and the steps to hear or see the change. A localhost URL only works on its own computer.

## Finish a task

Run `pnpm work:remove spatial-audio` from another checkout after the owner accepts or discards the work. It keeps the branch and its commits. It refuses a locked worktree, a running preview, a changed branch, unsaved Git changes and unknown ignored files. Installed dependencies and build outputs go with the checkout.

If the live Scape changed, save it as a show and commit it to share it. To keep the local live folder when you remove the checkout, add `--archive`. The command moves the folder beside the checkout and prints its location. A local archive is outside Git.
