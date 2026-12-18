# How one expression becomes an instrument

A player asks, “Can I open the filter on this pad?” Before drawing a slider, the player app needs to know what else will change. In Aurora, one possible answer includes the bells and the mist.

This page explains the design choices behind [the language](apps/player/player.md). The examples use the named Scape branches. You can try a similar edit in [Explorer](https://xpscapes.com/explore). Select **Try Iris** and follow the [steps for the filter](concept.md#try-one-change).

## A number can have two meanings

On `scape/aurora`, the pad in `content/band/pad.pal` plays `synth/veil`. The filter in that patch reads the following expression.

```lisp
(+ 300 (* 1800 control/light))
```

Light starts at 0.55. The filter opens to 1290 Hz. The player asks for 1740 Hz. Two edits give that sound at this instant.

| What the player means | What changes on disk | What else happens |
| --- | --- | --- |
| Open only this patch | In `synth/veil`, change 300 to 750. | Light stays at 0.55. Mist and bells stay as they were. Every instrument that uses Veil hears the new patch. |
| Increase the shared light level | In `control/light`, change 0.55 to 0.8. | The mist rises to 0.8. The bell oscillator's FM amount rises from 1.65 to 2.4. |

Now move Light back to zero. The first patch goes to 750 Hz. The second goes to 300 Hz. The choice changes how the instrument will respond tomorrow.

Run these commands from the repository root on `main`. If you have no Aurora checkout yet, run `pnpm work:scape aurora` first. The inspector reads the files in Aurora and leaves them unchanged.

```bash
aurora=$(pnpm --silent work:path aurora)
node apps/player/tools/scape.ts "$aurora/content" --entry control/light
node apps/player/tools/scape.ts "$aurora/content" --control 'synth/veil#/3:cutoff' --value 1740
node apps/player/tools/scape.ts "$aurora/content" --control 'synth/veil#/3:cutoff' --value 1740 --shared
```

The [edit code](../packages/scape-core/src/modules/scape/_domain/edit.ts) offers the shared choice when it can solve a linear expression for one numeric control within its limits. A moving source or several inputs can leave the player's intent unclear. A local adjustment can keep the original expression and add an offset. Replacing the whole expression with 1740 would disconnect the music from the picture.

## Inspect the same link in both directions

The [file inspector](../packages/scape-core/src/modules/scape/_domain/inspect.ts) answers two different questions about the same files.

- **What must travel with the pad?** Follow what the pad reads. The export contains `band/pad`, `synth/veil` and `control/light`. The receiving Scape supplies the tempo, key and plugins.
- **What will change if I move Light?** Follow the entries that use Light. This reaches the picture, two synth patches and the instruments that play them.

The bells belong in the impact preview. They do not belong in the pad export. A tool that confuses the two directions either misses an effect or copies too much of the piece.

A control ID includes the entry and a path inside its expression. In the example, `/3` identifies the filter block. Adding an oscillator before it can change that path. A person can share the branch, commit and entry name. An agent can read the current control ID again before it proposes an edit.

## The same movement can play different roles

On `scape/inhale`, `control/light` calls `(breath)`. The word has a four-bar default. The pad, bells and mist follow the same value. On `scape/ebb`, the same word has different callers.

| Caller in Ebb | Expression | Result |
| --- | --- | --- |
| Ocean swell | `(breath :length 8)` | The water rises and falls over eight bars. |
| Filter cutoff | `(+ 550 (* 2500 (breath :length 8)))` | The sound opens as the water rises. |
| Mist | `(* 0.45 (- 1 (breath :length 8)))` | The mist clears as the water rises. |
| Upper oscillator | `(breath :length 2 :depth 0.25)` | Four smaller cycles fit inside one wave. |

The definition supplies a movement. Each caller decides its speed, direction and scale. Changing a default affects calls that inherit it. An explicit argument belongs to that call. This is why the board separates **Default settings** from a call's own controls.

The two branches each hold a copy of the word. A later edit in Inhale leaves Ebb intact. To carry an improvement across, review and take the change explicitly.

## Generated controls need meaning

A number such as 0.4 could mean seconds, gain or a position in a recording. The operation that consumes it can supply a range, a default and a unit. The expression tells the board where the value came from. The player app knows when to apply the edit.

- In [the synth reader](../packages/plugins/synthesis/patch.ts), the same parameter declarations drive validation and the controls. A note takes its patch when it starts.
- In [the rings plugin](../packages/plugins/rings.ts), a layer supplies its options and the code for the picture. The picture can follow a shared value on every frame.
- A [Lisp word](../packages/scape-core/src/modules/lisp/_domain/words.ts) can declare its own inputs. A new word with a length in bars gets a control without a new panel in TypeScript.

The board can display different controls for each piece. The player app still supplies the window, transport actions, editors and rules for known forms. A position on the screen can have a different value at every pixel. One slider cannot report a single current number for that expression. The code view keeps the source accessible.

## A performance can become editable content

A slider movement has a shape and a duration. [Record move](../packages/scape-core/src/modules/scape/_domain/gesture.ts) writes the shape as arithmetic over `bars`. A slower tempo stretches that movement with the music. A player can read the result, change it or reuse it as input to a different expression.

An audition stays in one window. **Keep edit** checks the source and the expected linked entries before it writes. Ordinary board edits write directly to the working files. Git records a version when the author commits. The [published branch](workspaces.md#share-a-branch) lets a second person fetch that version. It does not capture the current beat, a pending audition or the state of the speakers.

## How to decide what to share

[Pal](../roots/README.md) made a file path a name that different tools can use. In Scapes, an editor, a player and an agent can point to the same entry. They can disagree about how to present it and still agree on the proposed change. The board and the command line both use the same inspection and edit functions.

A useful design test is to remove the original piece from the example. If the idea still makes sense as a word or patch, it belongs in content. If it requires a new sound generator or drawing operation, it belongs in a plugin. If every operation needs the same rule for timing, inspection or editing, the rule belongs in the player app.

A commit of the whole branch preserves the combination that worked. Sharing a smaller part has a different purpose. It lets another artist make a different choice with the same material.

## Open questions FUTURE_TASK

- **Stable references.** A reference to a filter could survive a change in the order of the blocks. It would need to distinguish two identical filters and detect when one disappears.
- **Richer controls.** A chord can use a keyboard. A route through a scene can use a path. A common description of units, time and dimensions could let several editors present the same expression.
- **One proposal across several entries.** A player could compare two whole arrangements and keep a group of related edits together. The current audition writes one entry at a time.
- **Portable requirements.** An exported patch could declare the plugins and media rights it needs. A receiving Scape could explain what it can play before it imports the patch.
