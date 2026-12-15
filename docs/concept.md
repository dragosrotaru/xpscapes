# XP Scapes: the concept

XP Scapes is a way to make and play an experience of music and picture, live, alone or with other people. "XP" is short for "experience".

## Terms

- **Scape** means one playable experience. A branch holds the complete Scape. A commit selects one version of its code, music, picture and art.
- **Harness** means the program that reads the files, runs the clock, plays the music, draws the picture and builds the controls.
- **Player** means a person who changes a Scape while it plays. A player can write code, use a control or tell an agent what to change.

## What travels together

A Scape has one long-lived Git branch, `scape/<name>`. The copy on `origin` is the shared version. A commit fixes the exact harness, plugins and content for a performance. A worktree is a local checkout. A player can change the files there while the Scape plays. The next person can fetch a change after its author commits it and pushes the branch.

See [the design notes](design.md) for a worked example of how a single value connects a synth, a picture and the board.

## Where a change belongs

Each branch has the same structure. [scape.pal](../scape.pal) gives the Scape its name. Git selects which version to play.

| Place | Put a change here when | Example |
| --- | --- | --- |
| [content/](../content/) | The language can express it or the player supplies a media file. | A synth patch, a song, a palette, a word such as `breath` or a recording. |
| [plugins/](../plugins/) | The language needs a new operation. TypeScript describes how the operation runs and which controls it has. | A voice or a picture layer such as `rings`. |
| [harness/](../harness/) | The same rule applies across operations. | The Lisp reader, timing, file updates, plugin registration and control generation. |

A patch can use many oscillators. The patch is content. The oscillator implementation belongs to the synthesis plugin. The harness schedules a note and connects the controls to the file.

The file model comes from [Pal](../roots/pal-ts/). Each file is one value. See the [manual](../harness/docs/harness.md) for the language and [Workspaces](workspaces.md) for branches.

## Design rules

- **Each level of skill can play.** A person who writes no code plays with controls or with plain words. A person who writes code changes the files. Each of them changes the same Scape.
- **The files are the interface.** A person, an editor and an agent all change a Scape through its files. So a new tool needs no special access.
- **A fault never stops the experience.** A change with a fault does not show. The last good form stays.
- **One Scape, many places.** A Scape names what it wants (a picture, a sound, a light). The harness gives it what the place has.

## Ideas FUTURE_TASK

These are large ideas with no plan and no date.

- **Hardware levels.** The same Scape plays in a browser tab, at home on a laptop and a TV, and at an event with projectors, lights and lasers. A set-up helper finds the hardware of the place and fits the Scape to it.
- **Hardware plugins.** Connect gear and external data sources to a Scape.
- **A platform.** A place on the web where people make Scapes, see the Scapes of other people and play them in the browser.
- **Before an event.** Questions and polls tell the organizer what experience the guests want.
- **During an event.** The guests give feedback that changes the Scape while it plays.
