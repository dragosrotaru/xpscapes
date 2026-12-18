# XP Scapes player: rules for an agent

Read [docs/apps/player/player.md](../../docs/apps/player/player.md) first. It holds the Scape language.

One Scape includes the player that plays it. Its shared home is `origin/scape/<name>`. A local folder or commit stays on this machine until someone pushes the branch. Follow [the repository rules](../../AGENTS.md#one-scape-per-published-branch) for a handoff. Read [the design notes](../../docs/design.md) before changing how a control reads or writes a value.

## In a live Scape

- **Change the Scape through the files in the active Scape's `content/` folder (`examples/first-light/content/` on `main`, or `content/` at the root of a root-layout Scape branch).** A write to a `.pal` file changes the picture or the music with no reload. The music does not stop.
- **Do not edit `apps/player/src/`, `packages/scape-core/`, or `packages/plugins/` while the Scape plays.** An edit there loads the two windows again and stops the music.
- **One small change for each request.** Write the file, then say in one line what changed. Do not explain the code.
- **Check a fault after a write to the picture.** A picture with a fault does not show, and the old one stays. A wrong layer name or a wrong number of arguments is the usual cause: the table in [docs/apps/player/player.md](../../docs/apps/player/player.md) has each form.
- **Keep a thing that works.** To try an idea, make a new entry (`scene/<name>.pal`) and point `scene.pal` at it. Do not write over a scene that the person likes.
- **Git tracks the files that play.** Check `git status` before and after a session. Include the intended edits in a commit on the task branch.
- **Art from the web must be free to use.** Take only public domain or CC0 files, from a museum or from Wikimedia Commons. Video can also come from Pexels or Pixabay, under their licence. Read the licence of each file before the download. Put the file in `content/assets/` and add its source to the table "Art" in [docs/apps/player/player.md](../../docs/apps/player/player.md).
