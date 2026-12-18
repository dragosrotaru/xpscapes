---
id: controls
order: 4
label: Generated controls
title: Where does a slider come from?
---

# Where does a slider come from?

Jane wants to turn down the keys without changing the eye. She needs a control for the volume of the keys. The glow slider changes both sound and picture.

In the [Iris file list](#language), select `band/keys`. Find `:level 0.45`. The player knows that `level` controls volume. The code for the instrument gives the studio the range of permitted values. The studio uses that information to draw a slider.

:::compare
**Think of a form that a program builds from a schema.** A form can use minimum and maximum values to set the limits of a number field. The studio uses the instrument settings to build controls. A Scape can also have its own interface.
:::

### Find out what else will change

Reads
: Which files does this part need? Select `synth/prism`. The synth reads `control/glow`. Ben needs both files to copy the sound.

Used by
: Which parts depend on this file? Select `control/glow`. The list includes the picture, the synth and the keys that play the synth.

In this guide, edits stay in the browser until you download a copy. In the studio, a slider can write to the file. Use **Audition** to try a change first. Select **Keep edit** to save it.

If the studio cannot read a new expression, it shows an error. It continues to play the last version it could read. Correct the file and save it again.

<details>
<summary>Try a control that changes with time</summary>

From the [full source folder](#source), try First Light in `examples/first-light/`. Its `control/glow` file contains `(swell)`. The file `content/words/swell.pal` defines how glow changes as the music plays.

```bash title="Source folder / preview two settings in First Light"
src=examples/first-light/content
node apps/player/tools/scape.ts "$src" --entry control/glow --bars 2
node apps/player/tools/scape.ts "$src" --control 'control/glow#@swell:length' --value 8 --bars 2
```

Both commands read the value at bar 2. The first gives `0.85`. The second extends the cycle to eight bars and gives `0.5`. Neither command changes your files.

</details>
