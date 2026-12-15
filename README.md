<p align="center">
  <img src="docs/assets/banner.svg" alt="XP SCAPES. REALITY IS A SETTING. Experimental experience studio." width="100%">
</p>

# ART IS AN EVENT, NOT AN OBJECT.

> Art that exists because you are there. Art that changes because you participate. Art that cannot be experienced in precisely the same way twice.
>
> — from the [manifesto](xp-scapes-source/MANIFESTO.md)

XP SCAPES makes live experiences of music and picture. One experience is a **Scape**. You can play a Scape alone, with a friend on the sofa, or with a room full of people, and each person in the room can change it while it plays.

This repository is the home of XP SCAPES. It is open, and it is not finished. Come in.

## All are welcome

You do not need to write code to work here. A writer, a designer, a DJ and a programmer each have a door.

| You want to | Start here |
| --- | --- |
| Read the idea | The [manifesto](xp-scapes-source/MANIFESTO.md), then the [concept](docs/concept.md) |
| See who we are | The [brand bible](xp-scapes-source/README.md): the name, the colours, the logo concepts |
| Play a Scape | [Play a Scape](#play-a-scape), below |
| Write, design or shape the brand, with no code | [CONTRIBUTING.md](CONTRIBUTING.md): an AI agent does the technical part for you |
| Build the harness or a Scape | [CONTRIBUTING.md](CONTRIBUTING.md), then the [harness manual](harness/docs/harness.md) |
| Say hello, or bring an idea | [Open an issue](https://github.com/dragosrotaru/xpscapes/issues/new) |

## Three branches

| | | |
| --- | --- | --- |
| <img src="docs/assets/worlds.svg" width="14" height="14" alt=""> **XP / WORLDS** | Interactive browser-based experiences, cinematic RPGs and explorable environments. | [More](xp-scapes-source/experiences/worlds.md) |
| <img src="docs/assets/live.svg" width="14" height="14" alt=""> **XP / LIVE** | Immersive parties, DJ sets, raves and physical installations. | [More](xp-scapes-source/experiences/live.md) |
| <img src="docs/assets/signal.svg" width="14" height="14" alt=""> **XP / SIGNAL** | Online content, audiovisual broadcasts and experimental digital media. | [More](xp-scapes-source/experiences/signal.md) |

## The rooms of the house

| Room | What is in it |
| --- | --- |
| [`xp-scapes-source/`](xp-scapes-source/) | The brand bible: the manifesto, the identity, the colours, the ideas for experiences |
| [`site/`](site/) | The public website, [xpscapes.com](https://xpscapes.com) |
| [`harness/`](harness/) | The program that plays a Scape, in the browser |
| [`harness/shows/`](harness/shows/) | The saved Scapes: a Roman bath house, a forest at night, a ride into the sunset, a dream of horses |
| [`docs/`](docs/) | The concept and the terms |
| [`roots/`](roots/) | Where XP SCAPES comes from: the project Pal, seven years of research |

## Play a Scape

You need Node 24, pnpm and Google Chrome.

```bash
pnpm install
pnpm harness
```

Open `http://localhost:5181` in Google Chrome and press Space. The [harness manual](harness/docs/harness.md) tells you how to put the picture on a TV and how a second person plays from a phone.

A Scape is a folder of small files. A change to a file changes the experience that plays, with no reload. So a person, an editor or an AI agent can play it: tell an agent "more blue, slower" and the room changes.

## Where it comes from

XP SCAPES began with two people, a television and a Roman bath house: a live set of music and picture, made for one evening. The [brand bible](xp-scapes-source/BRAND.md) tells the story.

Its roots are older. XP SCAPES grows out of Pal, a research project that started in 2019. The core idea of Pal is the core idea of a Scape: the environment is a folder, and each file is a value. The Pal packages and the research notes are in [`roots/`](roots/).

<p align="center">
  <img src="docs/assets/footer.svg" alt="XP SCAPES / REALITY IS A SETTING." width="100%">
</p>
