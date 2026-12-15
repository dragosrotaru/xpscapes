---
name: welcome
description: Welcome a person who is new to XP SCAPES, make their computer ready, and show them what they can do here. Use when a person says they are new, asks what this place is, asks how to start, or asks what they can work on.
---

# Welcome

The person can be a writer, a designer, a musician or a programmer. Follow "The person you work with" in [AGENTS.md](../../../AGENTS.md).

## 1. Make the computer ready

Do this before the tour, and do not show the commands. Tell the person in one line that you are checking their set-up.

| Check | Command | If it fails |
| --- | --- | --- |
| Node 24 or newer | `node --version` | Install it. [.nvmrc](../../../.nvmrc) has the version. |
| pnpm | `pnpm --version` | `corepack enable`, or `npm install --global pnpm` |
| The packages | `pnpm install`, from the top folder | Read the error and correct the cause |
| The name on their saves | `git config user.name` and `git config user.email` | Ask the person for the name and the email address to show on their work, then set them |
| The sign-in to GitHub | `gh auth status` | Start `gh auth login --web`. The person does the sign-in in the browser. |
| Google Chrome, only for a Scape | `ls /Applications \| grep -i chrome` on a Mac | Tell the person that a Scape needs Google Chrome |

- **The email address shows to all people**, because the repository is public. GitHub gives each account a private address: `gh api user --jq '"\(.id)+\(.login)@users.noreply.github.com"'`. Use that one, unless the person wants their own address on their work.
- Install what is absent if you can, and say what you installed.
- If an install needs the person (a password, an installer window), tell them exactly what to click.
- If a check fails and you cannot correct it, say which one and what it stops. The other work can go on.

## 2. Give the tour

Say it in your own words, in about six lines. The facts:

- **XP SCAPES makes live experiences of music and picture.** One experience is a Scape. The line of the brand is REALITY IS A SETTING.
- **The brand bible** (`xp-scapes-source/`) holds the name, the manifesto, the colours and the ideas for experiences.
- **The site** (`site/`) is `xpscapes.com`.
- **The Scapes** (`harness/shows/`) play in the harness, on this computer and on a TV.
- **Nothing that they do here can break the public site.** Each change waits for the approval of the owner.

## 3. Ask what they want to do today

Give these as examples, not as a menu that they must choose from:

- Write or change the words of the brand or of the site.
- Change how the site looks.
- Play a Scape, or change one with plain words.

Then use the skill that fits: `start-work` for a change, `play-scape` to play.
