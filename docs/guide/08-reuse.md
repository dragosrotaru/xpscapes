---
id: reuse
order: 8
label: Storage and reuse
title: How can Ben reuse one part of Iris?
---

# How can Ben reuse one part of Iris?

Ben wants the sound of Jane’s synth in his own Scape. The file `synth/prism` uses `control/glow`. We call glow a **dependency** because the synth needs it. Ben can take both files without taking the picture.

### See which changes affect the sound

A **hash** is a value that a program calculates from data. XP Scapes uses hashes as identifiers (IDs). The first ID below covers the files in Iris. The second covers the synth and what it needs.

1. Change **tempo**. Only the package ID changes. The synth definition does not use tempo.
2. Change **control/glow**. Both IDs change. The filter uses that value.
3. Turn on **Show glow in the picture**. This adds a text layer to the picture and lists it in `scape.pal`. The synth ID stays the same. Open [the file list](#language) to see the new expression in `picture`.
4. Select **Open in player**. Under **Shared controls**, move **Glow**. Watch the eye, the label and the filter cutoff change together. The label rounds the value to two decimal places.

<!-- island:PackageLab -->

Changes in the player last until you close it. To keep a setting, choose it here and select **Download iris.scape**. The package contains all six files and has no signature. The glow slider here also updates the [earlier example](#language).

### Try the synth in another Scape

1. Open [Explorer](/explore){external}. Select **Try Iris** to open Jane’s original version.
2. Select **synth/prism**. Expand **Reuse synth/prism**. You can see which files the synth needs.
3. Under **Receiving Scape**, choose the edited `iris.scape` file you downloaded above. If you changed glow, you will see which files would change when you copy Jane’s synth.
4. Select **Open preview** to try the result. Choose **Save remix** to keep a separate package.

The remix keeps the receiving Scape’s ideas and adds a record of the part you borrowed. It leaves out custom screens. A source record helps you trace a part. You still need permission to reuse it.

<details>
<summary>Did the borrowed part change?</summary>

Jane publishes a second release of Iris. She changes the tempo and leaves the synth and glow alone. The package ID changes. The part ID for `synth/prism` stays the same. If Jane changes `control/glow` in the next release, the part ID changes too.

1. Open a signed release in [Explorer](/explore) and check owner approval with your own trust file.
2. Select the part and open **Reuse**. Choose **Include the project, branch and release in the source record**. Select **Save reference**. Keep its original file name.
3. Open the next release. Check its approval and select the same part. Turn on the same option. Choose your saved file under **Earlier source record**.

Explorer accepts the same release or its immediate successor. If you skipped one, check the missing release first and save its reference. The comparison leaves both copies alone.

To see which parts a remix credits, open the remix and expand **Source credits**. The record identifies the original files. The person who made the remix may have changed them.

</details>

<details>
<summary>Which files changed in a remix?</summary>

In Explorer, open the remix. Under **Source credits**, choose **Compare files**. Select the original `.scape` file. Explorer checks its package ID against the saved record before it compares the part.

The part ID treats extra spaces and comments as equivalent. It includes media bytes and the name a Scape uses to find a file. It leaves out the extension. For example, `bell.wav` and `bell.mp3` with the same bytes can give the same part ID. The extension can change how a player opens the file.

Compare files checks the paths and bytes for the part and the files it reads. For the exact release, check the manifest ID and owner approval.

</details>

### Why one expression has several IDs

Suppose Jane adds a space between two numbers in a formula. The file changes, but the calculation stays the same. Now suppose she edits the file that the formula reads. The calculation can give a new result even though the formula looks the same.

`sha256:`
: Identifies exact bytes. A package includes a sorted list of file names, sizes and hashes. We call this list the **manifest**. The package ID is the hash of this list.

`form1:`
: Identifies the expression after the reader has interpreted its syntax. Extra space between numbers does not change this ID. Changing the value of a file the expression reads does not change it either.

`closure2:`
: Identifies the expression together with its dependencies and the settings it needs. This group is a **closure**. The ID accounts for the language, other expressions, media and inputs such as the clock.

:::compare
**Think of a [Docker image digest](https://docs.docker.com/dhi/core-concepts/digests/).** A tag such as `latest` can point to a newer image tomorrow. A digest identifies one image. In XP Scapes, a branch can move. A saved manifest hash, or **pin**, lets you check one package.
:::

A hash lets Ben check a copy once he has it. He still needs access to the files and permission to reuse them. He should also listen to the result. A part can use the tempo, scale or key of the Scape that plays it.

<details>
<summary>Copy a part or check for an update</summary>

Run these commands from the [full source folder](#source). This example uses Mirage, the homepage Scape. First read the list of files that will go into the package.

```bash title="Source folder / inspect the list"
cat apps/site/examples/mirage/selection.json
```

```bash title="Source folder / check a package and save a reference"
out=$(mktemp -d)
src=apps/site/examples/mirage
pin=$(node apps/player/tools/package.ts pack "$out/mirage.scape" "$src" "$src/selection.json")
node apps/player/tools/package.ts check "$out/mirage.scape" "$pin"
node apps/player/tools/reuse.ts "$out/mirage.scape" words/tide --pin "$pin" --save "$out/tide.json"
node apps/player/tools/space.ts worker "$out/mirage.scape" "$pin" picture
```

Look for `pinMatched` with the value `true`. The reuse command writes a reference to `words/tide` in `tide.json`. It saves IDs. Keep the actual package too. The final command checks the picture in a separate worker and returns a hash of the graphics code.

A **static reference** (`@static`) selects one exact copy. A **dynamic reference** (`@dynamic`) lets you check a later signed release. You supply the release proof and the owner records you trust. With a saved reference the tool accepts the same release or the next one in order. Playback never updates the part automatically.

To get editable files, try this example with an unchanged copy of First Light. It exports the glow control and the definition of `swell` into a new folder.

```bash title="Source folder / export two files from First Light"
out=$(mktemp -d)
node apps/player/tools/scape.ts examples/first-light/content --entry control/glow --export "$out/glow"
echo "$out/glow"
```

</details>

<details>
<summary>How HyperFS stores large files by content</summary>

Two Scapes can give one recording different names. HyperFS identifies the recording by the SHA-256 hash of its bytes and its size. This is **content-addressable storage**. The local store keeps one copy of each distinct file.

The tool uses the same short text pointers as [Git LFS](https://git-lfs.com/). Each pointer contains the file hash and size. Here the tool puts the media in a folder on your computer. It does not change Git settings or upload anything.

```bash title="Source folder / store and restore Mirage media"
store=$(mktemp -d)
src=apps/site/examples/mirage/content
node apps/player/tools/assets.ts pack "$src" "$store/pointers" --store "$store/objects"
node apps/player/tools/assets.ts restore "$store/pointers" "$store/restored" --store "$store/objects"
diff -qr "$src" "$store/restored"
```

The first command after setup copies the content folder and replaces media files in the copy with pointers. Restore reads each pointer, fetches the file and checks the size and hash. The final comparison prints nothing if all files match.

Keep this copy private. It includes other files from the content folder, including any private notes. A developer can connect another store by implementing `add` and `get` in `StorageBackend`.

</details>
