---
id: architecture
order: 2
label: Files and programs
title: What does Ben need to open Iris?
---

# What does Ben need to open Iris?

Jane sends Ben a file called `iris.scape`. We call this file a **package**. It contains the six files Jane chose for Iris.

### To play Iris

Ben opens the package in the [offline viewer](/tools). The viewer reads the files, plays the notes and draws the eye. Once Ben has both the viewer and the package, he can play Iris without Jane’s website.

### To change Iris

Ben can move a slider in the viewer. When he closes the viewer, the change disappears. To keep an edit, Ben opens the package in [Explorer](/explore). He can try a change, see which files it affects and download his own copy. His copy has no signature from Jane.

The **harness** is the software that runs a Scape. It reads the files and connects them to controls, sound and images. If Jane changes the harness itself, Ben also needs software that supports her changes.

### To check who approved this copy

Suppose Ben downloads `iris.scape` from someone else. Anyone can give a file that name. How can Ben tell if this is the version Jane chose to share?

Jane keeps one key secret. She uses this **private key** to sign a record that identifies the exact files she approved. This creates a **digital signature**. Ben can check that signature with Jane’s public key. His viewer also checks that each file matches Jane’s record.

Ben needs a way to know that the public key belongs to Jane. For example, they can [compare their copies of Jane’s ID](#people) in person. Otherwise, a dishonest site could give Ben its own key and pass off a different file as Jane’s.

:::compare
**Think of a signed software download.** A ZIP file can contain the files you need. A separate signature lets you check who approved them. A `.scape` package has its own file format. The viewer can open it even when it cannot check the author.
:::

### Try a package that contains only text {#writing}

Jane shares an idea. You write a reply and a page. The example puts all three texts in one file on your device. It sends nothing to a server.

1. Edit **Your page**. The package ID changes. The reply ID stays the same.
2. Edit **Your reply**. Both IDs change because the package includes the reply.
3. Select **Read your page**. Open **Public ideas** to see Jane’s idea and your reply.

<!-- island:Writing -->

Select **Download page.scape** to keep a copy. Anyone who gets this file can read all three texts. The viewer shows the page from `book.txt`. It reads the ideas from two [separate files](#agents).

<details>
<summary>Where to find each part in the source code</summary>

Open the folder that contains the XP Scapes source code. The folders below belong to the project. You will not find them inside a downloaded Scape. Open `docs/architecture.md` for diagrams that trace how the apps publish a release, check the owners and restore a server.

`apps/player`
: The studio edits files. The viewer opens a package.

`apps/site`
: This website includes the guide and the homepage Scape, Mirage. Mirage has its own editor.

`tooling/cli`
: The `xpscapes` command creates projects, packages files and checks signatures.

`apps/node`
: The server stores and shares files and their history.

`apps/vault`
: The companion app manages contacts and private files on your device.

`packages/scape-core`
: The core reads the language, finds the files each expression uses and creates packages.

`packages/plugins`
: These modules add operations to the player. They include instruments and visual effects.

`packages/protocol`
: These rules tell programs how to write and check records. They cover keys, signatures, permissions and encryption.

</details>
