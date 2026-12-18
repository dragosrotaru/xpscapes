---
id: extensions
order: 9
label: Plugins and players
title: What if the player lacks a feature?
---

# What if the player lacks a feature?

Ben wants to change the way Iris sounds. First he decides what needs to change.

Content
: To mix two existing sounds, edit the Pal files. To repeat a calculation, give it a name in `content/words/`. Other expressions can use that name.

Plugin
: To add a new way to generate sound, write a TypeScript module that implements the operation. We call this module a plugin. Other Scapes can use it once their players include the plugin.

Harness
: To change how the player keeps time for every instrument, change the harness on your branch. The branch can also include a different interpreter, the program that reads and runs expressions.

### Tell the player which features you need

A **capability** is a feature with a name and version. For example, `layer/rings@1` means version 1 of the rings effect. Put the features the Scape uses in `:used`. List the ones it cannot play without in `:requires`.

```pal title="Example scape.pal / rings required, synth optional"
(scape "River"
  :language 2
  :used (layer/rings@1 voice/synth@1)
  :requires (layer/rings@1))
```

A player that supports rings meets this requirement. A player that can only play audio lacks the required layer. Each player lists the features it supports in a **profile**. A player that runs without a display or controls hardware must supply its list explicitly.

:::compare
**Think of [peer dependencies in npm](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#peerdependencies).** A plugin can specify which version of a host library it needs. Here the Scape specifies what it needs from the player. Opening the file never installs a plugin.
:::

<details>
<summary>Add an operation to the player</summary>

1. Read `packages/plugins/rings.ts`. Its default settings give the controls their names and starting values. The function `c.number` accepts a number, a calculation or a link to another value.
2. Give the new operation a unique name. For a visual layer, check the inputs and return code in WGSL, the shader language for WebGPU. A shader tells the graphics processor how to draw the image.
3. For a new instrument, implement `play`. Give each adjustable value a name, default and limits. The player supplies the values in `note.parameters`.
4. Register the module in `packages/plugins/index.ts`. Rebuild the player. Test the default setting and a setting that reads a file. Share the module with its tests.

Review the code before you run a custom player. Two different interpreters can read the same language. Changing the interpreter does not require a new project or a new history.

</details>

<details>
<summary>Give a Scape its own screen</summary>

Use the package tool in the source folder to include `public/screens/<name>/index.html` and its local files. Put each file in the selection list. The client command `xpscapes pack` omits these screens.

The viewer gives each screen a button. It opens the screen in a separate browser frame and accepts a limited set of HTML. It can run a script only if the script’s hash appears in the reviewed list in `screen-policy.ts`. The author’s signature cannot grant that permission.

</details>

<details>
<summary>Run a calculation in a worker thread</summary>

A **Space** gives different programs the same way to run a calculation. Give it the package, the expected manifest hash, the name of the expression and any live inputs. It returns a number or a hash of the graphics code.

The local provider runs in the current process. The worker provider uses a new Node.js worker thread and stops it after ten seconds. Both have the same file permissions as the calling program. A worker cannot protect your files from untrusted code.

</details>
