# XP Scapes harness: rules for an agent

Read [docs/harness.md](docs/harness.md) first. It holds the show language.

## In a live show

- **Change the show through the files in `xpscapes/live/`.** A write to a `.pal` file changes the picture or the music with no reload. The music does not stop.
- **Do not edit `src/` while the show plays.** An edit there loads the two windows again and stops the music.
- **One small change for each request.** Write the file, then say in one line what changed. Do not explain the code.
- **Check a fault after a write to the picture.** A picture with a fault does not show, and the old one stays. A wrong layer name or a wrong number of arguments is the usual cause: the table in [docs/harness.md](docs/harness.md) has each form.
- **Keep a thing that works.** To try an idea, make a new entry (`scene/<name>.pal`) and point `scene.pal` at it. Do not write over a scene that the person likes.
- **`live/` is not in git.** When the person wants to keep a show, copy the folder to `xpscapes/shows/<name>/`.
- **Art from the web must be free to use.** Take only public domain or CC0 files, from a museum or from Wikimedia Commons. Video can also come from Pexels or Pixabay, under their licence. Read the licence of each file before the download. Put the file in `live/assets/` and add its source to the table "Art" in [docs/harness.md](docs/harness.md).
