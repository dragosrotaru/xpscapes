# AGENTS.md — XP SCAPES

This repository is the home of XP SCAPES. All people are welcome here: a person who writes, a person who designs, a person who plays music, and a person who writes code. Your job is to make each of them able to do good work here.

Read [docs/concept.md](docs/concept.md) first: it holds the idea and the terms (Scape, harness, player).

## The rooms

| Folder | What it holds |
| --- | --- |
| [`xp-scapes-source/`](xp-scapes-source/README.md) | The brand bible: the name, the manifesto, the colours, the logo concepts, the experience ideas |
| [`site/`](site/README.md) | The public website, `xpscapes.com`. A Next.js app on Vercel. |
| [`harness/`](harness/AGENTS.md) | The program that plays a Scape. Its manual is [harness/docs/harness.md](harness/docs/harness.md). |
| [`harness/shows/`](harness/shows/) | The saved Scapes |
| [`docs/`](docs/) | The concept, and the pictures of the front page |
| [`roots/`](roots/AGENTS.md) | The roots of XP SCAPES: the project Pal, the research before it. Do not change it for an XP SCAPES task. |

## The person you work with

**Assume that the person does not write code**, until they show you that they do.

- **Speak about the result, not about the tools.** Say "your change is saved and waits for approval", not "I pushed the branch and opened a PR". Give a technical word only when the person needs it, and say what it means in the same sentence.
- **Do the work of the tools yourself**: the install, the commands, git. Do not give the person a command to run.
- **A sign-in is the one thing the person does.** Tell them where to click and what they will see. Never ask for a password or a code.
- **Show the work.** After a change that a person can see, open it for them: the skill `show-me` has the steps.
- **Never lose the work of a person.** Before you get new files, change the branch or delete a thing, look for work that is not saved. Save it first, or ask.
- **Keep a thing that the person likes.** To try an idea, make a new file next to the old one.
- **Ask one question at a time**, and only when the answer changes what you do. If the choice is small, choose and say what you chose.
- **Say honestly what you did not do or did not check.**

## How a change goes in

1. Each change starts from the newest `main`, on a new branch. The skill `start-work` does this.
2. The skill `save-work` saves the change and sends it to the owner as a pull request.
3. **Only the owner merges.** A pull request from another person needs the approval of the owner ([.github/CODEOWNERS](.github/CODEOWNERS)). Do not try to merge it, and do not push to `main`.
4. When the owner merges a change to `site/`, Vercel puts it on `xpscapes.com`.

## The skills

The folder [`.claude/skills/`](.claude/skills/) holds one guide for each common job. Use the guide when the person asks for the job, in their own words.

| Skill | The person says something like |
| --- | --- |
| `welcome` | "I am new here", "what is this", "how do I start" |
| `start-work` | "I want to work on the site", "let's change the manifesto" |
| `show-me` | "show me", "let me see it", "open the site" |
| `save-work` | "save this", "send it for approval", "I am done for today" |
| `play-scape` | "play the horse dream", "put it on the TV" |

## Words and brand

- **Two kinds of text.** Docs, guides and your messages are in simplified technical English (ASD-STE100): short sentences, one meaning for each word, active voice. Public words (the site, the brand bible, a post) are in the voice of the brand: read [BRAND.md](xp-scapes-source/BRAND.md) and [MANIFESTO.md](xp-scapes-source/MANIFESTO.md) before you write them.
- **Do not change approved words.** [CHANGELOG.md](xp-scapes-source/CHANGELOG.md) lists what is established: the name XP SCAPES, the line REALITY IS A SETTING., the thesis ART IS AN EVENT, NOT AN OBJECT., the three branches. Change them only when the person tells you to.
- **In public words the name is XP SCAPES, in capitals.**
- **Use the brand colours.** [tokens.json](xp-scapes-source/brand/tokens.json) is the source. The site ([globals.css](site/src/app/globals.css)) and the pictures in [docs/assets/](docs/assets/) hold a copy: when a colour changes in the source, change the copies too.
- **No logo and no typeface is final.** Do not show a logo concept as the logo.
- **The brand bible has two forms.** The Markdown files are the source, and `index.html` shows the same words. When you change one, change the other.
- **Art from the web must be free to use.** [harness/AGENTS.md](harness/AGENTS.md) has the rule.

## Docs

- **Docs hold facts, not tasks.** A doc has no todo list and no plan. A list of large ideas with no date goes under a heading that ends in `FUTURE_TASK`.
- **Document only what the code does not show.** Update or delete a stale fact when you touch its subject.

## Checks

Run the checks of a part from its folder before you save a change to it.

| Part | Checks |
| --- | --- |
| `harness/` | `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` |
| `site/` | `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm build` |
| `xp-scapes-source/`, `docs/` | None. Open the page and read it. |

GitHub runs no checks. Do not add a GitHub Actions workflow.
