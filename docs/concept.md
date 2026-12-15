# XP Scapes: the concept

XP Scapes is a way to make and play an experience of music and picture, live, alone or with other people. "XP" is short for "experience".

## Terms

| Term    | Meaning                                                                                                                                                                                |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scape   | One experience: the picture, the scenes, the music, the samples and the art of one theme. On disk a Scape is one folder of small Lisp files and art files. The code calls it a "show". |
| Harness | The program that plays a Scape and lets people change it while it plays. The folder [`harness/`](../harness/) is one harness. [harness/docs/harness.md](../harness/docs/harness.md) is its manual.                                          |
| Player  | A person who changes a Scape while it plays. A player can write code, turn a control, or tell an agent in plain words what to change.                                                  |

## The three layers

1. **The idea.** A Scape is a folder of values, and a change to a file changes the experience at once. Any person can build a harness of their own on this idea.
2. **The harness.** One program that plays a Scape. It comes from Pal ([`roots/pal-ts/`](../roots/pal-ts/)): the environment is a folder, and each file is a value.
3. **The Scapes.** Finished experiences that a person can play with no knowledge of the layers below.

## Design rules

- **Each level of skill can play.** A person who writes no code plays with controls or with plain words. A person who writes code changes the files. Each of them changes the same Scape.
- **The files are the interface.** A person, an editor and an agent all change a Scape through its files. So a new tool needs no special access.
- **A fault never stops the experience.** A change with a fault does not show. The last good form stays.
- **One Scape, many places.** A Scape names what it wants (a picture, a sound, a light). The harness gives it what the place has.

## Ideas FUTURE_TASK

These are large ideas with no plan and no date.

- **Hardware levels.** The same Scape plays in a browser tab, at home on a laptop and a TV, and at an event with projectors, lights and lasers. A set-up helper finds the hardware of the place and fits the Scape to it.
- **A plugin system.** A connector for each kind of gear and each source of data is a plugin. Other harnesses can use the same plugins.
- **A platform.** A place on the web where people make Scapes, see the Scapes of other people and play them in the browser.
- **Before an event.** Questions and polls tell the organizer what experience the guests want.
- **During an event.** The guests give feedback that changes the Scape while it plays.
