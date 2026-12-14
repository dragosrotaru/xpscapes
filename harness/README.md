# The harness

The program that plays a Scape: a live music and visuals instrument in the browser. The control window makes the music and controls the picture. The output window shows the picture on a TV or a projector.

- [docs/harness.md](docs/harness.md): how to run it, the language of a Scape, and each layer of the picture.
- [AGENTS.md](AGENTS.md): the rules for an agent that plays a Scape.
- [../docs/concept.md](../docs/concept.md): the idea, the terms and the layers of XP Scapes.

## Run

```bash
pnpm install
pnpm --dir harness dev
```

Open `http://localhost:5181` in Google Chrome and press Space.

## Art files

The art, sound, model and video files of the saved Scapes are in git, in `shows/<name>/assets/`. The table "Art" in [docs/harness.md](docs/harness.md) gives the source and the licence of each file.
