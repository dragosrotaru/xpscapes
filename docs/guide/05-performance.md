---
id: performance
order: 5
label: Sound and picture
title: How does Iris play a note?
---

# How does Iris play a note?

In the [Iris file list](#language), open `band/keys`. The name `synth/prism` selects the sound. The numbers after `:notes` tell the player which notes to play.

1. **Read the rhythm.** Iris divides one bar of music into 16 steps. At 120 beats per minute (BPM), each step lasts 125 milliseconds. A dot is a rest. A zero plays the first note of the scale.
2. **Set the duration and level.** The setting `:gate 3` holds the note for three steps. The setting `:level 0.45` controls the volume of the keys.
3. **Make the sound.** Open `synth/prism`. Two oscillators generate repeating waves. The filter changes the tone. The envelope controls how the volume rises and falls during each note.
4. **Draw the picture.** Open `picture`. The formula `(+ 0.1 (* 0.2 control/glow))` sets the eye size. At `0.55`, the result is `0.21`. The `stack` operation combines the eye, rings and mist.

The eye above illustrates the calculation. To see all the layers, select **Open in player** in the [package example](#reuse). The full player uses WebGPU to draw the picture.

<details>
<summary>Where to find the playback code</summary>

The audio clock and mixer are in `apps/player/src/modules/audio`. The studio handles file changes in `apps/player/src/modules/studio/live`. The code that reads Pal and converts a picture into instructions for the graphics processor is in `packages/scape-core/src/modules/lisp`.

</details>
