---
id: language
order: 3
label: The Pal language
title: How does one value change sound and light?
---

# How does one value change sound and light?

Jane uses one number called `control/glow` to set the size of the eye and the tone of the synthesizer. A synthesizer, or synth, makes sound from electrical or digital signals.

1. Select **Play one bar**. You will hear four notes.
2. Move the slider to `0.8`. Watch the eye open.
3. Play the notes again. They sound brighter. Select **Reset** to return to Jane’s settings.

<!-- island:Demo -->

:::compare
**Think of a spreadsheet.** Two formulas use the same cell. Change the cell and both results change. In Iris, the two formulas use the same file.
:::

### Read a Pal file

Pal is the language Jane used to write Iris. Each `.pal` file contains one **expression**. An expression can be a number, a piece of text, a calculation or an instruction to the player.

The file `content/control/glow.pal` contains a number. To use it in another file, remove `content/` and the file extension. That gives you the name `control/glow`. The same rule gives a model at `content/assets/apollo.glb` the name `assets/apollo`.

<details>
<summary>Play your own recording in a Scape</summary>

1. Open [Explorer ↗](/explore){external}. Select **New Scape**, then **Pal expressions**. Give the Scape a title and select **Create in this tab**.
2. Open **Add a media file**. Choose a short sound you can share. Set the media name to `assets/bell`. The package keeps the original bytes, including metadata.
3. Select **Review media**. Check the path, size and hash. Choose **Keep change**. You have added the recording. Now tell the player when to play it.
4. Select **Review play/bell**. This expression plays the recording at the start of each bar. Select **Preview copy** to hear it, then **Keep change**.
5. Change the `level` control to adjust the volume. Choose **Download draft** to save both the recording and its instructions.

```pal title="play/bell"
(sample assets/bell :level 0.3)
```

Use the same steps with an image, 3D model or video. The editor suggests a layer for the picture. If the Scape already has a picture, add the layer inside its stack.

</details>

Select **control/glow** to see the number. Select **synth/prism** to see how the synth uses it.

<!-- island:Files -->

### Read the calculation

Pal uses Lisp syntax. Put the operation first and its inputs after it. Start with the innermost parentheses.

1. `(* 1800 control/glow)` multiplies the glow value by 1,800. At `0.55`, the result is 990.
2. `(+ 300 (* 1800 control/glow))` adds 300. The result is 1,290.
3. The synth uses this result as the **cutoff** of its filter. The filter reduces the level of frequencies above 1,290 hertz (Hz).

At `0.8`, the cutoff rises to 1,740 Hz. The filter lets more high frequencies through. That is why the sound gets brighter.

<details>
<summary>How does the player read a Pal file?</summary>

Open `scape.pal` in the example. This file gives Iris its title and declares `:language 2`. The player also uses Pal 2 if you leave out that setting. It stops if the file requests a different version.

Pal reads `1e-7` as the number 0.0000001. In a text value, `\n` starts a new line. Write `\\` for one backslash.

</details>
