# XP Scapes

**Make and play an experience of music and picture, live, alone or with other people.** "XP" is short for "experience".

A Scape is one experience: a folder of small Lisp files and art files. A change to a file changes the experience that plays, with no reload. So a person, an editor or an agent can play it.

- [docs/concept.md](docs/concept.md): the idea, the terms and the three layers (the idea, the harness, the Scapes).
- [harness/](harness/): the program that plays a Scape, in the browser (WebGPU and Web Audio). Its manual is [harness/docs/harness.md](harness/docs/harness.md).
- [harness/shows/](harness/shows/): the saved Scapes.
- [site/](site/): the public website.

## Run

Requires Node 24, pnpm and Google Chrome.

```bash
pnpm install
pnpm --dir harness dev
```

Open the address printed by the server in Google Chrome and press Space. The main checkout uses `http://localhost:5181`.

## Parallel work

Each task has its own Git branch, folder, preview port and live Scape. Run `pnpm work:new spatial-audio` to start a task. Run `pnpm work:list` to find the folder and `pnpm work:open spatial-audio` to try it. See [Workspaces](docs/workspaces.md) for checks, handoffs and cleanup.

Use the [shared board](docs/workspaces.md#share-a-board) to give tasks to people and agents. Each review names the published commits. Docker Engine runs the harness checks in a fresh container.

## Where it comes from

XP Scapes grows out of Pal, a research project that started in 2019. The core idea of Pal is the core idea of a Scape: the environment is a folder, and each file is a value. The Pal packages and the research notes are in [roots/](roots/). Their ideas go into XP Scapes when a use for them shows.
