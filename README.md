# XP Scapes

[Welcome to XP SCAPES](docs/welcome.md) · [Manifesto](docs/manifesto.md) · [5-minute quickstart](docs/quickstart.md) · [Repository map](INDEX.md) · [How to contribute](CONTRIBUTING.md)

A Scape can be a story, an instrument, a game or a living piece of software. You decide the form. [Try an edit in your browser](https://xpscapes.com/explore) or start with the [interactive guide](https://xpscapes.com/docs).

## Architecture

`main` holds the shared protocol, Scape core, plugins, player, node, local vault app, site, and tools. The starter exercises the player and language together. Experiment on a Scape branch. Bring reusable capabilities back as small, tested changes.

**One Scape lives on one published Git branch.** A branch such as `scape/aurora` includes the version of the player, plugins, Lisp and media that play together. Anyone with repository access can fetch the same commit. A worktree is a local place to play or edit it.

A [portable package](docs/apps/player/viewer.md) lets you share the files you select in one `.scape` file. A separate proof records who approved a release. The recipient needs their own copy of the public keys and approval rules to check it.

`main` is the home of the shared starter. The starter plays **First Light** from `examples/first-light/`. Its `swell` word changes the upper oscillator, the rings and the mist together.

- [INDEX.md](INDEX.md) maps every app, package, tool, and guide.
- [examples/first-light/scape.pal](examples/first-light/scape.pal) names the starter Scape (see [examples/first-light/README.md](examples/first-light/README.md)).
- [examples/first-light/content/](examples/first-light/content/) holds its Lisp entries and media. Edit an entry while it plays.
- [apps/](apps/) holds `site` (Vercel website), `player` (live studio and viewer), `vault` (local identity, social, inbox, and vault), and `node` (self-hostable Git and release node).
- [packages/](packages/) holds `protocol` (`@xpscapes/protocol`), `scape-core` (`@xpscapes/scape-core`), and `plugins` (`@xpscapes/plugins`).
- [tooling/](tooling/) holds `cli` (`xpscapes`) and `workspace` (`pnpm work:*` and `git xp`).

See [the concept](docs/concept.md) for the terms, [the design notes](docs/design.md) for the reasons, [the manual](docs/apps/player/player.md) for the language, [the formal Pal EBNF](docs/specs/pal-ebnf.md), [the adversarial network simulations](docs/network-simulations.md), and [Contributing](CONTRIBUTING.md) for how to share work.

## Run

Requires Node 24, pnpm and Google Chrome. Follow the [5-minute quickstart](docs/quickstart.md) for live editing, published Scape worktrees, MCP setup, and signing a standalone `.scape`.

```bash
pnpm install
pnpm player
```

Open the address printed by the server in Google Chrome and press Space. The main checkout uses `http://localhost:5181`.

## Play another Scape

From the repository root, open a branch in its own folder. This leaves the current Scape in place.

```bash
git fetch origin
pnpm work:scape raveinspace2045
pnpm work:open raveinspace2045
```

Flagship showcase branches covering all three XP SCAPES pillars:

- **XP / WORLDS:** `scape/raveinspace2045` (`pnpm work:scape raveinspace2045`)
- **XP / LIVE:** `scape/nye-live-rave` (`pnpm work:scape nye-live-rave`)
- **XP / SIGNAL:** `scape/signal-ark` (`pnpm work:scape signal-ark`)

Use `pnpm work:list` for the paths and ports. Use `pnpm work:new brighter-bells --from scape/aurora` for an experiment. Run `pnpm work:handoff` to check what another person can fetch. See [Workspaces](docs/workspaces.md) for the branch rules, checks and handoffs.

Use the [shared board](docs/workspaces.md#share-a-board) to give tasks to people and agents. Each review names the published commits. Docker Engine runs the root checks in a fresh container.

## Where it comes from

XP Scapes grows out of Pal, a research project that started in 2019. The core idea of Pal is the core idea of a Scape: the environment is a folder, and each file is a value. The Pal packages and the research notes are in [roots/](roots/). Their ideas go into XP Scapes when a use for them shows.
