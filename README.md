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

Open `http://localhost:5181` in Google Chrome and press Space.

## Where it comes from

XP Scapes grows out of Pal, a research project that started in 2019. The core idea of Pal is the core idea of a Scape: the environment is a folder, and each file is a value. The Pal packages and the research notes are in [roots/](roots/). Their ideas go into XP Scapes when a use for them shows.
