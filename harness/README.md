# The harness

The program that plays a Scape: a live music and visuals instrument in the browser. The control window makes the music and controls the picture. The output window shows the picture on a TV or a projector.

- [docs/harness.md](docs/harness.md): how to run it, the language of a Scape, and each layer of the picture.
- [AGENTS.md](AGENTS.md): the rules for an agent that plays a Scape.
- [../docs/concept.md](../docs/concept.md): the idea, the terms and the layers of XP Scapes.

## Run

```bash
pnpm install
pnpm harness
```

Open the address printed by the server in Chrome and press Space. The main checkout uses port 5181. Each [task worktree](../docs/workspaces.md) has its own port.

## Art files

Git tracks art, sound, models and video under `content/assets/` at the root of each Scape branch. The table "Art" in [docs/harness.md](docs/harness.md) gives the source and the licence of each file.
