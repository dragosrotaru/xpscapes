---
id: agents
order: 15
label: Ideas, AI and MCP
title: How do you share the idea behind a change?
---

# How do you share the idea behind a change?

The file history shows that Jane changed glow from `0.55` to `0.8`. Why did she do it? Jane can write down her idea and share it with the work. Ben can then reply to the idea even if he uses none of Jane’s code.

:::compare
**Think of the parents of a Git commit.** A commit can point back to earlier commits. An idea can point back to one or more earlier ideas. The same idea can appear in two projects with unrelated code.
:::

### Choose what to share

In the [writing example](#writing), you choose the words in your reply. The example puts those words and the ID of Jane’s idea in a separate file. The viewer can follow that ID to show Jane’s idea first.

Keep private chats and journals outside `statements/`. The client includes supported records from that folder when it creates a package. A file name like `private.json` cannot make a file private.

<details>
<summary>Read two linked ideas in code</summary>

The function `publicIdea` returns the file contents and a path such as `statements/idea-<hash>.json`. The file name uses the hash of the contents. An optional `work` field can identify another public package.

```bash title="Source folder / try this example in memory"
node --input-type=module <<'JS'
import { publicIdea, readIdeas } from './packages/scape-core/src/modules/package/_domain/ideas.ts'
const a = await publicIdea({ text: 'Open the eye when the room goes quiet.' })
const b = await publicIdea({ text: 'What if it opens a page of a book?', parents: [a.id] })
const files = new Map([[b.path, b.bytes], [a.path, a.bytes]])
console.log(await readIdeas(files))
JS
```

The code gives the reader the reply first. The output still shows Jane’s idea first because the reply names it as a parent. Remove the parent from the list of files and the check fails. This example writes nothing to disk.

A signature on a release covers the set of ideas the owners included. It cannot tell you who wrote each line.

</details>

### Start a Scape with your AI

In [Explorer](/explore), select **New Scape**. Choose **Pal expressions**, give the Scape a title and select **Create in this tab**. Open **Ask your AI for a new expression**. Try “Add a picture of glowing rings.” The prompt includes your request, the package ID and the Pal version.

Read the prompt. Copy it to your AI, or choose a model on your computer. With a chat app, paste the JSON reply and select **Review suggestion**. The editor checks the expression and its references. It refuses to replace an existing entry. Choose **Preview copy** to see how the picture looks.

If you like the result, select **Keep change**. The controls come from the expression you kept. You can add another part or change a control. Before closing the tab, save the version in this browser or choose **Download draft** for a separate file.

### Use your own AI to propose an edit

Open [Explorer](/explore) and select **Try Iris**. Select `synth/prism` and its cutoff. Choose **Ask your AI about this control**. Ask “Set the cutoff to 1740 Hz and leave the picture alone.”

Copy the prompt to a chat and paste the JSON reply into Explorer. Select **Review suggestion**. A local edit should change `content/synth/prism.pal`. If the suggestion changes `control/glow`, the eye will change too. You decide whether to keep it. Your request stays out of the package.

To edit a folder directly, [connect your AI to the player](/tools#live-mcp) with `xpscapes mcp`. For example, `scape_history` lists edits and `scape_undo` records a new edit that reverses an earlier one.

The [package tools](/tools#package-mcp) let a desktop AI client work with a file you choose. `scape_controls` lists the numeric controls. `scape_propose` returns a suggested change to a control. `scape_suggest_expression` proposes a new Pal entry. Paste the result into Explorer. The package ID works like a version number on a database row. If the version changed, the editor stops you from using an old reply.

On the [homepage](/), select **Create with AI**. Copy the prompt into a chat and paste the reply back for review. You can also use a supported browser model or connect a local model. Check which text your AI service receives before you send it.

The **Model Context Protocol (MCP)** lets an AI program request actions from another program. The receiving program lists the actions it supports and the input each one needs.

:::compare
**Think of an API call.** A client sends a method name and arguments. The server checks them before it performs the action. In the [Mirage example](/tools#mcp), `scape_edit` can change a draft. It has no permission to publish a release.
:::

Mirage defines the format of its drafts. Another Scape can use different tools. Review the result before you apply it. Anyone who gets a Mirage preview link can read the draft text.

<details>
<summary>Check an AI reply without running a model</summary>

The grammar tool describes the inputs the player accepts. It can check a number, a picture or a synth. The first command prints the rules for a picture. The second supplies a sample reply.

```bash title="Source folder / check the picture instructions"
node apps/player/tools/grammar.ts --target picture --schema
printf '%s\n' '[{"layer":"mist","amount":"kick"}]' | node apps/player/tools/grammar.ts --target picture --check
```

Look for `(stack (mist kick))`. The tool converts the picture to graphics code without drawing a frame. This tells you that the player understands the proposal. You still decide if you want the result.

</details>

### Give an assistant limited permission

Suppose Jane wants an assistant to sign up to five draft proposals in three days. Jane can sign a **delegation**, a record that gives the assistant’s key that permission.

Use `xpscapes delegate grant --help` to see the options. Each proposal has a number. The reader checks the signature, the type of work, the number and the date. With `--accept`, the reader can detect another proposal that reuses a number.

This permission cannot approve a release, record a meeting, change contact permissions or replace Jane’s keys. A separate branch keeps edits apart. It cannot stop a program from reading files that its operating system account can access.
