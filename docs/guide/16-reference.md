---
id: reference
order: 16
label: Troubleshooting
title: What went wrong?
---

# What went wrong?

<details>
<summary>I see the picture but hear no sound.</summary>

Select **Play** in the studio or **Play one bar** in this guide. Check whether the browser tab is muted. Check the output device, master volume and instrument level.

</details>

<details>
<summary>The studio looks different from the homepage.</summary>

On `main`, `pnpm player` opens First Light unless you choose another Scape with `XPSCAPES_SCAPE`. The command `pnpm site` starts the website. Its homepage runs Mirage with a custom editor and WebGL 2 graphics. The full player uses WebGPU. If it cannot draw the picture, check whether your browser supports WebGPU and the player supports the required effects.

</details>

<details>
<summary>The terminal cannot find a file under apps/.</summary>

Open the [full source folder](#source). Check that it contains `apps/player`. A standalone project like River uses the installed client. It has no copy of the player tools.

</details>

<details>
<summary>A part sounds different after I copy it.</summary>

Compare the tempo, musical key and scale in the two Scapes. Check the files the part reads. Preview the part in the receiving Scape before you keep it. See [Storage and reuse](#reuse).

</details>

<details>
<summary>Which files should I send?</summary>

For playback, send the `.scape` package. For a signed release, include the proof. Help the other person check your public ID separately. To share a custom player or the history of changes, share the source branch. Review any executable code before running it.

</details>

<details>
<summary>The signature check failed.</summary>

Check that the package and proof came from the same release. Compare the branch, owner IDs and approval rules with the ones you saved. Keep your last accepted copy. Contact the owners before replacing any trusted records. [Try the five example checks](#releases) to see why a check can fail.

</details>

<!-- island:DocsNextLinks -->
