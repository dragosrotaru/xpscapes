# The site

The public website of XP Scapes: a Next.js app, hosted on Vercel.

## Run

```bash
pnpm install
pnpm site
```

Open `http://localhost:3000`. For local links from an MCP client, run `pnpm --dir apps/site dev -H 127.0.0.1 -p 3492` instead. Use Node.js 24.7 or later with pnpm 10.29.3.

## Interactive guide

[Docs](src/app/docs/page.tsx) runs at `/docs` and renders the 16 single-source chapters in [docs/guide/](../../docs/guide/01-overview.md). [Manifesto](src/app/manifesto/page.tsx) runs at `/manifesto` and renders [docs/manifesto.md](../../docs/manifesto.md). A Scape can take any form. Jane makes a Scape called Iris. Ben can play it, check the files Jane approved and reuse the synth in his own project. Move the glow slider to hear the filter change and see the eye open. Use the full player to see the complete picture.

The guide offers three downloads for a signature check. The package contains the original Iris files. The proof contains a test signature. The trust file contains the expected owners, keys and approval rules. Use [the sample](src/modules/docs/_domain/sample.json) only for this exercise. The introduction example assumes the signatures and dates are valid. The [tests](src/modules/docs/_domain/evidence.test.mjs) cover edits, branch mismatch, rollback, mutual permission and exclusions. The MCP examples on `/tools` cover both packages and Mirage drafts.

## Check the CLI offline

The build creates `/verify.html` for [Tools](src/app/tools/page.tsx). Save it on a trusted device and open it in Chrome without a connection. The page loads its own styles and script. It reads the archive bytes without unpacking them. Its content security policy blocks network requests. The [build](tools/verifier.mjs) puts a hash of each inline resource in the policy.

**File checksum** compares a local archive with an expected SHA-256 digest. A digest from the same website can help detect damage in transit. Check it through another trusted channel if you are concerned about the site itself.

**Owner signatures** also takes an independently confirmed `policy1:` ID, a current trust file, a release proof and a description package. The checker accepts `software:xpscapes-cli` on branch `main`. It checks the release through the same `openRelease` function as Explorer. It then checks `statements/software.json` inside the signed package. The [software reader](../../packages/protocol/src/modules/release/_domain/software.ts) binds the product and sequence to that release. If an owner removed a signing device, **Later release proofs** can show the link to a later release the owner kept. The same checkpoint checks still apply. The archive stays separate. Its filename, size and SHA-256 must all match the signed description. The checker accepts archives up to 256 MiB, packages up to 4 MiB and proof and trust files up to 2 MiB each.

The website publishes a build checksum. It does not provide a signed CLI release or a trusted owner list yet. A valid offline check says which bytes the supplied owners approved. It cannot discover newer key removals or releases. Keep a current trust file with a checkpoint.

## Compare source files

Explorer and the offline CLI checker offer this step after verifying a release with a signed [`sourceTree`](../../docs/packages/protocol/tree1.md). In the [interactive guide](src/modules/docs/_components/SourceLab.tsx), compare a change to the tempo of Iris with a change to a file outside its package. Run the displayed Git command in the repository and choose the resulting `.tar`. Use a fresh output name. The reader compares one file at a time on the device. It never extracts links or runs code. The archive's commit comment cannot set the expected ID. The CLI download (`.tgz`) is a separate input.

The source archive limit is 5 GiB. The reader allows up to 100,000 files and folders, at most 1 GiB for one file and 4 GiB of file contents in all. It reads the archive once, keeps file metadata and streams each file through SHA-256. It uses the shared `tree1` path rules and sorts entries by their original path bytes. The comparison times out after ten minutes. Changing the file or stopping the check discards the result. The browser never updates trust or installs software on the strength of this comparison.

Use a clone with no `.git/info/attributes` file. Git export rules can change the contents. To check the commit directly use `xpscapes verify <package> --proof <proof> --trust <trust> --source <clone>`. A match confirms the archive holds the signed source tree. For a Scape, Explorer then runs `packageAgainstSource` on the verified manifest rows and the matching source listing. It shows up to 20 paths per category and counts any others. A difference leaves the signature and source ID results intact. The offline CLI checker does not reproduce a build.

## Explorer

Open [Explorer](src/app/explore/page.tsx) at `/explore`. Choose a local package, the Iris example or a release from a node. The browser reads a selected file in a worker. Only the player runs a Scape. Choose **New Scape** to write a page or start a Pal 2 package with a title. The editor can add and change Pal entries, change numeric controls or page text, and add a public idea. It checks syntax and links in the affected entries. Use the player to check the result. Raw edits keep the existing header and feature declarations. A browser draft has no Git history until you bring it into a project. Each review uses one copy of the package. Closing the tab discards edits you did not save or download.

**Save on this device** stores one version in the current browser profile. Choose **Keep change** before saving. **Saved drafts** lists the copies here. Each manifest ID has one entry. A new name for the same files updates the entry. Changing the files creates a second version. Opening a draft checks the package against its saved ID and checks the files inside. The copy has no saved owner approval.

**Compare two saved drafts** uses the same package reader. It checks each manifest ID and every file in a worker, one package at a time. The list shows changes by path. A renamed file appears as a removal and an addition. The total is the change in the size of the package. It includes the manifest and counts identical file data once. Previews are limited to 64 KiB per Pal or page file and 1 MiB per version. Media, programs and other files show byte counts and IDs. Comparison never opens a draft in the editor or runs its contents.

The browser stores all package bytes in IndexedDB, including media, public ideas, credits and any packaged programs. It also stores the draft name, ID, size and save time. It leaves out separate proofs, trust files and chat history. Anyone with access to this profile can read the drafts. **Remove version** deletes only the saved browser copy. Browsers can clear site data. Download a file to keep a backup. A [Vault snapshot](../vault/src/tools/backup.ts) covers the XP Scapes App’s local files. See [the recovery exercise](../../docs/guide/13-security.md) in `/docs#security` to test a copy without replacing the original Vault.

**Publish with Vault** rechecks the kept version and downloads a package named with the first 12 digits of its ID. The XP Scapes App opens this file locally. Compare the complete package ID before you publish. Explorer sends no request to Vault and never receives a signing key. The [publishing guide](../../docs/guide/12-hosting.md) is at `/docs#publish`.

**Curated venues** reads the [node directory](../node/README.md#curated-venues) on request. Each click checks up to 12 collections and 128 signed issues in total. Explorer downloads up to 16 issues per request and checks every signature and link before showing the latest selection. Changed or incomplete collections are skipped. **Next collections** resumes after the last collection checked. Each reply is limited to 2 MiB. The full action allows 48 MiB for histories and public key logs.

**Add a media file** accepts the image, sound, model and video extensions that the player supports. It preserves the exact file bytes. The reader checks the path, extension, size and entry name. Playback support depends on the file contents and the browser. After adding the file, select its name to review a sample player or picture layer. A borrowed expression includes the media it reads.

**Recover a Scape** at `/explore#recover` takes a signed registry package (up to 4 MiB), its proof and a separately checked registry trust file. The signed project ID must start with `registry:` and the package must contain `statements/nodes.json`. No public registry comes with this build. Choose up to four active servers with the `releases`, `mirror` or `seed` role. Supply the exact release ID and a trust file for the Scape. The worker checks a fresh challenge against each selected server key before reading its catalog. Each server has 45 seconds or until its entry expires, whichever comes first. Explorer checks the signed release against the local records and stops at the first verified package. A server that stores only Git history cannot supply a release package.

**Review public ownership records** is optional during recovery. The worker checks the server again, finds the exact release in its catalog and asks for the branch records. The review stops at the first matching response, even when the records disagree. You can discard those records or use them to check the Scape. The registry and the Scape each have their own trust file and their own set of later proofs. Choose the files in any order. Each set can contain up to 1,024 proofs of at most 2 MiB each and 32 MiB in total.

**Review ownership** starts with your trust file. Explorer checks each change against the previous owners’ rules. For a node release you can also ask for public records. The node can see the branch you request. Your files stay on this device. Explorer shows the operator’s choice beside the signed records. Only you can choose between competing changes. Download the file with your choice and select that file to use it.

**Check signature** checks the package and proof against the rules for that release. For a node release, the signed project, branch, release ID, sequence and package ID must match the listing. The result shows which owners could sign, where their rules started and any missing records. You can save a new trust file with a checkpoint at the verified release. Keep the old file until you have checked the new one. Editing a Scape creates a new package without the owner’s signature.

**Reuse** calculates the part ID with the shared reader. A remix keeps the receiving package's content and statements. It omits custom screens and adds a source record that the client can read. A saved reference identifies the part. Keep the source package too.

A reference names the exact package by default. After checking owner approval, you can include the project, branch and release. The worker verifies the evidence again before adding those details. A saved release record lets you compare the same release or its immediate successor. Keep the original file name. **Source credits** checks the file name, fields and bytes of each record. A valid record alone cannot prove the source author approved the remix. **Compare files** checks the original package against its recorded manifest and part ID. It compares paths and bytes for the selected part and its dependencies. This catches changes to formatting, comments and file extensions that can leave the part ID unchanged.

**Browse expressions** reads the list on request. Search by entry, repository, branch, title or complete part ID. When several releases share a part, you can choose which copy to inspect. The browser matches each listing to the selected node’s catalog. It ignores file bodies and addresses from the expression list. **Inspect part** gets the package from the catalog, checks its manifest and computes the part ID from its dependencies. A matching ID identifies the part. Use independent trust records to verify owner approval. The browser requests 200 entries at a time. It accepts up to 2 MiB per response and up to 8 MiB or 8,192 entries in total. You can still open a release directly if a node includes too much data.

A custom screen entry names a page. Its program files need a separate selection in the package. Explorer reports a missing page. The viewer decides which screen programs can run. A part reference for a screen entry covers the entry and its Pal dependencies only.

### Build with your own AI

To add a part, start a Scape with **Pal expressions** or open a Pal package. Select **Ask your AI for a new expression**. The prompt includes your request, the package ID and the language version. It omits the title, source and other files. After the reply, Explorer checks the new entry with the same reader as a manual edit. Check the result with **Preview copy** before you keep it.

Select a control, then **Ask your AI about this control**. Copy the prompt to a chat, use a browser model or send it to a local chat server that supports tool calls. Inspect the settings before you share them. **Review suggestion** uses the same preview as a manual edit. A request does not become a public idea.

To use a desktop MCP client, run `node apps/site/tools/mcp.mjs --package /absolute/path/to/iris.scape` from the repository root. For an AI app, use the full path to the script. The server reads one package at startup. The tools expose the manifest digest, Pal version and numeric control descriptions in that package. Names can include text from the author. Treat them as data.

- `scape_controls` accepts an optional `query` such as `cutoff` and an optional `offset`. Pass the returned `next` as the next offset until it is null.
- `scape_propose` checks `packageId`, control `id`, `value` and `mode` (`local` or `shared`). Paste the JSON result under the same control in Explorer. The editor checks the package and recalculates the effect. Only **Keep change** applies it to the copy in that tab.
- `scape_suggest_expression` takes `packageId`, `entry` and `expression`. It checks one Pal form without opening any other file. Explorer checks the proposed addition against the current package. It rejects missing dependencies and names already in use. Page packages omit this tool.

This mode cannot save a file or publish a release. Start the process again to select a new version. Without `--package` the server uses Mirage’s draft tools.

## What a visitor can keep from Mirage

The page plays [Mirage](examples/mirage/scape.pal). Its [selection](examples/mirage/selection.json) is the complete list of bundled files. The build never copies a working Scape from a creator branch.

**Learn More** starts the complete opening recording. The audio clock cues captions and the first downbeat of the flood. **Play sound** previews the opening on its own. The Ark is a fifth world in the editor. The guided story uses it for scene three. Its six passengers board in order from [passengers.pal](examples/mirage/content/ark/passengers.pal). The flood takes its twelve call signs from [patrol.pal](examples/mirage/content/ark/patrol.pal). The guided copy contains the recording. Independent story exports omit the recording and its accompaniment.

- **Save Scape** keeps the scenes, model, sound and mix. The homepage opens the saved scene. The general player plays the active scene with its own materials. It does not run the story interface.
- **Save offline page** puts a copy of the editor, score and renderer in an HTML file. It starts at the first scene. The file works without this site. Give executable HTML only to people who expect it. For an unknown author, use a trusted viewer and a data file.
- **Copy story link** puts the words, melodies and scene settings in a URL fragment. A browser history, clipboard or message can contain the whole story. The link uses the default mix. A loopback URL only works with a local copy of the site.
- Mirage stores its own draft as a versioned Pal expression in [story.pal](examples/mirage/content/story.pal). The optional `"guided"` string selects the four-scene introduction. Editing a scene directly creates an independent story.
- The page reads the bounded score and mix of an imported story. It uses its own trusted renderer, model and instrument definitions. A general Scape opens in an isolated viewer. A signature check needs a detached proof and a separate trust file.

## Authoring with AI

In Mirage, use **Create with AI**. The Mirage editor accepts drafts with words, tempo, light, pulse, space and sixteen notes. It can choose from five visual worlds. The [tools](src/modules/author/_domain/tools.ts) validate data. They cannot install a plugin, run model code, sign or publish.

- **Any chat app** copies a prompt. Paste a JSON story or a tool call to review it.
- An installed [browser model](https://developer.chrome.com/docs/ai/prompt-api) appears when ready. **Local model** sends a request to a user-selected loopback port at `/v1/chat/completions`. Use a model that supports tools. Configure the server for the exact website origin. Check where the server sends prompts.
- **Browser agent** appears when [WebMCP](https://developer.chrome.com/docs/ai/webmcp/updates) is available. Enable the tools for one session. A separate choice shares a copy of the current story. Stop and review the draft before applying it.
- For a desktop MCP client, use `node` with the absolute path to [tools/mcp.mjs](tools/mcp.mjs). The server speaks JSON-RPC over standard input and output. One process holds one draft. The optional startup arguments `--output new-story.json` select a new private file. The caller cannot select paths through tools. Open the JSON from the home page.
- Start with `scape_create`. Use `scape_read`, `scape_edit`, `scape_append`, `scape_move` and `scape_remove`. Scene numbers start at zero. The desktop server also offers `scape_link` for a local preview.

## Art

| File                                                          | Source                                                                                                                                                                      | Rights      |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| [Apollo head](examples/mirage/content/assets/apollo.glb)      | [Apollo Belvedere, KAS353](https://commons.wikimedia.org/wiki/File:Apollo_Belvedere_-_KAS353.stl), Statens Museum for Kunst, Copenhagen. Reduced mesh with baked occlusion. | CC0         |
| [Desktop](public/mirage.webp) and [phone](public/apollo.webp) | Stills from the WebGL renderer using that scan.                                                                                                                             | Same source |

The [opening recording](examples/mirage/content/assets/intro.mp3) (original file in [originals/](examples/mirage/originals/do-you-believe-in-fate-neo-no-why-not-because-i-don't-like-the-idea-that-i'm-not-in-control-of-my-life.mp3)) contains dialogue from _The Matrix_. The project owner supplied the file and confirmed permission to publish it with the XP Scapes homepage.

## How a change goes live

Vercel builds the public site from `main`. A push to that branch can change the live page. Other branches get previews. Check the preview and the intended words with the owner before publication.

## Brand

Read [identity.md](../../docs/brand/identity.md), the [manifesto](../../docs/brand/thesis.md) and the [record of approved words](../../docs/brand/changelog.md) before changing public text. Use XP SCAPES in public. The brand kit records the early language. The home page uses the words of its active Scape. The logo and typeface are concepts.

[The palette](public/brand/tokens.json) supplies the colours for [the site](src/app/globals.css) and [the welcome artwork](../../docs/assets/). Keep those copies in sync.

## Hosting

| Part          | Where                                                                                                                                           | What                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Site          | Vercel, project `xpscapes`                                                                                                                      | The build needs the folder `apps/site/` on the selected branch.                                          |
| Main domain   | `xpscapes.com`                                                                                                                                  | The public address of the site                                                                           |
| Other domains | `www.xpscapes.com`, and `xpscapes.net`, `.ca`, `.ai`, `.io`, `.org`, `.art`, `.live`, `.online`, `.space`, `.tech`, `.xyz`, each with its `www` | Vercel sends each one to `xpscapes.com` with a permanent redirect (308)                                  |
| DNS           | Cloudflare, one zone for each of the 12 domains (free plan)                                                                                     | `A` record of the domain: `216.150.1.1`. `CNAME` record of `www`: `f12f8f6266859d85.vercel-dns-016.com`. |
| Registrar     | Namecheap                                                                                                                                       | Each domain uses the Cloudflare nameservers `may.ns.cloudflare.com` and `stan.ns.cloudflare.com`         |
| Analytics     | Vercel                                                                                                                                          | The site does not load analytics scripts.                                                                |

- **The Cloudflare proxy must stay off for the two Vercel records** ("DNS only", the grey cloud). With the proxy on, Vercel cannot make or renew the certificate of the domain.
- **A new domain needs three steps:** add it to the Vercel project, add its zone with the two records in Cloudflare, and set the Cloudflare nameservers at the registrar.
- **Each Cloudflare zone also holds the mail records that Namecheap made** (5 `MX` records and 1 `TXT` record for mail forwarding). No mail forwarding is set up.

## Build and hosting

The Vercel project needs Root Directory `apps/site` and access to source files outside it. The build imports the player, synthesis plugins and shared code. [vercel.json](vercel.json) checks those paths. It includes the command line download only when its build tool exists and the archive matches the manifest and checksum.

The desktop link needs both `XPSCAPES_DESKTOP_URL` and `XPSCAPES_DESKTOP_SHA256`. Set them only for an available HTTPS release. The identity page links to the client and checks a public key log locally. It never asks for a PIN or a private key.

The editor sends no page analytics. It loads no model by default. The build writes the viewer, download checker, preview frame, demo package, offline template and any CLI files under `public/`. Git ignores those generated files.

Run `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` from this folder.
