# Open a Scape without a server

To open a local package in your browser, go to [Explorer](https://xpscapes.com/explore). You can inspect parts and download your edits there.

For an offline copy, build the viewer from a trusted copy of the player. Run these commands from the project root.

```sh
pnpm --dir apps/player viewer
```

Open `apps/player/dist/viewer.html` in any modern browser (WebGPU or WebGL 2), or play verified Scapes in one click inside the isolated **Play** tab of the local Vault companion app. Choose a `.scape` file. Press **F**, click **Full screen**, or double-click the canvas to fill the display. To check a particular release, paste its expected manifest digest before you select the file. Get that digest from a trusted source. A digest inside the package checks for damage. It cannot identify the author or tell you if a release is current.

The viewer keeps controls in memory. **Open another file** ends the session. The viewer includes its own clock and model worker. It needs no local server. Build it again after `pnpm build`, which replaces `dist/`.

## Check owner approval

Open **Verify owner approval** before you choose a package. Choose your own trust file and the release proof. Keep the trust file separate from the package. If you accept owner records from an unknown source, that source can select the owners. Use only their public keys. Keep secret keys out of both files.

You can also run this command from the project root.

```sh
node apps/player/tools/package.ts verify night.scape night.proof.json my-trust.json
```

- The proof is a JSON object with `bytes` (the release bytes in base64) and `signatures` (a list of `{person, key, signature}`). Each signature covers the release that names the manifest. The proof travels outside that manifest.
- Your trust file contains `project`, `branch`, `policy` and `logs`. The policy identifies the owners and the number of approvals required. The first policy omits both `version` and `chain`. Later policies include both. A policy can require additional key types through `requiredSuites`. Each key log contains signed entries in order, with base64 `bytes` and a list of `signatures`. Use the latest logs you trust.
- You can add a `checkpoint` with the `id` and `sequence` of the last release you accepted on this branch. The viewer accepts the same release or its direct successor. If two releases have the same number, the next signed release can settle the split by naming both IDs, including the one you saved. The viewer rejects gaps, older releases and unresolved conflicts. It leaves your checkpoint unchanged. A newer release can exist elsewhere.
- The reader checks [public ideas](ideas.md) and shows parents before replies. Owner approval covers the selection. It does not identify each writer.

## Choose the files

Create a JSON file outside the work. List each path that you want to share. Use paths from the root of the selected checkout. For example, a small Scape can have this list.

```json
["scape.pal", "content/picture.pal", "content/scene.pal", "content/scene/sky.pal", "statements/idea.json"]
```

```sh
node apps/player/tools/package.ts pack night.scape /path/to/night selection.json
node apps/player/tools/package.ts check night.scape
```

The first command prints the manifest digest. To compare the file with that value later, add it after the file name in the second command. The check lists the selected paths and the programs. The writer refuses to overwrite a file.

- Review the list and the contents. An explicitly selected file can contain private text. The writer never searches Git history or adds a missing dependency.
- Select `scape.pal` and the needed entries and media under `content/`. For a text work instead, select a UTF-8 `book.txt`. Either can include individual public records under `statements/` with a `.json` suffix. The viewer offers these records as downloads.
- A screen needs its own selection under `public/screens/<name>/`. The viewer opens it only after a click. It supports simple HTML, a local style sheet, local PNG files and one script with a digest that the host reviewed. An unsupported screen stays closed. A package cannot add a trusted script.
- The local format accepts up to 8192 paths, 64 KiB per entry, 2 MiB of manifest data and 256 MiB total. It reads the package into memory. A screen has a separate 32 MiB limit.

## File layout

The header holds the eight ASCII bytes `XPSCAPE1`, the manifest length as a four-byte unsigned integer in big-endian order and the 32-byte SHA-256 digest of the exact manifest bytes. The manifest is a UTF-8 JSON array of `[path, "sha256:<hex>", byteCount]` rows in ascending ASCII path order. The writer uses no extra spaces. The package stores each distinct file body once, in order of first use. The reader checks the size and hash of every body. It rejects duplicate paths, ambiguous entries and trailing bytes. Release signatures are separate from this transport.
