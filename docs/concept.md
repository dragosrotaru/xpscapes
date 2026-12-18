# What is a Scape?

A **Scape** can be a narrative, an experience or a living piece of software. You decide what it does. You can share an idea, a story, music, art, writing, code or a combination of them. XP stands for experience.

The person who opens a Scape can become an author. They can play it as it is, change their copy or use one part of it in a different work. They still need permission to reuse the material.

## Try one change

Open [Explorer](https://xpscapes.com/explore) and select **Try Iris**. Jane made a Scape called Iris. One number changes the sound of a synth and the size of an eye.

1. Select `synth/prism`. Find the filter cutoff, measured in hertz.
2. Enter `1740`. Keep **This expression** selected and choose **Review change**. Only the patch changes.
3. Select **Discard change**. Enter `1740` again. Select **Shared input** and review the edit. This time the picture changes too.
4. Select **Preview copy** to try the result. Select **Keep change** and **Download copy** to keep your version.

This example shows how the [controls](design.md) work. A Scape can also be a single page of text. It needs no synth, timeline or picture.

## What does a branch contain?

In the shared repository, one published Scape lives on one Git branch, such as `scape/aurora`. The branch name leads to the current version. A commit ID selects one version of the whole tree. A [worktree](workspaces.md) is a folder on your computer where you can edit that version.

The branch contains the work and the software that runs it. The shared architecture lives on `main`. Its small example, **First Light** ([`examples/first-light/`](../examples/first-light/README.md)), exercises the language, plugins and player together. Authors can take different directions on their branches. A change to a branch does not update the other branches.

A **package** is a portable selection of files in one `.scape` file. It can travel without the repository. It has no Git history and does not install the author's player or plugins. A text package uses `book.txt`. A package for the player uses `scape.pal` and selected files from `content/`. Either can include [public ideas](apps/player/ideas.md).

## What runs the work?

The [player app](../apps/player/) is the software that reads and runs a Scape. It can schedule notes, draw a picture and generate controls from the expressions. `pnpm player` starts it. The word **player** can also mean the person who changes a Scape while it plays.

| What you want to do | Where the change belongs | Example |
| --- | --- | --- |
| Use an operation the player already knows | [Content](../examples/first-light/content/) | Write a synth patch, define a word or add a recording. |
| Give the language a new operation | [TypeScript plugins](../packages/plugins/) | Add a new voice or picture layer. Describe its inputs so the player can build controls. |
| Change a rule that many operations share | [Scape core](../packages/scape-core/) or [player app](../apps/player/) | Change how the reader resolves a name or how the player schedules notes. |

A branch can contain its own interpreter. The interpreter is the program that reads and runs expressions. If you change the meaning of an operation, a different player might give a different result. Declare the language version and the features your work needs in [scape.pal](../examples/first-light/scape.pal). Share the source branch if the work needs a custom player.

A patch can use several oscillators. The patch belongs in content. A plugin generates the sound of each oscillator. The player app decides when a note starts. The same files let people use the controls, edit the code or ask an agent to propose a change.

## How can someone reuse a part?

The file model comes from [Pal](../roots/pal-ts/). A file gives a value a name. For example, the expression `(+ 300 (* 1800 control/glow))` uses the value in `content/control/glow.pal`. A recording can also have a name that other expressions use.

Think of a spreadsheet. Two formulas can read the same cell. To copy one formula, follow the cells it reads. To find out what an edit will change, follow the formulas that read the cell. Those two lists can be different.

- **Take the whole work.** Start a branch from a particular commit.
- **Take a part.** Choose an expression or an asset. The [reuse tools](apps/player/reuse.md) find its dependencies. They calculate an ID for that part and its context. They show what the receiving Scape already supplies.
- **Take a capability.** Review the plugin code and include it in your player. Opening a package never installs a plugin.

A hash can identify a file without naming its location. It cannot tell you who owns the file or whether you may copy it. Keep a copy of the bytes or a way to get them.

## How does a person check a copy?

Jane can send Ben a package directly. She can also publish a release on an [XP Scapes node](../apps/node/). A node hosts Git repositories, packages and proofs. The [client](tooling/cli.md) works with Git and adds Scape commands for signing, checking and publishing. The [website](../apps/site/) can connect to a node that you choose.

Ben and Jane compare Jane’s person ID over a channel where Ben recognizes her. Ben can then check her public key log. For a release, Ben supplies his own record of the expected project, branch, owners and approval rules. The [viewer](apps/player/viewer.md) checks the proof against those records and the files. A signed copy may still be old. A saved release number and ID let Ben detect a return to an earlier copy.

The [companion](../apps/vault/) keeps contacts on your device. You choose the name for each contact. A friend can help you find an author. You decide whether to trust that author. A signature on a release leaves its contents readable. The private vault encrypts files for the recipients you select.

## What happens to the idea?

An author can share a prompt, explain a decision or reply to an earlier idea. Each public idea can identify an earlier work and one or more parent ideas. A reader can follow that history even when someone rewrites all the code. Keep private notes and chat transcripts outside the files you select for sharing.

See the [interactive guide](https://xpscapes.com/docs) for hands-on examples. The [player manual](apps/player/player.md) describes the language and the studio.

## Ideas FUTURE_TASK

- Let a Scape use hardware and data sources at the place where it plays.
- Let an organizer collect questions before an event.
- Let the people at an event change the experience together.
