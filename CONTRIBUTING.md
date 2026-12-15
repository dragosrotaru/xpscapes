# Welcome

You are welcome here, with any skill. You do not need to write code, and no question is too small.

## You do not write code

An AI agent does the technical part. You say what you want in your own words.

1. **Open this folder in an AI coding agent**, for example Claude Code. If you do not have the folder yet, ask the agent to get `github.com/dragosrotaru/xpscapes` for you.
2. **Say "I am new here."** The agent makes your computer ready and shows you the house.
3. **Say what you want to do.** For example: "I want to change the words on the home page", or "play the horse dream on the TV".
4. **Say "show me"** to see your change.
5. **Say "save this"** when you like it. The agent saves your change and sends it to the owner.

Nothing that you do can break the public site. Each change waits for the approval of the owner.

The agent reads its instructions from [AGENTS.md](AGENTS.md) and from the guides in [`.claude/skills/`](.claude/skills/). If the agent does a thing badly, tell the owner: the instructions can change.

## You write code

```bash
pnpm install
pnpm harness   # the program that plays a Scape, on http://localhost:5181
pnpm site      # the website, on http://localhost:3000
```

- [AGENTS.md](AGENTS.md) has the rules and the checks of each part. They are the same for a person and for an agent.
- [harness/docs/harness.md](harness/docs/harness.md) is the manual of the harness and of the language of a Scape.
- [`roots/`](roots/) is the research before XP SCAPES. It has its own workspace, and XP SCAPES work does not change it.

## How a change goes in

1. You work on a branch, not on `main`.
2. You open a pull request.
3. The owner reads it and approves it. Only the owner merges.
4. A merged change to the site is on [xpscapes.com](https://xpscapes.com) about one minute later.

If you have no invitation to the repository, make a fork and open a pull request from it, or [open an issue](https://github.com/dragosrotaru/xpscapes/issues/new) to say hello.

## House rules

- **Be kind.** People here have very different skills. That is the idea.
- **Keep what works.** To try an idea, put it next to the old thing. Do not write over it.
- **Use only art that is free to use**: public domain or CC0. [harness/AGENTS.md](harness/AGENTS.md) has the rule.
- **The approved words of the brand stay as they are**, until a decision changes them. The [changelog of the brand](xp-scapes-source/CHANGELOG.md) lists them.
