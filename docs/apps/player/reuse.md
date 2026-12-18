# Try an expression in another Scape

Run the commands from the root with a trusted copy of the harness. Use local [packages](viewer.md) that you have permission to use. These commands do not contact the source, change a checkout or start a program.

## Use an exact copy

Choose an entry or media name. Give the expected manifest digest from a trusted source. Replace `DIGEST` with the full value including `sha256:`.

```sh
node apps/player/tools/reuse.ts inhale.scape synth/veil --pin DIGEST --into aurora.scape
```

This is a static reference (`@static`). The report names the files that the expression reads. It shows what changes in the receiving Scape and the entries that read those names. For example, the same synth can use a constant light in one Scape and a breathing light in another. The second copy needs the word for the breath.

Use `--preview trial.scape` with `--into` to write a new file. Open the copy in the viewer. Compare it with the original. The preview keeps the receiving settings such as the key and the tempo unless the expression reads them directly. It omits the programs and statements of both packages. It has no signature. Both packages must use the same language. The tool refuses to overwrite a file.

The closure ID covers the selected entry, the entries and media that it needs, its signals and the context in the source. The ID has two versions. `closure2:` also covers the name of the selected entry and the extension of each media file. The tools read both versions and compare an ID with the ID of the same version. They write `closure1:` until each reader takes `closure2:`. The [closure vectors](../../../packages/scape-core/conformance/closure/README.md) fix both versions. If `contextChanged` is true, the same files can behave differently in the receiving Scape. Check shared controls before you adopt a change. The report of affected entries follows explicit reads. Changes to a setting such as tempo can affect other entries too.

## Check a later release

For a dynamic reference (`@dynamic`), supply the [release proof and your own trust file](viewer.md#check-owner-approval). Save the reference separately. Keep a local copy of the package or the preview for playback. The saved reference contains IDs. Keep the media separately.

```sh
node apps/player/tools/reuse.ts one.scape synth/veil --proof one.proof.json --trust my-trust.json --save first.json
node apps/player/tools/reuse.ts two.scape synth/veil --proof two.proof.json --trust my-trust.json --saved first.json --into local.scape
```

The second command accepts the same release or one direct successor from the same project and branch. A change to an unrelated entry does not change the closure. If the closure changes, the command reports an available update. Add `--preview` and a new file name to audition it. Use `--save` with a new name to keep a new reference. No update happens during playback.
