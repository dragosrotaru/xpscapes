# XP Scapes

A live music and visuals instrument in the browser. The control window makes the music and controls the picture. The output window shows the picture on a TV or a projector.

A Scape is a folder of small Lisp files. A change to a file changes the experience that plays, with no reload. So a person, an editor or an agent can play it.

- [docs/concept.md](docs/concept.md): the idea, the terms and the layers.
- [docs/harness.md](docs/harness.md): how to run it, the language of a Scape, and each layer of the picture.
- [AGENTS.md](AGENTS.md): the rules for an agent that plays a Scape.

## Run

Requires Node 24, pnpm and Google Chrome (the picture uses WebGPU).

```bash
pnpm install
pnpm --dir xpscapes dev
```

Open `http://localhost:5181` in Google Chrome and press Space.

## Art files

The art, sound, model and video files of the saved Scapes are not in git. The starter Scape `thermae` uses no art files, so it plays from a fresh clone. A scene of another saved Scape that names an art file shows a fault until the file is in its `assets/` folder. The table "Art" in [docs/harness.md](docs/harness.md) gives the source of each file.
