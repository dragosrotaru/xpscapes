---
id: releases
order: 11
label: Check a release
title: Did Jane approve this copy?
---

# Did Jane approve this copy?

A **release** is a version that the owners chose to share. Suppose Jane sent Ben Iris last week. Today he finds another copy online. He wants to check the files, the signatures and the version.

### Which files does Ben need?

Package
: The `.scape` file contains the work. The viewer calculates a hash for each file. It compares each result with the list inside the package.

Proof
: Jane sends a separate `.proof.json` file. It contains a release record and the owners’ signatures. The record identifies one project, one branch and the exact list of files the owners approved.

Trust file
: Ben supplies the project, release branch, first set of approval rules and the key histories he trusts. The file also holds records of changes to the rules and any choices Ben made when those records disagreed.

Ben gets his first trust file from Jane through a channel he trusts. He confirms the project, branch, first policy ID and key histories with her. A host can send a file that names itself as owner or leaves out a lost key. Ben keeps his own copy and checks any new choices before using them.

:::compare
**Think of branch protection in a code review.** A team can require two reviewers before a merge. Jane and Ben can require two owners before a release. The reader checks this rule from the signed record and the trust file, even offline. Two devices owned by Jane still count as one owner.
:::

### What happens when the owners change? {#handover}

Suppose Jane hands a Scape to Ben after release 12. Ben signs a request to take over. Jane records her approval in her key history. Their agreement names the last release Jane controls and the first one Ben can approve. Think of changing who can merge into a protected Git branch. Earlier commits keep their signatures.

Try the same request with two copies of Jane’s key history. Select **Updated key history**. The request ID stays the same. One new entry supplies Jane’s approval. This example uses test keys to check who can sign. It does not check a particular download.

<!-- island:HandoverLab -->

In [Explorer](/explore), open a Scape, expand **Check owner approval**, choose your trust file and select **Review ownership**. Compare the first policy and each change. Explorer shows where each record came from. A server can supply a signed record missing from your file. If two changes compete for the same version, ask the owners to confirm the record ID. You can download a new trust file with your choice. Load that file to use it. A server’s choice has no effect on your file.

The owners can stay the same while publishing permissions change. Think of a team that manages a package registry. The owners decide who can publish each tool. A separate group can sign the list of those decisions. The policy names that group in `headSigners` and says how many people must sign.

When you compare two changes in Explorer, check who signs the list. Also check which records each change keeps in `carryDelegations`. Each entry names a project, a branch and the ID of the last permission record to keep. That record could give someone permission or take it away. Explorer shows what the owners chose to keep. You still need to check the release itself.

### Who approved the tools?

A program can travel with a signed description too. Think of a package manager that checks a signed list of files before installing an update. The list names the program, version, file size and SHA-256 checksum. The owner signatures cover the list. A separate check compares the download with that list.

The current CLI download includes a checksum. To check it offline, save the [archive and checker](/tools#cli) on a device you trust. Open the checker without a connection. Choose the archive and enter the checksum. If you got both from the same site, this can detect a damaged download. Someone who can replace both files can also make them match.

The checker also accepts a signed description, its proof and your trust file. Confirm the first owner policy ID through a separate channel first. The project has yet to publish these signatures for the CLI. When a signed release includes a source tree ID, the offline checker can also [compare your copy of the source files](#source-files).

### Try six checks on one signed copy

This example uses a test signing key and a fixed copy of Iris at 120 BPM. It leaves your edits alone. Select **Change tempo** to see what happens when one file changes after signing. Then try **Wrong listing**. The signature still works. Does it cover the release Ben chose?

<!-- island:ProofLab -->

After checking a release in Explorer, Ben can select **Save your next trust file**. The new file adds a **checkpoint**. It records the release ID, its number, the ID of the ownership change that set its rules and the ID of the grant that covers this release. A **grant** gives another group permission to publish for a project and branch. For the original Iris release, the last two fields are both `null`. When Ben loads the file again, the viewer can spot an older copy or a conflicting release. It cannot tell him whether a newer release exists elsewhere.

**If an older trust file no longer opens**, keep it for comparison. The reader now requires two fields in the trust file (`root` and `heads`) and one in each checkpoint (`segment`). For Iris, `root` is `null` and `heads` is an empty list. Get a current trust file from a source you trust. Compare the first policy ID with the one you saved. Verify the last release you accepted and compare its ID too. In Explorer, save the new trust file. In the client, repeat the verification command with `--accept` to save the checkpoint.

### Check the same copy on your computer

Download these three example files into one folder. The buttons always give you the original test version. Use its trust file only for this exercise. The editable Iris download in [Storage and reuse](#reuse) comes without a proof.

<!-- island:ExampleFiles -->

In the [offline viewer](/tools), expand **Verify owner approval**. Select the trust file and the proof first. Then select the package. You can also use the client in that folder.

```bash title="Terminal / in the folder with all three example files"
xpscapes verify example.scape --proof example.proof.json --trust example.trust.json
```

Expect `verified`. This means the signatures and files match the test records. On the first check, `Freshness: unknown` means the client has no earlier release to compare.

If the client says it cannot verify a signature, Ben may have an old copy of Jane’s key log. He asks Jane for her latest public log, confirms her person ID and checks again. Until the check succeeds, he has no confirmation that Jane approved this release.

<details>
<summary>Sign a release of your own project</summary>

Use the top folder of the project’s own Git repository. You need `xpscapes.json` and a [signing identity](#people). Review the files and commit the version you want to share. Run `xpscapes sign` in the project folder.

The command prints two paths under `releases/`. One points to the package, the other to the proof. It does not create Ben’s trust file or upload the release.

In your own trusted project folder, use the two paths with `xpscapes verify` and `--proof`. You can omit `--trust` when the client has the project’s owner rules and the necessary key logs.

For joint approval, include the other owner’s ID with `--with` when signing. The other owner reviews those files and uses `xpscapes sign --proof … --package …` to sign the same release.

</details>

<details>
<summary>What does the reader check in a release record?</summary>

The record includes the project ID, branch ID and source commit. It names the hash algorithm for the commit and the hash of the package manifest. It also identifies the owner rules and the key log entry each signer used.

Each release has a number and identifies the previous release, if one exists. With a saved checkpoint, a later check can accept the same release or the one immediately after it. If you find a gap or two different releases with the same number, keep your previous copy. Ask the owners for the missing history.

Suppose Jane and Ben each received a different release 4. The owners can sign a release 5 that follows Jane’s copy and names both copies of release 4. With Ben’s checkpoint, Explorer can see that the owners included his copy in the decision. Without that reference, Explorer would reject release 5 for Ben.

Explorer starts at the first policy in your trust file and goes through each change of owners in it. It checks which rules applied to the selected release, then checks the policy ID and signatures.

The protocol also supports a Merkle tree. Like a Git tree, it groups many hashes under one hash. Independent witnesses can sign this value. Saving a checkpoint on your computer does not ask witnesses to compare their copies.

</details>
