---
id: git
order: 7
label: Branches and Git
title: How do two people change the same work?
---

# How do two people change the same work?

Jane wants to keep working on Iris. Ben wants to try a different sound. Each can make changes on a separate **branch**. They can later compare their work and decide which changes to share.

XP Scapes uses its own client and host. The client calls Git on your computer to store and transfer the history of changes. The client also manages project IDs, packages and owner approvals. You can use an XP Scapes host without a GitHub account.

### What Git keeps

Repository
: A repository holds the project and its history. A local copy lets you work offline.

Commit
: A commit saves a version of the files you select. It links that version to its earlier history.

Branch
: A [Git branch](https://git-scm.com/book/en/v2/Git-Branching-Branches-in-a-Nutshell) names a line of work. When Jane commits another change on her branch, Ben’s branch stays where it was.

Push
: A push sends commits to a server and asks it to update a branch.

Release
: The owners choose a version to share and sign a record of their decision. Jane can push new drafts while Ben keeps the last version she approved.

:::compare
**If you use [GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases),** think of a package as a file you attach to a release. The XP Scapes proof identifies the exact files the owners approved. Ben can check it after he takes the files offline.
:::

### What the River example created

When Git is available, `xpscapes new river` starts a new repository on the branch `main`. You make the first commit yourself. The installed client provides the player.

Open `xpscapes.json`. It contains a project ID, a release branch ID and a repository name. The client uses the project and branch IDs together. Two projects can both use `branch1:main` without mixing up their releases.

### How the shared project works

The XP Scapes repository keeps the shared software on `main`. Each `scape/<name>` branch holds one Scape. A commit on that branch can include the harness, plugins, content and media together. Start a branch from another Scape to reuse the whole work. You can change the program itself.

On `main`, the studio opens First Light in `examples/first-light/`. Use this example to try the player locally. A signed release names a commit of the entire repository. The client therefore requires `scape.pal` and `content/` at the top of the repository you sign. To publish a new Scape, start with [a project like River](#local).

### Set up the full source folder {#source}

For commands that say **Source folder**, use a copy of the XP Scapes repository. If you have access, run `git clone` with the repository address from your host. Open the folder with `apps/`, `packages/` and `tooling/`. The River folder does not contain those tools.

Use Node.js 24.7 or later and pnpm 10.29.3. Check that you trust the code before you install or run it.

```bash title="Source folder / install the project dependencies"
pnpm install --frozen-lockfile
```

Run `pnpm player` to open the studio. To choose another Scape, set `XPSCAPES_SCAPE` to the folder containing its `scape.pal`. The player reads a relative path from the top of the repository. For example, on a Scape branch with `scape.pal` at the top, use `XPSCAPES_SCAPE=. pnpm player`. The setting is read when the module loads, so a launcher sets it before it starts the player.

If the Tools page has no download, check for `tooling/cli/build.ts`. If you have it, run the following command. It puts the client and checksum in a `downloads` folder next to the source folder.

```bash title="Source folder / build the client"
node tooling/cli/build.ts --out ../downloads
```

Open that folder in your terminal. Continue with [the download check](#local).

<details>
<summary>Create a Scape branch in a separate folder</summary>

For this example, start on `main`. Choose an unused name. The commands create `scape/harbor` from the current commit (`HEAD`). Git calls the extra folder a worktree. Your unsaved and uncommitted changes stay in the original folder.

```bash title="Source folder / create and open Harbor"
pnpm work:scape harbor --from HEAD
cd "$(pnpm --silent work:path harbor)"
pnpm work:open
```

The studio opens First Light. The name `harbor` identifies the branch. To change the title in the player, edit `examples/first-light/scape.pal` in the new folder.

Branching keeps the original folder layout. If you start from a Scape with `scape.pal` at the top of its repository, edit that file instead. You need this layout to sign a release. Run `pnpm xpscapes --help` from the source folder to see the client commands.

</details>
