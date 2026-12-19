---
id: hosting
order: 12
label: Hosting and mirrors
title: Where can Ben get another copy?
---

# Where can Ben get another copy?

Jane can send the files to Ben directly. She can also put them on an **XP Scapes node**. A node is a server that stores projects, releases, public key logs and encrypted files. This website can connect to a node. Running the website alone does not start one.

### Publish a Scape from Explorer {#publish}

You can send a `.scape` file directly to another person. To put a signed version on a node, use the Vault companion. You need a [signing identity](#people), your hardware key and a node where you can publish. The website cannot use your key. You choose the file in Vault.

1. In [Explorer](/explore), keep your edits. Check **Package ID and file list**. The release makes every listed file public, including any media, ideas or screen programs in the package.
2. Open **Publish with Vault**. Choose **Download for Vault**. The name starts with `scape-` and part of the ID. Keep the tab open.
3. In Vault, open **Scapes**. Under **Option A**, choose the downloaded file and open **Files to publish**. Vault checks the package on this device.
4. Copy the full ID starting with `sha256:` from Vault. Paste it into Explorer under **Publish with Vault**. If the IDs differ, choose the correct file in Vault. Two downloads can have the same filename and different contents.
5. In Vault, enter the repository name and the node address. Use a new name for a separate project. Reusing an existing repository can add a release to its history. Check both fields, then choose **Publish Scape**. Follow the prompts on your hardware key.
6. When Vault reports success, compare the manifest ID with the original package ID. Keep the release ID starting with `stmt1:`. Use it to find this release again.

Think of the package as an archive. The package ID identifies its files. The release ID also covers the project, branch, sequence and other details the owners approved. The same package can appear in two different releases. The companion accepts files up to 256 MiB. A node can set a lower limit.

### Find a release on a node

1. Ask Jane for the server address. In [Explorer](/explore#node), enter an address such as `https://node.example.org`. Replace the example with the address Jane gave you. Leave out any path after the host name.
2. Select **Connect**. The server returns its catalog, a list of available projects and releases. The server can see your requests.
3. Open a repository and choose a Git branch. Each branch holds one Scape. The node lists a project ID and a release branch ID for it. That pair identifies the Scape in signed releases, even when the Git branch has a different name.
4. To see which approval rules the server uses today, select **Read node’s ownership report**. For example, Jane may have handed Iris to a new owner since your last visit. Compare the policy ID on the server with the one you saved. If the server lists competing changes, ask the owners which one they approved. Opening the report leaves your trust file unchanged.
5. Select a release and choose **Open in player**. The viewer asks for [your trust file](#releases) to check the owners’ signatures. If an owner removed a signing device and kept a later release, open **Later Scape proofs**. Include the proofs from the next release through the one they kept. You can choose the files in any order. Select **Check and play**.

To keep a copy, select **Inspect files**. Open **Check owner approval** and choose your trust file. Select **Check signature**. You can download the original package and find its proof under **Package ID and file list**.

After the check, open **Signed release details**. Look for the Git commit and the source tree ID. A policy change ID points to the record that changed the approval rules.

### Do my source files match the release? {#source-files}

Imagine Jane changes a line of player code and leaves Iris’s music alone. She can publish the same Scape package with different player code. How can Ben check which files she approved?

A Git commit identifies a snapshot and its history. A source tree ID works like a checksum of the files in the snapshot. It covers each path, the file contents and whether the entry is a regular file, an executable or a link. Two commits can have different histories and the same source tree ID.

Try it with a small repository. Jane keeps her notes in `README.md` alongside Iris. She includes the music and the visuals in the Scape package and leaves her notes out. Pick one change to see which IDs change. This example compares files only.

<!-- island:SourceLab -->

#### Check the source of a signed release

1. Check the owner signatures first. In Explorer, open **Signed release details**. If the owners included a `tree1:` ID, look for **Compare source files**. You can also use **Compare the source files** in the offline CLI checker after a successful signature check.
2. In your local copy of the Git repository, run the command the checker shows. It asks Git to put the files from the signed commit in `source.tar`. Use a clone without a `.git/info/attributes` file. Pick a new output name if `source.tar` already exists. Git leaves any edits in your working folder out of this archive.
3. Choose that uncompressed `.tar` file. The browser reads it on your device. It compares the ID it computes with the ID the owners signed. A match confirms the archive holds the approved source files. For a Scape, Explorer then compares each file in the package with that source. To check a compiled program, you would also need to reproduce the build.

Look for **Package files match** or **Package differences found**. Explorer compares paths, sizes and a SHA-256 checksum of each file. It flags missing files, different contents and links. It also checks the other direction. If Jane leaves `content/tempo.pal` out of the package, Explorer lists it under **Left out of the package**. It ignores her notes because the packaging tool skips them.

If the IDs differ, check the commit before using the files. Git export rules can omit files, change line endings or remove executable bits. An extra folder around the files also changes the ID. You can stop the comparison or choose another file. Neither action changes your trust file.

<details>
<summary>How do I compare the original Git files?</summary>

Use Git 2.44 or later and a local clone that contains the signed commit. Suppose you saved the package, proof and trust file next to a folder called `iris-repo`. Replace the names with your own.

```bash title="Check a signed source tree"
xpscapes verify iris.scape --proof iris.proof.json --trust trust.json --source iris-repo
```

The command checks the signed release, then reads the files stored in the commit. It ignores edits in your working directory. If you give it a folder without Git history, it compares the contents of that folder instead. Even an extra hidden file changes the result.

A browser can check an uncompressed archive up to 5 GiB. The release can contain up to 100,000 files and folders, with at most 1 GiB in one file and 4 GiB in all files together. An older release without a source tree ID has no signed list to compare. You can still check the owner signatures on its package.

</details>

<details>
<summary>How do I check a release in the Vault companion?</summary>

1. Open **Scapes**. Under **Browse a Node**, enter the node address and choose **Load Catalog**.
2. Check the project and owner records with the publisher before saving a first checkpoint. The companion gets those records from the node. A server can supply its own keys and sign its own copy.
3. Select **Verify & Pin Checkpoint**. Vault downloads the proof, owner records and package. It checks the signatures and compares the project, branch, release ID, release number and file list with your selection.

Vault only saves a checkpoint if the checks pass. Think of choosing a Git tag and then checking which commit arrived. The file list has its own hash, called the manifest ID. A server cannot substitute another signed release during this check, even if both releases contain the same files.

</details>

### Recover a specific release from another server

Suppose Jane’s server stops responding. Ben saved the release ID and his trust file for Iris. A second server may have a copy. Ben needs to check two things. Did he reach a server on the approved list? Did it send the exact release Jane approved?

1. Get a signed server list, called a **registry**. It comes as a `.scape` package and a proof. Get a trust file for the people who maintain the list through a channel you already trust. Check their key IDs with them. A stranger could send all three files with their own keys.
2. Open [Recover a Scape from another server](/explore#recover). Select those three files. If a maintainer removed a signing device and kept a later version, open **Later registry proofs**. Add the proofs from the next version through the one they kept. Use proofs for the server list itself. Choose **Check registry**. The browser checks the signatures and dates on your device. If the list expired, get a newer signed list.
3. Select up to four servers, in order. Enter the `stmt1:` release ID and choose your trust file for Iris. The registry and the Scape have separate trust files and checkpoints. Use **Save your next registry trust file** to keep the verified server list as your reference. If you need later proofs for Iris, put them under **Later Scape proofs**. Keep them separate from the registry proofs. The registry tells you which servers to try. The trust file for Iris tells you who can approve Iris.
4. If the owners have changed, choose **Review public ownership records**. Explorer checks the first available set of records against your trust file. It stops even if two owners disagree. Compare the records. You can download a new file with your choice and load it as the Scape trust file. Explorer never adopts a server’s choice for you.
5. Choose **Find verified copy**. If you reviewed public records, the button says **Find verified copy with reviewed records**. Explorer sends each selected server a fresh random number and checks its signed reply against the server key in the registry. It looks up the exact release and checks the package and proof. If a check fails, Explorer tries the next server you chose.
6. Choose **Inspect verified copy** to review and save the files. You can keep your current draft if you have unsaved edits. Each server you contact can see your requests. Your trust files stay on your device.

**If a server expires during a search**, Explorer removes it from the list. It can still try the other servers you selected. If the whole registry expires, Explorer stops the search and removes the option to save that registry’s trust file. Get a new signed list and check it again. A Scape you already opened stays open.

:::compare
**Compare this with SSH.** A saved host key helps you recognize a server. It cannot tell you who signed a software release on that server. Explorer checks both.
:::

### What if the server disappears?

After a push, the node tries to update a read-only copy of the Git history. We call this copy a **mirror**. A failed update can leave the mirror one or more commits behind.

The mirror normally uses the same disk as the original. If that disk fails, both can disappear. Keep a separate copy of the history on another device. Save the packages, proofs, trusted key logs and checkpoints too. A Git clone alone does not include the host’s separate release files.

:::compare
**Compare this with DNS.** A domain name helps Ben find a server. The server’s address can change. Ben can still use the same file hashes and public keys to check a copy from another server.
:::

<details>
<summary>Run a test node on your computer</summary>

This test starts an empty server. It does not publish anything. To see a release in the catalog, an owner must publish it to this node. Signing a release on your computer does not put it on the server.

Use the [full source folder](#source) with `apps/node`, Git and OpenSSH. The first command creates a temporary folder. Use permanent storage for a server you intend to keep.

```bash title="Terminal 1 / source folder"
store=$(mktemp -d)
XPS_NODE_DATA="$store" XPS_NODE_PORT=4180 node apps/node/src/server.ts
```

```bash title="Terminal 2 / check the server and read its catalog"
curl -fsS http://127.0.0.1:4180/api/v1/health
curl -fsS http://127.0.0.1:4180/api/v1/catalog
```

Look for `xpscapes-node@1` in the first response. The second response should contain an empty catalog. Try `http://127.0.0.1:4180` in Explorer on the same computer. Press <kbd>Ctrl+C</kbd> in terminal 1 to stop the server.

</details>

<details>
<summary>Host a node on your network or in the cloud</summary>

In the [source folder](#source), open `apps/node/deploy/`. Read `README.md` and `HOSTING_POLICY.md`. Choose one Docker Compose template.

- `docker-compose.homelab.yml` uses Cloudflare Tunnel. The tunnel connects your hostname to the local node without opening a port on your router.
- `docker-compose.gcp.yml` runs on a Google Cloud Compute Engine virtual machine. Point your hostname at the machine. Caddy handles HTTPS.

Set `XPS_NODE_ORIGIN` to the public HTTPS address and `XPS_NODE_OPERATOR` to the operator’s full person ID before the first start. Keep the node key separate from the data volume. Your personal signing keys stay on your device.

After startup, replace the example address and `NODE_KEY_ID` below. Use the full `nodekey1:` ID you checked with the operator. This ID identifies the server. The operator’s `keylog1:` ID identifies the person.

```bash title="Terminal / source folder"
node apps/node/deploy/verify-live-node.mjs https://node.example.org NODE_KEY_ID
```

The script checks that the node answers a fresh request with the expected key, address and time. It also reports whether the node has an operator record.

</details>

<details>
<summary>How do I check a node and its collections in Explorer?</summary>

Connect to the node in [Explorer](/explore#node). Open **Check this node**. Paste the node key you got from the operator and select **Check signature**. Without an expected key, a valid reply only tells you that the server holds the key it sent you.

Open **Curated venues** and select **Browse venues**. Think of a venue as a playlist with a signed edit history. Explorer checks each signature against the curator’s public keys. Each update must point to the previous issue. A missing issue breaks the chain.

Explorer asks the node for a short list. It then downloads each collection’s history from the first issue, up to 16 issues per request. If the curator publishes a new issue during the download, Explorer skips that collection. Return to the first page and select **Refresh venues** to check again.

Each visit to a page checks up to 12 collections and 128 issues in total. Select **Next collections** to continue. A collection can have up to 128 issues. Explorer shows the latest issue from its publication time until it expires. An expired issue can still prove how a newer one follows it. The curator signs the selection. Open a release to check who signed the work itself.

</details>

<details>
<summary>What does the client send when I publish?</summary>

Use the XP Scapes client with Git 2.56.1 or later and OpenSSH 10.5 or later. The client and the node use the `xpscapes-node@1` protocol.

First check which files you committed. A push sends Git history as well as the files in the release. Files you removed from the latest version can still appear in earlier commits.

Run `xpscapes publish --help` in your project. To preview the upload, supply your package, proof and node address with `--dry-run`. The client asks the node about its address and limits. The preview does not upload your work.

Without `--dry-run`, the client can register your public key log, create a repository and push the source. It also uploads the approved package and proof. It reads the release and proof back from the node to check them.

</details>

<details>
<summary>How a node checks a push and a release</summary>

1. The node checks the signed key log at `/api/v1/identities`. By default it requires support for a hardware security key in the current log entry.
2. The owner signs a request to create a repository. It names the node, project, branch, approval rules and date. The node creates the Git repository and installs a program that checks incoming changes.
3. The client asks Git to [sign the push request](https://git-scm.com/docs/git-push) with an SSH key. The server uses [Git’s HTTP backend](https://git-scm.com/docs/git-http-backend). Before accepting a push, it checks the signature, a one-time challenge and the sender’s permission to change the branch.
4. For a release, the node checks the owners’ signatures, the order of releases and the package contents. It checks that the source commit belongs to the branch history. This last check alone cannot prove that the package matches the source. The owners signed the list of files they chose.
5. For a project called River, the Git address ends with `/git/river.git`. The mirror address ends with `/mirrors/river.git`. The node also lists reusable expressions by closure ID under `/api/v1/expressions`.
6. In [Explorer](/explore#node), connect to the node. Select **Browse expressions** and search by name or paste the complete part ID. Choose **Inspect part**. Explorer downloads the source package and checks that the files produce that ID. Two people can publish the same part. Explorer shows each source with its Git branch, project and release number. Choose the source you want to credit.
7. Compare the ID with one you received directly from the author. To check the release, open **Check owner approval** and supply your own trust file. Open **Reuse** under the editor to see the files the part needs.

</details>

<details>
<summary>Borrow a part from a node in the terminal</summary>

Open your project folder. Replace `PART_ID` with the whole ID starting with `closure2:`. Replace the example address with the node that lists the part.

```bash title="Terminal / check the part without adding files"
xpscapes borrow PART_ID --node https://node.example.org --dry-run
```

The client gets the package and calculates the part ID again. This checks the expressions and the files they use. To check who approved the release, add `--trust` and the path to your own trust file. Review the list of files before you run the command without `--dry-run`.

</details>
