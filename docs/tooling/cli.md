# The xpscapes tool

`xpscapes` is the command-line tool for a person who makes a Scape. It works on a Scape folder that is outside this repository. It makes your identity from your keys, starts a Scape, plays it while you edit, borrows an expression, packs, signs, verifies and publishes a release, and changes the owners of a project. Code: [`tooling/cli/`](../../tooling/cli/). The terms: [docs/concept.md](../concept.md).

Each command explains its options: run `xpscapes <command> --help`. This guide gives the order of the work and the facts that the help texts do not hold.

## Get the tool

In a checkout of this repository, run a command from the project root.

```sh
pnpm xpscapes doctor
```

For a computer without the repository, build the download. Run this from the project root.

```sh
node tooling/cli/build.ts --out ../downloads
```

The command writes three files into the folder: `xpscapes-cli-<version>.tgz`, its SHA-256 digest in `xpscapes-cli-<version>.tgz.sha256`, and `xpscapes-cli.json` for a website. The same source gives the same bytes. Install the archive with Node 24.7 or later.

```sh
npm install -g ./xpscapes-cli-<version>.tgz
xpscapes doctor
```

The archive holds one program, the built pages of the player and a README. It has no dependencies and no install scripts.

## Make your keys

You make the keys with `ssh-keygen`. The tool never makes or reads a private key.

```sh
ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f ~/.ssh/xpscapes_sk
ssh-keygen -t mldsa44-ed25519 -f ~/.ssh/xpscapes_pq
```

1. The first command makes a key inside a hardware token. `verify-required` makes the token ask for its PIN for each signature. Without it, the tool refuses each signature of the key. The tool takes only a hardware key with the application `ssh:xpscapes`, so give `-O application=ssh:xpscapes`.
2. The second command makes a hybrid post-quantum key file. Give it a passphrase. This key adds a post-quantum signature to a release. It cannot prove that a person signed.
3. Make a recovery key on another computer, or move its private file away after you make it. The tool needs only its `.pub` file.

Run `xpscapes doctor` before you continue. It names the `ssh-keygen` that the tool uses and tells you if that OpenSSH can talk to a hardware token.

## Make your identity

```sh
xpscapes init --key ~/.ssh/xpscapes_sk --pq ~/.ssh/xpscapes_pq --recovery /path/to/recovery.pub
```

Each device key signs the first entry of your key log one time. The hardware key asks for its PIN and a touch. Your ID is the hash of that entry: `keylog1:` and 64 hex digits. It depends on no host and no name.

Before any key signs, `init` refuses one key given twice (`--key`, `--backup`, `--pq`, also as two files with the same public key): `You gave one device key more than once: <path> and <path> hold the same key.` It also refuses a device that is named only by its public key (each device must be present and sign once), and a hardware key when no person is at a terminal. A refusal writes nothing. The key files must be in their one form: a key that OpenSSH 10.5 made with the type `ssh-mldsa44-ed25519@openssh.com` is refused (`The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.`), and so is a P-256 key with a compressed point.

With two hardware tokens you have two choices.

- Give the second token as `--backup`. Then each token can sign a release, and you need a third key for recovery.
- Give the public key of the second token as `--recovery`, and keep that token in a safe place. Then one token signs, and only the other one can change your key log.

`xpscapes init --show` prints the identity that the computer holds.

## Change your keys

Use `rotate` when a device is lost or stolen, or to add a device. Your ID stays the same: the command adds one entry to your key log. For this command, use the recovery key named in your last entry. A device key alone cannot authorize the change. If your guardians already approved a recovery, see [Check a completed guardian recovery](#check-a-completed-guardian-recovery).

```sh
xpscapes rotate --with ~/.ssh/recovery --key ~/.ssh/new_sk --pq ~/.ssh/xpscapes_pq \
  --recovery /path/to/next-recovery.pub --keep-proofs my-scape/releases --dry-run
```

1. `--with` is the recovery key that signs the change: one that the last entry of your key log named.
2. `--key`, `--backup` and `--pq` name each device key that you want after the change. A device that you do not name is removed. Each device that the change adds signs the entry once, as at `init`: a hardware key asks for its PIN and a touch. The added devices sign first and the recovery key signs last, so a device that fails costs no touch of the recovery key. So an added device must be present: before any key signs, the command refuses a device that is named only by its public key, a hardware key when no person is at a terminal, and one key given twice. It also refuses a recovery key (`--with`) that is named only by its public key, so that no device signs for a change that cannot finish. A change that only removes devices needs the recovery key alone.
3. `--recovery` is the public key of the recovery key for the next change. Use a new key. The key that signs now is known from now on. The command refuses a key that is or was one of your device keys. It also refuses a device key that changed your key log before.
4. When the change removes a device, say what you keep. `--keep-proofs <folder>` keeps each release with a proof file (`*.proof.json`) in that folder that the removed device signed. The command checks that signature: it does not keep a proof with no good signature of the removed device. For a Scape this is its `releases` folder. Give the option one time for each Scape. The entry holds one ID for each chain: the last kept release of the chain. That release keeps each release before it in its chain. A reader then needs the proofs of the releases between, so keep each `releases` folder whole. The command cannot know who signed a release. On a branch where this computer accepted a release (with `publish` or `verify --accept`), it keeps the accepted release and each release that the proofs show before it. It does not keep a release after the accepted one, another release with the number of the accepted one, or a release that the proofs do not connect to the accepted one. On a branch with no accepted release, it keeps the last release of each chain and asks you to check that you made it. Before the key signs, the command shows each release that it keeps and each release that it does not keep, with the reason. When the paths hold no proof of the accepted release, the command says so: it cannot see who signed that release, and it does not keep it. To keep a release after the accepted one, accept it first with `xpscapes verify <package> --proof <file> --accept`, or name it with `--keep <id>`. A kept release with the number of another release of the paths on one branch is refused: one of them can be from a thief of the device. The message marks the release that the rules of the command keep. Leave the proof of the release that you do not keep out of the folder, or name the release that you keep with `--keep <id>` and give no `--keep-proofs` for that folder. `--keep <id>` always keeps that statement, for example a release or a grant to an agent. A release that you name also keeps each release before it in its chain. `--keep-nothing` keeps none.
5. `--dry-run` shows the change. It signs nothing and writes nothing. Run the command without it when the list is right.

From then on a reader with your new key log refuses each statement of a removed device unless the entry keeps it. This is also true for an old release. So a thief of the device cannot sign in your name with an old date. A reader with your old key log does not know of the change.

A kept release also keeps each release before it in its chain: each release names the ID of the release before it, and the ID is a hash of its bytes. `verify`, `sign --proof` and `publish` read the other proof files in the folder of the proof (`*.proof.json`, plain files only, at most 4,096 files and 64 MiB). They give the check the proofs of the later releases of the branch in any order, at most 1,024 (the releases right after this one) and at most 32 MiB together, and the check finds the chain from the release to each later release that a key log of the reader keeps. A kept release more than 1,024 releases later does not keep the release. A side chain that someone adds to the folder does not hide that chain. The check refuses proofs that hold more than 16 chains to a kept release. So a reader with your `releases` folder verifies an old release after a device change with no extra option. A copy of one proof alone in another folder does not prove the chain. Then the reader refuses an old release that only a later release keeps. `verify` says that the proof names a key that its owner removed later, and that the proofs of the later releases must be in the folder of the proof.

The command sends the new key log to each node of your identity, and to each node that you name with `--node`. A node then stops to accept the removed device at once. `--offline` sends nothing. `xpscapes rotate --send --node <address>` sends the key log that you have, and changes nothing. Give the file `identity/keylog.json` of your private folder to each person who checks your releases.

## Add a contact

A contact is a person whose key log you accept. The tool checks the releases of a project with the key logs of its owners: yours and those of your contacts.

```sh
xpscapes contact add their-keylog.json --person keylog1:<their ID> --name Peyton
xpscapes contact add keylog1:<their ID> --node https://node.example.org --name Peyton
xpscapes contact list
```

1. Get the ID of the person on a channel that you trust, for example in person. The ID is the hash of the first entry of the key log. So a file or a node cannot give you the key log of another person under that ID.
2. A key log file is the file `identity/keylog.json` of the private folder of the person.
3. When a contact changes their keys, run `xpscapes contact add` again with their new key log. The command needs no ID then. It takes only a key log that continues the one that you hold. It refuses an older key log, and it refuses a key log that does not agree with yours. To replace such a key log, see [A second copy of a key log](#a-second-copy-of-a-key-log).
4. Each form of `contact add` prints the head of the key log (the ID of its last entry) and the number of entries. Compare the head with the person on a channel that you trust. When a new entry approves a change of owners, the command prints `Approves: <ID of the record>`.

### Check a completed guardian recovery

An identity can name people who can approve a change of keys together. These people are its **guardians**. For example, Jane might require two of three guardians to sign. Each approval names the exact entry in that guardian’s key log that lists the signing device. The tool uses that entry to check who could sign at the time.

The command line can check a completed recovery. It cannot collect the approvals yet.

A normal device change or an approval of a change of owners keeps the current guardians and the number of approvals needed. It also keeps any required recovery key type. These commands can sign with one recovery key. If the account requires several, the command stops before asking for a signature. A device key removed in an earlier entry cannot return.

1. [Add each guardian who signed as a contact](#add-a-contact), or update the contact. Keep those key logs on this computer. The tool needs them again when you reopen the account or a saved branch.
2. For your own account, run [`xpscapes rotate --fetch`](#a-second-copy-of-a-key-log) with your node’s address. For someone else’s account, update their contact with `xpscapes contact add`.
3. If the command reports a pending recovery, check with the guardians on a channel you trust. A pending notice alone changes no keys. If the change is complete, compare the last entry ID with the people who approved it.

If a required entry is missing, the command exits with code 3 and keeps your local copy. Update the guardian’s contact and try again. This check goes one level deep. If a guardian’s own history needs another recovery to verify the signing device, the tool stops. A later change to that guardian’s devices does not affect the earlier approval.

## Start a Scape

```sh
xpscapes new my-scape
cd my-scape
xpscapes dev
```

| Path            | Purpose                                                                                |
| --------------- | -------------------------------------------------------------------------------------- |
| `scape.pal`     | The title, the language and the capabilities.                                          |
| `content/`      | The entries (`.pal`) and the media. The player reads this folder.                      |
| `statements/`   | Public records, such as the record of a borrowed expression.                           |
| `xpscapes.json` | The project ID, the branch ID, the repository name and the first ownership policy.     |
| `releases/`     | The packages and the proofs that `pack` and `sign` write. Git ignores the packages.    |

A package holds `scape.pal`, the playable files in `content/` and the records in `statements/`. Nothing else travels: no notes, no project file, no hidden file, no file behind a symbolic link.

`xpscapes dev` serves the player on this computer. While the command runs, each program on this computer can read and change the Scape: in the files of the folder, or through the server. So an AI or another tool can work on the Scape with you in real time. The server asks for no key, no password and no browser header: `curl -X PUT --data '100' http://127.0.0.1:<port>/live/entry/tempo` sets the tempo while the Scape plays. Use the port that the command prints. With `--lan`, each device on the network can do this too. Use `--lan` on a network that you trust.

`xpscapes dev` keeps the session words and the history of edits in `.scape-live/` in the Scape folder. `xpscapes new` writes `.scape-live/` into `.gitignore`, and a package never holds the folder. See [the live folder](../apps/player/player.md#the-live-folder) for its files, the history, undo and labels.

## Let an AI tool change the Scape

`xpscapes mcp [folder] [--label <text>]` gives an AI tool the actions of the player as MCP tools. The AI tool starts the command and talks to it on stdin and stdout, one JSON-RPC message on each line. Many AI tools take a local (stdio) server in this form:

```json
{
  "mcpServers": {
    "xpscapes": {
      "command": "xpscapes",
      "args": ["mcp", "/Users/you/my-scape", "--label", "claude"]
    }
  }
}
```

Give the full path of the Scape folder: the AI tool can start the command in another folder. The command finds the Scape as the other commands do, in the folder or in a folder above it. `xpscapes dev` can play the same folder at the same time: each edit of a tool shows at once in the player.

| Tool                 | Arguments                             | Does                                                                                                                                |
| -------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `scape_read`         | none                                  | Gives the title, the language, the text of each entry, the media names, the session words and the fault of each entry               |
| `scape_entry_read`   | `name`                                | Gives the text of one entry                                                                                                         |
| `scape_entry_write`  | `name`, `text`, `create`              | Writes the whole text of one entry. With `create` true it refuses when the entry exists. Gives the fault after the write, or null   |
| `scape_entry_edit`   | `name`, `before`, `after`, `expected` | Writes `after` only when the entry still has `before` and each entry of `expected` still has its text. A refusal gives the text now |
| `scape_entry_delete` | `name`                                | Removes the file of one entry                                                                                                       |
| `scape_session_set`  | `name`, `value`                       | Sets a session word (`scene`, `look/palette`, `look/change`). `value` null clears it                                                |
| `scape_history`      | `limit`, `before`                     | Lists the records of the history, oldest first, with no texts: the last `limit` (default 50, at most 500) below `before`            |
| `scape_history_text` | `hash`                                | Gives the text that a hash of a record names                                                                                        |
| `scape_undo`         | `record`                              | Takes back one record with a new edit                                                                                               |

`create`, `expected`, `limit` and `before` are optional. Each result is one text that holds JSON. A refusal has `isError: true` and one plain sentence, and it changed no file of `content/`.

- **The label.** The history gives each edit of a tool `via: "tool"` and a label in `by`. The label is `--label` when you give it. Else it is the client name that the AI tool gives in the `initialize` handshake, when that name is a valid label. Else it is null. A client of MCP `2026-07-28` sends no handshake, so its edits have the label null unless you give `--label`. A label is 1 to 64 letters, digits, spaces and `. _ @ : + -`, with a letter or a digit first. The command refuses another `--label` with exit code 2. A label is a hint, not a proof: each program can give each label.
- **stdout holds only the protocol.** Each line on stdout is one JSON-RPC answer. A message for a person goes to stderr. A line of input can hold at most 1 MiB.
- **The command needs no identity and no key.** It reads nothing in your private folder. A tool cannot approve a release: only the keys of the owners can, through `xpscapes sign`.
- **A tool does not write over a file that the history cannot keep.** When the file of an entry is not UTF-8 text, or its text is longer than 64 KiB, a write or a removal refuses and the file stays. Change or remove the file itself.
- **A tool waits for the lock of the folder.** When another program holds it for more than 5 seconds, the tool refuses with a sentence, and you can try again.

## Borrow an expression

```sh
xpscapes borrow ../other-scape synth/veil --dry-run
xpscapes borrow ../other-scape synth/veil
```

The command copies the entry and each entry and media file that it reads. It shows the changes before it writes. It refuses to change a file of your Scape unless you add `--replace`. It writes a record of the source into `statements/`. The record travels in each later package, so the credit stays with the work. See [Try an expression in another Scape](../apps/player/reuse.md) for static and dynamic references.

You can also borrow one expression from a node by its ID:

```sh
xpscapes borrow closure2:<64 hex digits> --node https://node.example.org --dry-run
```

The ID is `closure2:` and 64 hex digits. It is the SHA-256 of the meaning of the entry, of what it reads and of its context. The tool gets the package from the node and calculates the ID again on this computer. When the node sends another expression, the tool refuses it and writes nothing. So you need no trust in the node for the meaning. With `--trust <your trust file>` the tool also checks the release proof of the owners, and the reference is dynamic.

## Make a release

```sh
git add -A
git commit -m "First release"
xpscapes sign
xpscapes verify releases/<name>.scape --proof releases/<name>.proof.json --accept
xpscapes publish releases/<name>.scape --proof releases/<name>.proof.json --node https://node.example.org
```

The Scape folder must be the top folder of its own Git repository. A release names a commit of the whole repository, and a push sends the whole repository.

1. `sign` packs the folder, names the last commit as the source with the digest of its tree (`sourceTree`), and shows what you approve. Then each key that the release needs signs one time. It reads the tree from the Git objects of the commit, and it refuses when the folder or the Git index does not hold that commit as it is. So it also finds a packed file that Git ignores. See [The source tree of a release](#the-source-tree-of-a-release). The first `sign` writes the ownership policy into `xpscapes.json`. Commit that file.
2. `verify` gives one of three answers: verified, invalid, cannot verify. Freshness is a separate answer. After a release that you accepted, the command takes `same`, `next` and `resolved` (the next release that ends a conflict and names the release that you accepted). It refuses `jump` (the release skips releases), `fork` (the release follows another release), `rollback` and `conflict`. A release under a version of the ownership policy that this computer does not know gives cannot verify: the computer needs the change of owners to that version first. A policy that needs attested keys also gives cannot verify. In the folder of a project that you own, the command uses `xpscapes.json`, the changes of owners in `releases/`, your key log, the key logs of your contacts and the key logs that you accepted for the branch. In any other folder, give your own trust file with `--trust`. With `--source <dir>`, the command also checks that `<dir>` holds the source tree that the owners signed.
3. `--accept` stores this release as the last one that you accepted. The next `sign` then makes the release after it. The stored release only moves forward: an older release, a second release with the same number, a release that skips releases and a release that follows another release are refused. After a change of owners, `verify --reset` is the one way back. See [Change the owners](#change-the-owners).
4. `publish` checks the release again before it sends anything. Then it asks the node for its address, its protocol and its limits. The node must give the address that you gave with `--node`. The command sends your key log and the key logs of the other owners, requests the repository, sends the owners files that the node does not hold (see [After the change](#after-the-change)) and pushes the signed source. It presents the proof to get an upload ticket for that package. It checks the manifest ID, uploads the package with the ticket and asks the node to publish the release. When the node holds the release already, it sends nothing. The push goes to the Git branch that the node holds for the repository. At the end the command reads the release and the proof back from the node, checks the approvals of that proof, and stores the same checkpoint as `--accept`. `--dry-run` asks the node only for its address and its limits. It shows what the command would send, and sends nothing of yours.

For a project with two owners, the author gives `--owner <person>` before the first release and `--with <person>` on each release. The second owner runs `xpscapes sign --proof <file> --package <file>` in a copy of the project and adds an approval to the same bytes. This form computes the source tree of the commit of the release again from the Git repository of the second owner, and refuses a release that names another digest or no digest. It prints the same list of changes for the package that it gets. When the old files are not on this computer, it prints a warning and each file of the package, and it goes on. It refuses `--allow-unlisted`. Each owner adds the other one with `xpscapes contact add`. Each owner runs `xpscapes verify` with `--accept` on each complete release. An owner who skips one cannot approve the release after it.

Exit codes of each command: 0 for success, 1 for a refusal, 2 for a wrong command line, 3 when a check has no answer yet.

### The source tree of a release

Each release names a commit and the digest of the tree of that commit: `sourceTree`, `tree1:` and 64 hex digits. The digest covers the path, the kind (file, executable file or link) and the SHA-256 of the bytes of each file of the commit. The owners sign it with the release. So a reader can check that a clone or a copy of the source holds exactly the files that the owners signed. The record, the rules of the paths and the contract for other programs are in [tree1](../packages/protocol/tree1.md).

The tool reads the tree from the Git objects of the commit, never from the files of the folder. It computes the Git hash of the commit, of each tree and of each file itself, so a changed object in the repository is refused. It runs Git with its own environment, turns off each program that a Git setting can start (hooks, fsmonitor, a pager, ssh), and never fetches an object. It needs Git 2.44 or later. A Git call that is silent for 30 seconds is stopped, and the whole read stops after 10 minutes. A tree holds at most 100,000 entries (files and folders), a path of at most 1,024 bytes, a file of at most 1 GiB and 4 GiB of files together.

#### What `sign` refuses

`sign` reads the tree of the commit at HEAD before a key signs. Each refusal has exit code 1 and writes nothing:

| # | When | Text |
| --- | --- | --- |
| S1 | The folder is not the top folder of its own repository | `This folder is not in a Git repository. A release names a commit as its source: run git init, git add -A and git commit.`, `This Scape is inside a larger Git repository (<folder>). ...`, or `Git cannot find the top folder of this repository: <line>`. With no Git: `Git is not installed. A release names a commit as its source.` With no commit: `This repository has no commit yet. Run git add -A and git commit.` |
| S2 | Another object format than sha1 or sha256 | `Git reports the object format <x>. The tool knows only sha1 and sha256.` |
| S3 | A path that no release can hold | `Commit <id> has a path that a release cannot hold. <fault text> Change it in Git, commit, and sign again.` |
| S4 | A missing or damaged object | `The clone does not hold all objects of commit <id>, or one is damaged. The tool does not fetch them. Run git fsck. Make a full clone with no --filter, and sign there.` |
| S5 | An object that does not have its Git ID | `Git gave bytes for <p> that do not have their Git ID. The repository is damaged or changed. Run git fsck, and sign from a fresh clone.` |
| S6 | The folder or the index does not hold the commit | `The folder does not hold the last commit as it is. Commit these files, or add --allow-dirty:`, then the lines, then the paragraph below. |
| S7 | Another user owns the folder | `Git does not trust this folder, because another user owns it. The tool does not use your safe.directory setting. Sign as that user, or in a clone that you own.` |
| S8 | Another fault of Git | `Git failed: <first line of the error of Git>` or `Git stopped with signal <n>.` |
| S9 | The time limit | `Git did not answer for 30 seconds (or the read took more than 10 minutes). A setting or a file in the repository can make Git wait. Sign from a fresh clone.` |
| S10 | Git is older than 2.44 | `This tool needs Git 2.44 or later. This computer has Git <v>.` |

The fault text of S3 is one of the rules of the paths: for example a path that is not UTF-8, a control character, a backslash, a name that a disk can read as `.git`, a name that Windows cannot hold (`CON`, `a:b`, a dot or a space at the end), an empty folder, a submodule, or two paths that a disk that ignores case makes one (`README.md` and `readme.md`). The full list is in [the rules of the paths](../packages/protocol/tree1.md#the-rules-of-the-paths).

S6 shows at most 20 lines `  <word> <path>`, then `  and <n> more`. The words:

- `staged`: the Git index holds another file, mode or path than the commit.
- `missing`: the folder does not hold the path. For the package, `missing` means that the commit holds a file at a path that the tool packs, but the package does not hold that file.
- `kind`: a folder on the path is a link or a file, or the folder holds a file where the commit has a link, or the reverse.
- `special`: the path is a FIFO, a socket or a device.
- `mode`: the executable bit of the owner is not as in the commit.
- `changed`: the bytes of the file or the target of the link differ, or the tool cannot read the file. The package is checked too: a file that a program changed after the pack and before the check gets this word.
- `new`: a file of the package is not in the commit, for example a file that Git ignores.

The tool compares the bytes that it packed with the commit, not only the folder: the SHA-256 and the size of each file of the package must be those of the file of the commit at that path, else the path is `changed` (`kind` when the commit holds a link there). So a program that changes a file while `sign` packs it, and then puts the committed bytes back, cannot get those bytes signed in the name of the commit. The tool also checks the other way: each file of the commit at a path that the tool packs (`scape.pal`, an entry or a media file of `content/` with a lower-case name, a record directly in `statements/`) must be in the package, else the path is `missing` (`kind` for a link). So a name in another case on a disk that ignores case (`content/Tempo.pal` for the `content/tempo.pal` of the commit), or a file that a program moves away while `sign` packs, cannot leave a file of the commit out of the release. A file that the commit does not hold and the package does not hold (for example `notes.txt`) is not a difference, and neither is a file of the commit that the tool does not pack (for example `README.md` or `content/notes.txt`). The last paragraph of S6 is: `The tool compares the raw bytes of Git. Line-ending conversion (core.autocrlf), a filter such as LFS, or a sparse checkout also makes files differ. Then sign from a full clone with core.autocrlf=false and no filter.` So a clean checkout under `core.autocrlf=true`, LFS or a sparse checkout is refused too.

`--allow-dirty` skips only S6. It never skips S1 to S5 or S7 to S10. The release still names the commit and its source tree, not the folder. `sign` then prints a warning, for example `Warning: the folder does not hold commit <id> as it is (2 paths). The release names the commit and its source tree, not the folder.`

The description before the touch shows the digest on the line `  Source tree     tree1:<64 hex>`. `sign --json` gives it in `sourceTree`. `xpscapes doctor` runs the same reader: it shows the source tree of the last commit, fails for each refusal of `sign`, and warns for a partial clone (`git clone --filter`).

#### What `sign --proof` refuses

The second owner approves only the digest that their own clone gives for the commit of the release. There is no check of the folder. Each refusal comes before a key signs:

- A release with no digest: `The release names no digest of its source tree. This tool writes one in each release. Ask its author to sign it again. Do not approve it.`
- A commit that the clone does not have (exit code 3): `This computer does not have commit <id>. Fetch the branch of the release, then approve it.`
- S1 to S5 and S7 to S10, each with ` Do not approve it.` at the end.
- Another digest: `The release names the source tree <want>, and commit <id> gives <got>. Do not approve it.`
- A proof that would hold more than 64 signatures with your approval: `The proof holds <n> signatures of other persons, and your approval adds <k>. A proof holds at most 64. Nothing was signed.`
- A device key that the check counts for another owner. One device key counts for one person, so with your approval the key counts for none of you: `The approval of <ID> in the proof uses your device key <fingerprint>. One device key counts for one person: with your approval it counts for none of you. Approve with another device key of the type <type> (--key <file>), or ask <ID> to approve with another key. Nothing was signed.` The check of the release gives the signatures that take part in that rule, for each chain of later releases in the folder that it can use. The command refuses only when each chain counts the key for another owner. A signature that the check does not count takes no part: a bad signature, a key that the key log of its person does not hold at the head that the release names, or an owner whose approval is not complete. An owner whose key log or named head this computer does not have takes part with each good signature, as in the check.

The list `approved` of `--json` and the count `<n> of <t> owners approved it` are the count of the check of the release, with the later releases of the folder. So a device key that two owners use counts for none of them there too, and an approval that only a later release keeps counts. After the key signs, the command writes nothing when your approval does not count in that check, when a device key of yours counts for another owner too (then it counts for none of you), or when the proof verifies now and does not verify with your approval. In a folder with two chains of later releases, an approval can move the answer of the check to another chain. The text is `Your approval does not pass its own check: <reason>. Nothing was written.`

#### Check the source with `verify --source`

```sh
xpscapes verify releases/<name>.scape --proof releases/<name>.proof.json --source ../clone
```

`--source <dir>` checks that `<dir>` holds the source tree that the owners signed. It goes only with `--proof`: else the command stops with exit code 2 and `--source goes with --proof: without a proof there is no signed source tree.` The check runs after the release is verified and fresh, and before `--accept` writes. A failed check stores nothing.

1. When `<dir>` holds `.git` (a folder or a file), the command uses Git. It reads the objects of the commit of the release, never the files of the folder. Use a full clone that holds the commit.
2. Else `<dir>` must be a plain copy of the commit. The command reads the folder and never starts Git. Each file counts, also `.DS_Store` and `._x`, and each link and the executable bit of each file.

Make a plain copy of a commit with this command, in a clone with no file `.git/info/attributes`, into an empty folder on an APFS or ext4 disk:

```sh
mkdir <dir>
git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null archive --end-of-options <commit> | tar -x -C <dir>
```

The options turn off the settings of your Git that change the bytes of a copy: `core.autocrlf=true` writes CRLF line endings, and `export-ignore` in `.git/info/attributes` leaves out a file. A tree whose `.gitattributes` sets `filter`, `export-subst`, `export-ignore`, `text`, `eol`, `crlf`, `ident` or `working-tree-encoding` cannot be checked as a copy (V13): check a Git clone then. A disk such as HFS+, FAT or exFAT can change the names or the modes of the files.

A verified release with `--source` prints `Source   <tree1> matches commit <id> in <dir>` or `Source   <tree1> matches the copy in <dir>`, and `--json` gives `source: { tree, form, matched: true }` (`form` is `git` or `copy`). Without `--source`, a release with a digest prints `Source tree <tree1> (named by the owners; not checked. Check it with --source <dir>.)`, and `--json` gives `sourceTree: { tree, checked: false }`.

After a match, the command compares the files of the package with the files of the source tree at the paths that the tool packs, and prints `Package` lines after the `Source` line. `Package  its <n> files are the files of the source tree that the tool packs, with the same bytes` says that the package holds exactly those files. Else the lines count the files with the same bytes, then name at most 20 paths for each case: a file that the source tree does not hold, a file with other bytes, a link in the source tree, and a packed file of the source tree that the package does not hold; a warning then says that the signer used `--allow-dirty` or that the package comes from other files. `--json` gives the same result in `source.package`, and has no such key for a package that is not a Scape. A failed check prints no `Package` line. The answer, the exit code and `--accept` do not depend on these lines.

The answers of the check. An answer that starts with `invalid: ` has exit code 1, and one that starts with `cannot verify: ` has exit code 3:

| # | When | Exit | Text |
| --- | --- | --- | --- |
| V1 | The release has no digest | 3 | `The release names no digest of the source tree, so nothing can show that <dir> is its source.` |
| V2 | `<dir>` is not a folder | 2 | `There is no folder at <dir>.` |
| V3 | Git reads another folder as the top | 2 | `<dir> holds .git, but Git reads another folder as the top of the repository. Give the top folder of a clone.` |
| V4 | Another user owns the folder | 3 | `Git does not trust <dir>, because another user owns it. The tool does not use your safe.directory setting. Check it as that user, or check a clone that you own.` |
| V5 | Another object format | 3 | `The release names a <alg> commit, and the repository in <dir> uses <fmt>. Check a clone with the object format <alg>.` |
| V6 | The clone does not have the commit | 3 | `The repository in <dir> does not have commit <id>. Fetch the branch of the release, then check again.` |
| V7 | A missing or damaged object | 3 | `The repository in <dir> does not hold all objects of commit <id>, or one is damaged. Run git fsck. Make a full clone with no --filter, then check again.` |
| V8 | An object that does not have its Git ID | 3 | `The repository in <dir> holds a changed copy of <p>. Run git fsck, or check a fresh clone.` |
| V9 | Git form: a path that no release can hold | 1 | `The source holds a path that no release can hold. <fault text>` |
| V10 | Git form: another digest | 1 | `Commit <id> in <dir> gives <got>, and the release names <want>. The owners signed a digest that is not this commit's tree.` |
| V11 | A FIFO, a socket or a device in the copy | 1 | `<p> is <a FIFO, a socket or a device>. A copy of a Git tree holds only files, links and folders.` |
| V12 | An empty folder in the copy | 1 | `The folder <p> is empty. A copy of a Git tree has no empty folder. Make the copy again with git archive.` |
| V13 | A `.gitattributes` setting in the copy | 3 | `<p> sets <attr>. Git changes the bytes of files under this setting, so a copy cannot show the signed bytes. Check a Git clone with --source instead.` |
| V14 | A file that changes or cannot be read | 3 | `The command cannot read <p> as one stable file: <reason>. Check again when no program writes to <dir>.` |
| V15 | Copy form: another digest | 1 | `The copy in <dir> gives <got>, and the release names <want>. The release holds only the digest, so the command cannot tell which file differs. ...`, then the reasons and the command that makes a copy. |
| V16 | Another fault of Git | 3 | `Git failed: <first line of the error of Git>` or `Git stopped with signal <n>.` |
| V17 | Copy form: a path that no release can hold | 3 | `<fault text> Some disks (HFS+, FAT, exFAT) change file names or modes, so the copy in <dir> cannot show the signed tree. Make the copy on an APFS or ext4 disk, or check a Git clone with --source.` |
| V18 | The time limit | 3 | `Git did not answer for 30 seconds (or the read took more than 10 minutes). A setting or a file in the repository in <dir> can make Git wait. Check a fresh clone.` |
| V19 | Git is older than 2.44 | 3 | `This tool needs Git 2.44 or later. This computer has Git <v>.` |

When `<dir>` holds `HEAD`, `objects/` and `refs/` at its top, V12 and V15 end with `<dir> looks like a bare repository. Give a clone with a work folder.` A runtime with a Unicode version older than 16.0 gives `cannot verify:` and the text of F0 in both forms.

### The list of changes in sign

Before a key signs, `sign` prints on stderr one line for each file that was added, changed or removed since the last release that you accepted. The list is sorted by path and has no limit on the number of lines. For example:

```text
  Changes   3 files since release 1 that you accepted (sha256:<64 hex>, old files from the package releases/<name>.scape)
    added    content/scene/dusk.pal  (label claude)
    changed  content/tempo.pal  (label claude, the player, no label)
    removed  content/band/keys.pal  (no record)
```

- **The list comes from the bytes of the files.** `sign` compares the SHA-256 of each file of the new package with the files of the release that you accepted. It finds those old files in this order: (1) a package in `releases/` with the manifest of that release (the manifest digest checks each byte); (2) the Git commit that the proof of that release in `releases/` names, when the files of that commit have exactly that manifest. The list does not depend on the history of edits.
- **For the first release each file is new.** When you accepted no release of the branch before, `sign` lists each file as `added`.
- **The marks come from the history.** After an entry, the marks in parentheses come from the records of `.scape-live/history.ndjson` since the mark of the release that you accepted (all records when the history has no such mark): `label <text>` for a label, `the player` for the label `player`, `no label` for an edit through the server or a tool with no label, and `file change` for a change in the files. `no record` says that the last record of the entry does not hold the text of the file in the package, or that the entry has no record. A mark is a hint: each program on this computer can write the history and give each label. A missing or damaged history changes only the marks. A media file, `scape.pal` and a statement get no marks.
- **`--allow-unlisted`.** When neither the package nor the commit of the accepted release is on this computer, `sign` refuses with exit code 1, and no key signs. Put the package of that release in `releases/`, or add `--allow-unlisted`. With it, `sign` lists each file of the new release as `file`, with no comparison. The commit of a release that you signed with `--allow-dirty` can hold other bytes than its package, so keep that package.
- **`--json`** adds `changes`: `[{ "path": "content/tempo.pal", "change": "changed", "marks": ["label claude"] }]`. `changes` is null when the old files are not on this computer.
- **A mark of the release.** After it writes the package and the proof, `sign` adds a `release` record to the history. When it cannot, it prints a warning that starts with `Warning: the history in .scape-live/ has no mark of this release`. The release is complete all the same.

## Change the owners

`xpscapes owners` adds an owner, removes an owner, or changes the threshold or the key types that a release needs. Each change of owners is for one branch. The owners of the policy before the change approve it in their key logs, with their recovery keys. Each new owner joins it with their devices. `xpscapes.json` keeps the first policy of the project for ever. Each change is a file `releases/owners-v<version>-<12 hex>.json` in the Scape folder, and Git carries it to the other owners. Each reader starts at the first policy and goes through each change in order. The rules for other programs are in [the contract of a change of owners](../packages/protocol/policy-change.md).

The words in this section have one meaning each:

- An **owner** is a person in the ownership policy of a version. The owners of the policy before a change are the owners who approve it.
- To **approve** is to add one entry to your key log that names the ID of the record. Only your recovery key can sign that entry.
- To **join** is to sign the change with your devices as a new owner. A join approves nothing.
- A **resolve record** decides one version: it keeps one change, or it drops changes. To **drop** a change is to end it with a resolve record, or to delete its file.
- To **follow** a change is to choose one of two changes (or two resolve records) of one version for this computer.
- A **trusted** copy of a key log is a copy that no program and no node can change: your own key log, your contacts, the key logs that you accepted for a branch, and the key logs of your trust file. An **offered** copy comes from an owners file or from a node. The records of the owners files and of a node are offered too: the tool takes one only when it decodes for the project and the branch, and the walk checks it.

### Before you start

- Keep the threshold below the number of owners. When each owner must sign each release, one lost recovery key stops each later change of owners. `propose` asks for `--all-must-sign` before it makes such a policy.
- When one owner is enough to sign (1 of n), an owner whom a change removes, and who did not approve it, can make a rival change later. Then each reader stops until its person chooses one change with `xpscapes owners follow`.
- Your first approval for a version is final. Your approval of another change for that version counts only after a resolve record drops the first change, and the owners before and the owners after the first change approve that resolve record. `owners approve` takes such an approval only from an owner of the policy before, so a change that adds a new owner can make your first approval final for ever.
- `approve` uses your recovery key. Without `--recovery`, the new entry names the same recovery key again. After you change to a new recovery key, destroy the old one. A person who finds the old key can make a second copy of your key log for each reader that does not have you as a contact.
- Add each owner as a contact, and ask each owner to add you.
- Keep your key log on one computer. Two computers that each add an entry make two copies of your key log that differ.
- Each owner after the change needs a device of each key type that the next policy needs. `propose` refuses the change otherwise.
- A new owner runs `xpscapes verify --accept` on the last release before their first `sign`.
- A key log holds at most 128 entries for all your projects. Each `approve` adds one entry. One entry can approve up to 64 records. `approve` refuses when your key log holds 126 entries: keep the last entries to replace a lost device.
- Run `xpscapes verify --accept` on the last release before you propose a change. The change starts at the release after the last release that you accepted.
- Make no release while a change is open. A release after the start of the change makes the change stale.
- Propose, join and approve the change of each branch in the Scape folder of that branch. One folder is one branch.
- Make the first release under the new owners soon. That release names the change, so a reader that does not hold the change yet asks for it.

### The steps

```sh
xpscapes owners propose --add keylog1:<ID of C> --dry-run
xpscapes owners propose --add keylog1:<ID of C>
xpscapes owners join releases/owners-v2-<12 hex>.json
xpscapes owners approve releases/owners-v2-<12 hex>.json --with /path/to/recovery --dry-run
xpscapes owners approve releases/owners-v2-<12 hex>.json --with /path/to/recovery
xpscapes owners
```

1. An owner of the policy now proposes the change. `--add <ID>` adds a new owner, who must be one of your contacts. `--remove <ID>` removes an owner. `--threshold <n>` sets the number of owners who must sign each release; the default is the threshold now. `--require-suite <type>` adds a key type that each release needs, and `--no-required-suites` removes each one. `--all-must-sign` accepts a threshold that equals the number of owners. The command writes `releases/owners-v<version>-<12 hex>.json`. Nothing signs. `--dry-run` writes nothing.
2. Commit the file and push it, or send it to the new owners. Pull before each step, so that each person adds to the newest file.
3. Each new owner runs `xpscapes owners join <file>` in their copy of the Scape folder. Each device that the change needs signs it one time: one device for each key type of the key log of the new owner and of the next policy. `--key <path>` names a device. A hardware key asks for a touch, and a hybrid key file asks for its passphrase. The command writes the signatures and the key log of the new owner into the file. Then the new owner commits the file or sends it back.
   - One device key counts for one new owner. Before a key signs, the command refuses a key that the check of the change counts for another new owner: `The join of <ID> in the change uses your device key <fingerprint>. One device key counts for one new owner: with your join it counts for none of you. Join with another device key of the type <type> (--key <file>), or ask <ID> to join with another key. Nothing was signed.` A join of yours with such a key does not count: the command signs again with another key and removes that join.
   - After the keys sign, the command writes nothing when your joins do not count, or when they take away the join of another new owner: `Your joins do not pass their own check: <reason>. Nothing was written.`
   - When each join of yours is there, the command signs nothing. It removes a join of yours that does not count, but never from a change that owners approved: a change with other joins has another ID, and their approvals do not count for it. Then it refuses: `The owners <IDs> approved this change as it is. ... Nothing was written.`
4. Each owner of the policy before runs `xpscapes owners approve <file> --with <recovery key>` after each new owner joined. The recovery key signs one new entry of your key log. The entry approves each record of the files that you give, so one touch approves several files. Your devices do not change. The command writes your key log, writes it also into each file, notes the record in `releases/<project>/<branch>/anchored.json` of your private folder, and sends your key log to your nodes. `--recovery <public key file>` names a new recovery key for the entry after this one. `--offline` asks no node and sends nothing.
5. When the approvals reach the threshold of the policy before, the change is in force. `xpscapes owners` (the same as `xpscapes owners status`) shows the owners of each version, each open change, who joined, who approved, who must still approve, the copies of key logs that differ, two changes of one version, each change that you follow (`followed` or `not used`), a last accepted release that a change made stale (with the line of `xpscapes verify --reset`), and the next command. It signs and writes nothing. Its exit code is 0 when the owners are known, 1 for two changes of one version or a record that is not valid, and 3 when it needs more records or key logs.

Two checks run first. Each one refuses with nothing signed and nothing written.

- **The last release.** `propose` and `approve` compare the start of the change with your last accepted release, the newest proof in `releases/` and the last release on each node of your identity and of `--node`. When they differ, the command prints `Your last accepted release is <C>, the folder has <N>.` (or the node) and asks you to run `xpscapes verify --accept` on the last release. It reads the sizes of the proofs in `releases/` first: it refuses more than 4,096 proof files or more than 64 MiB of them together before it reads one, and it compares the proofs with the highest release numbers. `--offline` skips the nodes and prints a warning.
- **Your own key log.** `approve` compares your key log with the copies on your nodes and in the owners files. A newer copy elsewhere gives `Your key log has a newer entry on <node>. Fetch it first: xpscapes rotate --fetch <node>.`

A Git merge of two versions of one owners file can stop with conflict marks. Then `join` and `approve` refuse and print `Git could not merge <file>. Take the other side: git checkout --theirs <file>. Then run this command again.` Run the command again: an owner who approved already gets `You approved this change already.`, with no touch, and the command writes the file again.

### The common cases

A touch is one signature of a hardware key. The cases assume one hardware key, an optional hybrid key file and one hardware recovery key for each person. The end-to-end test of `xpscapes owners` counts these touches.

| Case                                        | Steps                                                                                | Touches of the change | With the first release and `publish` |
| ------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------- | ------------------------------------ |
| A, the only owner, adds B (1 of A, B)       | A `propose --add B`, B `join`, A `approve`                                           | 2                     | 4                                    |
| A, the only owner, adds B (2 of A, B)       | A `propose --add B --all-must-sign`, B `join`, A `approve`                           | 2                     | 5                                    |
| A and B (2 of 2) replace B with C           | A `propose --add C --remove B --all-must-sign`, C `join`, A `approve`, B `approve`   | 3                     | 6                                    |
| A and B (1 of 2) go to 2 of 2, A alone      | A `propose --all-must-sign`, A `approve`                                             | 1                     | 4                                    |
| A and B (2 of 2) go to 1 of 2               | A `propose --threshold 1`, A `approve`, B `approve`                                  | 2                     |                                      |
| A, the only owner, gives the project to C   | A `propose --add C --remove A`, C `join`, A `approve`                                | 2                     | 4                                    |

A change costs one touch for each approval (the threshold of the policy before) and one touch for each hardware key type of each new owner. The first release after it costs one touch for each signature and one for `publish`. In the third case: C runs `verify --accept` on the last release (no touch), A signs (1), C adds an approval with `sign --proof` (1), and `publish` signs the push (1). A choice with `owners follow` and `verify --reset` cost no touch. In the last case, a later rival change of A never counts: A approved this change first for version 2. C runs `xpscapes owners` to see that the approval of A counts before C signs a release.

### What each owner sees before a key signs

`join` and `approve` print the change in plain words on stderr, then the key signs. For example:

```text
Change of owners for project project1:<hex>, branch branch1:main
  Version 1 → 2. It starts at release 13, after release 12 (stmt1:4f2a…).
  Owners before: 2 of A, B          Owners after: 2 of A, C
  B is no longer an owner. C is a new owner. C joined: yes.
  Approved so far: 0 of 2.   Warning: Each owner must sign each release. One lost recovery key locks the owners for ever.
This adds one entry to your key log. Your devices do not change. Your recovery key stays the same.
```

- A name is the name of a contact. A person who is no contact shows as an ID.
- `joined: yes.` shows only when the joins of the new owner pass the checks of the protocol, with the rule one device key, one person and `requireAttested`. Else the line shows `joined: no.` and the reason in one line.
- `Approved so far` counts the owners of the policy before whose approval counts now.
- The first warning is on the line `Approved so far`. Each other warning gets a line of its own. A warning says that fewer owners must sign each release, that the policy no longer needs a key type, that each owner must sign each release, or that removed owners can make a rival change later.
- `join` ends with `This shows that you take part. Only the owners before can approve the change.`
- With `--recovery`, the last line is `Your recovery key changes to the keys of --recovery.`

`approve` refuses a change that is not complete: a new owner who did not join yet, a change that does not come after the last accepted release, a second approval of yours for one version, and two changes of one version in the files of one command. `propose` refuses when an open change has its approvals already, when the next policy is the same, and when the change with the joins of each new owner cannot fit in 64 KiB. It warns when an open change has fewer approvals: `This makes a rival change. If both reach the threshold, every reader stops.`

### When something goes wrong

#### An owner stops in the middle

Drop the change:

```sh
xpscapes owners drop releases/owners-v2-<12 hex>.json
```

When no owner of the policy before approved the change and no Git commit holds its file, the command deletes the file. It reads the newest key logs of the owners from the nodes and from the owners files to know this. Else it writes a resolve record `releases/owners-v<version>-resolve-<12 hex>.json` that drops the change. Nothing signs. Then the owners of the policy before approve the resolve record with `xpscapes owners approve`. A reader also needs the approvals of the owners after the dropped change when that change is valid. An owner who approved the dropped change can approve a new change for that version only when the owners after the dropped change approved the resolve record too, also when that change was never valid. `owners approve` takes the approval of a resolve record only from an owner of the policy before, and only for the version after the last version in force: it cannot drop a change that is in force. After the resolve record has its approvals, propose the change again, and each owner can approve the new change.

`drop` takes the ID of the change (`stmt1:...`) when the file is gone: it reads the IDs that you approved on this computer. `--keep <file>` keeps one change of the version and drops each other change of that version.

When you approved another change for the version first, `approve` refuses: `You approved another change of owners for version <n>: <id>. Only your first approval counts. Drop it first: xpscapes owners drop <file or id>.` When a resolve record that drops it does not have its approvals yet, the text names the owners who must still approve it.

#### Two changes for one version

Two changes of one version can each get their approvals, for example from two owners in different folders. Then each reader stops. `xpscapes owners` and `xpscapes verify` print the two changes and exit with 1. `verify` prints `conflict:` and the text of the walk, then one line for each change with where it came from: an owners file, a node or the trust file. No release under either change verifies until then. There are two ways out:

1. One resolve record keeps one change: `xpscapes owners drop <file of the other change> --keep <file of the change to keep>`. The owners of the policy before, the owners after the kept change and the owners after the dropped change approve it. `xpscapes owners approve` takes these approvals only from owners of the policy before. Commit it. This ends the stop for each reader that gets the resolve record.
2. Each person chooses for their own computer:

   ```sh
   xpscapes owners follow stmt1:<ID of the change>
   xpscapes owners follow --none 3
   ```

   Before it writes, `follow` prints each change: where it came from, the owners after it, who approved it, where it starts, and the release that you accepted under it. Ask the person who gave you the Scape, or an owner who approved one of the changes, on a channel that you trust. The choice goes into `releases/<project>/<branch>/follow.json` of your private folder. `--none <version>` removes each choice of that version. `--trust <file>` makes the choice for the project and the branch of a trust file, with no Scape folder. A choice never makes a change valid, and no command makes a choice for you. When you accepted a release under the other change, run `xpscapes verify --reset` after the choice.

#### `verify` asks you to go back

`verify` prints `Run xpscapes verify --reset` in two cases:

- You accepted a release under the policy before, at or after the start of a change. The text is `This reader accepted release <n> under the policy before, but the owners changed the policy at release <from>. ...`.
- A resolve record drops the change that you accepted, you follow another change, or the change that you accepted no longer counts.

```sh
xpscapes verify --reset
xpscapes verify --reset --trust my-trust.json
```

The command prints the releases that stop being valid on this computer. Then it moves your last accepted release back to the release before the change. It needs the proof of that release in `releases/`. When the change starts at release 0, the command removes the last accepted release of the branch. It does not change `follow.json` or a trust file. When your trust file names a later release as the last accepted release, the command asks you to make the trust file again. No key signs. In any other case it changes nothing and prints `The changes of owners do not ask you to go back.`, the text of the walk when it has no valid answer, and `Nothing changed.`

#### A second copy of a key log

One person has one key log. Two copies that differ come from a recovery key that someone used twice: a thief of the key, or the person on two computers. The tool keeps the trusted copy and takes an offered copy only when it continues the trusted copy. It prints one of these warnings:

- `You hold a copy of the key log of <name> (...). Another copy from <source> differs from entry <n>. You keep your copy; you need not do anything. ...` Your copy counts. If you own a project with this person, tell its owners.
- `You got two newer copies of the key log of <name> that differ from entry <n> (...). You keep entries 0 to <n - 1>.`
- `You got two copies of the key log of <name> that differ from entry <n>: ...` You hold no trusted copy, so the person has no key log on this computer. A check where that person counts gives cannot verify. Remove the owners file that does not belong (`xpscapes doctor` lists it), or add the person as a contact.

To replace the copy of a contact, ask the person for the head of their key log on a channel that you trust. Then:

```sh
xpscapes contact add their-keylog.json --person keylog1:<their ID> --replace --head keylog1:<head entry ID>
```

The command prints both copies from the first entry that differs. It replaces the contact and the copy of the person in each `logs.json` of your private folder. This is the one way to change a trusted copy.

When your own key log differs from the copy on your nodes, `approve` refuses with `Another copy of your key log differs from entry <n>, and the nodes keep that copy. ...`. Review the replacement rules below before you fetch the node’s copy.

```sh
xpscapes rotate --fetch https://node.example.org
```

The command signs nothing. It accepts a verified continuation of your log. It refuses an older copy and a log for someone else.

- When the copies disagree and either side includes a [guardian recovery](#check-a-completed-guardian-recovery) after the last shared entry, the command keeps your copy and stops. It also stops if the node reports a conflict and the tool verifies two conflicting signed histories. Compare the histories with your guardians before you continue.
- For other conflicts, the command lists and **replaces your local entries** from the first difference onward. It lists the records those entries approved. Approve those changes again.

### After the change

- **`sign`** starts at the first policy in `xpscapes.json` and goes through the changes in `releases/`. The owners of the last version sign. The first release under a new version names the change of owners. When a change is open, `sign` prints `Warning: A change of owners is open: <file>. This release makes it stale.` and signs. Each person whose last accepted release comes before the release after which the last change starts gets `Run xpscapes verify --accept on release <n> (<id>) first.` A person who accepted a release under the policy before, at or after the start of a later change, gets the text of [`verify` asks you to go back](#verify-asks-you-to-go-back).
- **`sign --proof`** checks the approval with the owners of the version of the release.
- **`verify`** prints `Owners changed: version 1 → 2 at release 13.` for each change, and each warning of the changes. A refusal of your own folder uses the owners of the last version, so a new owner checks in their own folder. When the check needs a record or a key log, `verify` exits with 3 and prints one line for each need, with the name of a contact and a command: `Run git pull in the Scape folder, or xpscapes contact add <file>.` When the walk through the changes has needs and the project names a repository, `verify` asks the first node of your identity one time for the changes of owners of the branch, also when the release verifies. The records and the key logs of the node are offered. When the tool did not take offered records, `verify` prints `This computer did not take <n> offered records of changes of owners: a copy of a record that it holds already, no change of owners of this project and branch, or the limits of a trust file leave it out.` When it did not take offered key logs, it adds `This computer did not take <n> offered key logs: they cannot be read, or the limits of a trust file leave them out.` When you accepted a release under the policy before, at or after the start of a later change, `verify` prints `invalid:` and the text of [`verify` asks you to go back](#verify-asks-you-to-go-back), and exits with 1.
- **`verify --trust`** starts at the first policy of the trust file. A trust file holds `project`, `branch`, `policy` (the first policy), `logs`, `changes` (the changes, resolve records, and scope records of the branch, in base64), `follow`, `root`, `heads`, and an optional `checkpoint`. On a plain place, `root` is `null`, `heads` is `[]`, and the checkpoint has `segment: null`. On a role project (`software:<name>` or `registry:<name>`), `verify` checks the release under the pinned root, its grants, and its scope heads (see [Manage a root and its scopes](#manage-a-root-and-its-scopes)). `borrow` and `owners follow --trust` work on plain places only and stop on a scoped trust file. The logs of the trust file are trusted after your own key log, your contacts, and `logs.json`. The command also reads the owners files of the Scape folder of the proof when its `xpscapes.json` names the same project and branch. The choices of the trust file and of `follow.json` count together. When they choose different changes, the command refuses: `Your trust file follows <Y> and this computer follows <X>. ...`.
- **`verify --accept`** stores the release with its policy and the change of owners that made the policy. It writes `releases/<project>/<branch>/logs.json` with the key log of each owner of the versions up to the release: these copies are trusted for the branch from then on. For a role project, it also stores `root.json`, `records.json`, and `heads.json`. It updates each contact whose key log is newer and prints `Updated the key log of <name>: <n> entries.` It adds no contact: for a person who is no contact it prints the `xpscapes contact add` command. `verify` without `--accept` writes nothing.
- **`publish`** checks that you are an owner of the last version. It sends the key log of each owner of the versions up to the release, then the owners files of those versions that the node does not hold: the changes of the path, the resolve records, and each change that a resolve record drops. It sends them version by version, and in one version first the resolve records, then the changes that they drop, then the change of the path. It sends no open change and no rival that does not count. Then it pushes the source and sends the release. A node answers 201 when it stores a file and 200 when it holds it already. A refusal stops the command with the plain text of the node: 422 with the needs, 409 for a release after the start of the change, 403 for a record that is not valid. The node of this repository does not store each of these files yet, and it refuses a release under a version after the first policy: see [the node](../packages/protocol/policy-change.md#the-node).
- **`borrow --trust`** uses the same trust as `verify --trust`, with `follow.json`. It reads no owners file and asks no node.
- **`doctor`** checks the owners files, the copies of key logs that differ, the walk through the changes, an open change, a stale change, a choice in `follow.json` that is not used, the entries left in your key log, each approval that used a recovery key file (`This approval used a key file: no touch proved it.`), and scope warnings (60 days and 30 days before a grant ends, 7 days before the newest scope head ends, a head signer in a delegate team, and a head signer key on a computer that holds a root owner key).

## Manage a root and its scopes

A root place has no `software:` or `registry:` prefix in its project name. The root owners approve grants and revokes for role projects (`software:<name>` and `registry:<name>`). Separate head signers sign short-lived scope heads.

```sh
xpscapes scope root xpscapes root --heads head1-keylog.json head2-keylog.json --head-threshold 1
xpscapes scope grant software:xp-cli main --delegate team-policy.json --days 180
xpscapes owners approve releases/scope-<12 hex>.json --with /path/to/recovery --channel /path/to/root-acts
xpscapes scope renew software:xp-cli main --days 180
xpscapes scope revoke software:xp-cli main --through stmt1:<release ID>
xpscapes scope head --days 14 --channel /path/to/root-acts
xpscapes scope fetch software:xp-cli main --out evidence.json
xpscapes scope status software:xp-cli main
```

- **`scope root <project> <branch> --heads <key logs> [--head-threshold <n>]`** writes `root.json` and prints the chain ID. It refuses a project with a role prefix and refuses a head signer who is also a root owner.
- **`scope grant <project> <branch> --delegate <policy.json | me> --days <n>`** writes `releases/scope-<12 hex>.json`. A grant lasts at most 399 days. Pass `--bounds-min <n> --bounds-owners <ids>` to allow bounded delegate owner changes. Naming a new delegate requires `--through <release id>` (a release you hold) or `--none`. Re-granting a policy whose earlier grant ended requires `--revive`. One root holds at most 64 live scopes.
- **`scope renew [<project> <branch> | --all] --days <n>`** extends the end date of a live grant (at most 399 days) and can widen `--bounds-owners` or lower `--bounds-min`. It warns at 56 of 64 records in one root version.
- **`scope revoke <project> <branch> (--through <release id> | --none)`** writes a revoke record file that ends a live grant.
- **`owners propose`** on a root place auto-fills `carryDelegations` with each live scope tip and copies `headSigners` from the top step. Use `--head-signers <ids> --head-threshold <n>` to change head signers, and `--end <project> <branch>` to drop a scope from `carryDelegations`.
- **`owners approve <file>... --with <recovery key>`** approves up to 64 owner changes, resolve records, grants, or revokes in one key log entry. It prints each record before signing, pushes approved root acts to the `root-acts` Git repository when configured, and sends them to nodes. It refuses a second approval at the same position, a stale or broken carry tip, or a renewal after a delegate removed a device key.
- **`scope head [--days <n>]`** reads the `root-acts` Git repository (`--channel`, `$XPSCAPES_ROOT_ACTS`, or `$XPSCAPES_HOME/root-acts`) and nodes, merges key logs, and checks alarms. A head lasts at most 29 days (default 14). The command refuses to sign if the channel is unreadable, if a node clock differs by more than 5 minutes, or if the root owners approved an unheld root change. If a single scope or its delegate has an unheld change, the command omits that scope and signs the rest. It sends the head to each node and retries up to 3 times when a node answers `422 D-HEAD-NEED`.
- **`scope fetch [<project> <branch>] [--out <file>]`** queries nodes for scope evidence, checks every answer only against the built-in root, and writes a portable evidence file only to `--out`. It never changes your private folder and never reads a `root.json` file from the working folder.
- **`scope status [<project> <branch>]`** shows the chain, segments, live grant end, newest head end, `usableUntil`, ended state, pending needs, and warnings under the built-in root. It never reads a `root.json` file from the working folder.
- **`sign` in a role project** reads the owners from the live grant instead of `xpscapes.json`. A role `xpscapes.json` has no `policy` field, and `sign` refuses `--owner`, `--threshold`, and ended live grants. It warns when fewer than 30 days remain on the live grant. Before a key signs, `sign` and `sign --proof` refuse a release at or after the cut of a change of the delegate owners that the bounds of the live grant do not allow, with the text of the reader: `The release is under the change of owners <ID> of the delegate, which grant <ID> does not allow. Nothing was signed.` (a grant with no `--bounds-*` allows no change). Both refuse when your last accepted release is of another grant and at or past the start of the live grant: `Your last accepted release (<n>) is at or past the start (<s>) of the live grant <ID>. Run xpscapes verify --reset first.` The first release of a grant reads the release before the start of the grant as the one before it, also when the delegate owners changed at that start. They check and count with the key logs that `verify` gives the reader: the owners and head signers of the root, the delegate owners and bounds of each grant, and the owners of each change of the root and of this place come first, within the 64 key logs of a trust file.
- **`verify` on a role project** checks the release only under the built-in root (`ROOT_BOOTSTRAP`). It has no `--root` option and never reads a `root.json` file from the working folder. When a stored `root.json` in your private folder names another root, the command refuses (`This place already has a checkpoint under the root <project> <branch> <chain>. Remove its folder to start again.`) and writes nothing. For the official registry (`registry:xpscapes main`), an invalid saved trust file is ignored with a warning. Use `--evidence <file>` for offline evidence, `--fetch` to query nodes in memory without writing to disk, `--fetch --accept` to store verified state, and `--reset` when a cut or revoke moves the accepted release back. Exit codes are 0 (verified), 1 (invalid or conflict), 2 (wrong command line), and 3 (cannot verify, including `D-NO-ROOT`).

## Let an agent propose a draft

```sh
xpscapes delegate grant --agent agent.pub --count 5 --days 3
xpscapes delegate draft releases/<name>.scape --delegation delegation-<id>.json --key agent --number 1
xpscapes delegate check releases/<name>.draft-1.json --package releases/<name>.scape
```

You sign the grant with your hardware key. The agent signs each draft with its key file and needs no terminal. A draft names a package. It is never a release. A grant allows at most 100 statements and lasts at most 30 days. Each reader refuses a larger grant, also one that another program made.

## Facts that the code does not show

- **The tool is not the security boundary.** A program on your computer can start `ssh-keygen` itself. The PIN and the touch of the hardware token are the boundary. The tool only refuses to weaken them: it starts `ssh-keygen` with no key agent and no askpass program, and it refuses a hardware key when no person is at a terminal.
- **The tool stores each signature in its one form.** Each reader takes a signature text only in one form: the armor that `ssh-keygen -Y sign` writes (LF line ends, base64 lines of 70 characters), with P-256 integers that are minimal and have a low s. About half of the P-256 signatures that `ssh-keygen` makes have a high s. So the signer writes each signature that it gets from `ssh-keygen` on this computer in the one form, and `ssh-keygen -Y verify` still says "Good" for it. If `ssh-keygen` writes a text that is not a signature in a known form, the command stops with `The signer did not write an SSH signature in a known form.` The tool never changes a signature text of another person. A P-256 signature that you make by hand is refused about half of the time: sign with the tool. The rules: [Each signature has ONE form](../packages/protocol/policy-change.md#each-signature-has-one-form).
- **Do not use `ssh-keygen -Y verify` to decide trust.** It accepts a signature that a hardware token made with no touch. The reader of this project checks the touch, the PIN and the application of the key.
- **A hybrid key file does not prove that a person signed.** Only the hardware key does. The hybrid key adds a post-quantum signature to the same bytes.
- **There is one hybrid key type.** The protocol knows the type `ssh-mldsa44-ed25519`, which OpenSSH 10.6 and later write. OpenSSH 10.5 wrote `ssh-mldsa44-ed25519@openssh.com` for the same kind of key, and the signed bytes do not hold the name, so one key would have two names. The tool and each reader refuse the older name wherever they read a key or a signature: `The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.` Make such a key again with OpenSSH 10.6 or later. A key log that already names such a key is not valid, so `rotate` cannot change it: make a new identity with `init`.
- **A release names a commit and the digest of its source tree.** A reader trusts the manifest digest of the package. The commit ID alone is only a pointer. The source tree digest covers the SHA-256 of each file of the commit, so `verify --source` checks the source itself. `sign` refuses a folder or an index that does not hold the commit as it is, and a package whose files are not exactly the files of the commit at the paths that the tool packs, so that the package and the commit hold the same files. A node does not check the digest yet: only `sign`, `sign --proof`, `verify --source` and `doctor` compute it.
- **The policy ID is the hash of the owners and the threshold.** The hash also covers each optional field when the policy has it: `version`, `chain`, `requiredSuites`, `requireAttested`, `requireSourceTree`, `forbidGuardians` and `headSigners` (the persons who sign the heads of the scopes of a root place; never an owner of the same policy). The tool reads each of these fields with the shared rules of the protocol package. `owners propose` keeps the `headSigners` of the policy before. `xpscapes.json` holds the first policy of the project for ever: the tool refuses a policy with a `version` there. A change of owners holds the next policy with its `version` and its `chain` (the ID of the first policy). The tool writes `requiredSuites`, and `requireSourceTree` only with `owners propose --require-source-tree`. Under `requireSourceTree` a reader refuses a release with no source tree digest; `sign` writes the digest in each release, so it signs under this policy. It does not sign under a policy with `requireAttested`. A change can never turn off `requireAttested` or `requireSourceTree`. `publish` sends each field of the first policy, and the node reads the policy with the same shared rules. A node computes the ID with the same rule. A release names the ID inside its signed bytes. To change the owners, see [Change the owners](#change-the-owners).
- **`verify` never stores a release unless you add `--accept`.** A file cannot prove that no newer release exists.
- **The files of a place.** The private folder holds the files of each place (a project and a branch) in `releases/<project>/<branch>/`:
  - `checkpoint.json`: the release that you accepted, with exactly 9 fields: `id`, `sequence`, `manifest`, `updatedAt`, `project`, `branch`, `policy`, `rotation`, and `segment`. `rotation` is the ID of the change of owners that made the policy, or null under the first policy. `segment` is null on a plain place, or the grant ID on a role place. The companion app reads and writes the same file. The tool refuses a file with a missing or unknown field (`The file <path> has a field that this program does not know, or lacks one.`), and a file whose policy is not the policy of its change of owners (`The checkpoint <path> does not agree with the changes of owners. Move it away, then run xpscapes verify --accept on the last release that you trust.`).
  - `root.json`: the canonical root bootstrap file for a root place or accepted role place (mode `0600`). Once a folder pins a root, the tool refuses another root (`This place already has a checkpoint under the root <project> <branch> <chain>. Remove its folder to start again.`).
  - `heads.json`: up to 16 signed scope heads (`{ "heads": [...] }`), kept in `keepHeads` order (mode `0600`).
  - `records.json`: up to 192 base64-encoded root, scope, and delegate records (`{ "records": [...] }`, mode `0600`).
  - `logs.json`: the key logs that you accepted for the branch, written by `verify --accept`.
  - `follow.json`: your choices of `owners follow`.
  - `anchored.json`: the changes of owners and resolve records that you approved on this computer.
- **The checkpoint only moves forward.** `verify --accept`, and `publish` after the node confirms the release, write `checkpoint.json` through one guard of the protocol package (`checkpointMoves`). The guard refuses a move between a checkpoint with a `segment` and one without: `A checkpoint under a grant cannot become one without a grant, or the other way.` It refuses an older release: `You accepted release <n> of this branch already. Release <m> is older and cannot replace it.` It refuses another checkpoint with the same number: `You accepted another release <n> of this branch already. Two releases with one number are a conflict: ask the owners.` Inside one segment, it refuses a move from a change of owners back to the first policy: `You accepted a release under a change of owners. A release under the first policy cannot replace it.` A move into a new segment may set `rotation` to null. `verify --reset` is the one way back.
- **A checkpoint of a place under a root.** A `checkpoint.json` with a `segment` that is not null belongs to a role project under a root. Plain commands (`borrow`, `publish`, and plain-project `sign` or `verify`) refuse to mix a scoped checkpoint with a plain place (`A checkpoint under a grant cannot become one without a grant, or the other way.`).
- **Files made before this change.** A trust file or a checkpoint made before this change has no root, heads or segment, so it does not open. Verify the release again and accept it: xpscapes verify --accept.
- **The names of the folders.** The tool names the folder of a project or a branch with `folderName` of the protocol package. The companion app uses the same rule. An ID of 1 to 100 characters of `a-z`, `0-9` and `:._/-`, that starts with a letter or a digit, keeps its name: the tool writes `:` as `%3A` and `/` as `%2F`. So `software:xp-cli` is `software%3Axp-cli`, and `release/2` is `release%2F2`. Each other ID gets a folder named `sha256-` and the hex SHA-256 of the ID: an ID with an upper-case letter, a space or another character, an ID that starts with `sha256-`, an ID that ends with a dot, and a Windows device name such as `con`, `nul`, `com1` or `lpt1.txt`. An ID with many `:` or `/`, whose name would have more than 100 characters, also gets that folder. So two IDs never share a folder, no folder name has a character that a disk refuses, and no name is too long for a disk. An ID that is not valid Unicode text has no folder: the tool refuses it. The tool does not read a folder of the rule before this change, also not for `contact add --replace`. When a place has such a folder, verify the release again and accept it: xpscapes verify --accept.
- **An act of the person alone needs the hardware key.** A grant to an agent and a request to a node are such acts. When your identity has a hardware key, the tool signs them only with that key, and each reader refuses such an act from a key file.
- **The dev server is open to each program on this computer, by design.** An AI or another tool reads and changes the Scape through it, or in the files, while the Scape plays. The server has no key and no password, and it must not get one: a person and their programs work on a Scape together. The server checks the address and the origin of each request, so a page of another site in your browser cannot write through it. A program can change the Scape that you work on. It cannot approve a release: only the keys of the owners can.
- **The push of `publish` is strict.** Git follows no redirect, stops when the node sends no data for 60 seconds, and never asks for a user name or a password.
- **A signed push must be quick.** The server gives a push 30 seconds between its two steps. Touch the token at once when it blinks.
- **A standalone Scape uses the stock operations.** A package cannot hold `plugins/`. A Scape with its own operations plays only in a checkout of this repository.
- **A request for a repository is good on one node for a short time.** The signed record names the address of the node and the time of the request. The node refuses a request from more than 15 minutes ago or for another node. Set the clock of your computer correctly.
- **A node needs the key log of each owner.** `publish` sends your key log and the key log of each other owner of the versions up to the release, from your contacts, `logs.json` and the owners files. The node refuses a new repository when an owner of the first policy has no key log on the node. When a co-owner changed their keys, the first `publish` after you took their new key log sends it to the node.
- **A change of keys keeps only what it names.** The entry of the change lists the statements of each removed device that stay valid. One entry holds at most 64 KiB, which is about 850 statements. `rotate` lists one ID for each chain, so it keeps about 850 chains. A reader accepts a release before a kept release only with the proofs of the releases between. A key log holds at most 128 entries. The private folder does not list your releases, so you name each folder of proofs yourself.
- **A key that was a device can never change a key log.** Each reader refuses such an entry, also when an older entry names the key as a recovery key by mistake. A stolen device stays outside for all time.
- **A reader with an old key log of an owner gets no answer, not a refusal.** When an owner changed all their keys, the reader cannot tell their new key from the key of a stranger. `verify` answers "cannot verify" and names `xpscapes contact add`.
- **A recovery key is used one time, unless you name it again.** The key log holds only the hash of the next recovery key. That hides the key until its first use. `rotate` says so when the key that signs stays your recovery key. `owners approve` names the same recovery key again unless you give `--recovery`.
- **`rotate` cannot change the paths of your key files alone.** The identity file holds the paths. They change only with an entry of the key log.
- **The companion app and the tool share the contacts.** The file is `contacts/<64 hex digits of the ID>.json` in the private folder. It holds the key log in `log` and the name in `displayName`. The tool reads only these two fields, and it refuses a file with no `log`. It keeps each other field when it writes the file. A key log file for `contact add` is another file: the list of entries of `identity/keylog.json`.
- **A trust decision for a new contact is yours.** The tool never adds a person from a proof, a package or a release. For a person that you have, it takes a newer key log with no question: only the holder of the recovery key can continue a key log.
- **What the tests prove.** The tests sign with software stand-ins that make the same bytes as a hardware token, and with real key files through the real `ssh-keygen`, including a hybrid key of OpenSSH 10.6. No test touches a hardware token. `publish` is tested against a stand-in for the node that checks each request as the node does. `publish.real.test.ts` and `rotate.real.test.ts` run the whole way against the real node (`apps/node`, or the `app.ts` that `XPSCAPES_NODE_APP` names). The second one changes the keys of a person, and shows that the node then refuses a release of the removed key and takes a signed push of the new key.
- **A closure ID proves the meaning, not each byte.** Comments and the layout of an entry are not part of the ID. So a node can send a package with other comments, and the ID stays the same. The tool then writes those files. With `--trust` the owners approve the exact package, and this cannot happen.
- **A closure ID names the root and the extensions.** The hash covers the name of the selected entry (the root), the name, the extension and the digest of each media file, and a domain tag (`xpscapes:closure2`) before the bytes. So a node cannot send a media file under another extension, or the other entry of two entries that read each other. The tool compares an ID only with the ID that it calculates on this computer. A part with an entry that does not read has no ID: repair the entry first.
- **The tool never uses the files in the expression record of a node.** It asks for the summary of the record (`?summary=1`), which has no files. It takes the repository, the release, the manifest, the project, the branch and the entry from the first item of `sources`. It reads the package itself.
- **Limits.** A package holds at most 256 MiB. A node can take less: `publish` reads the limit of the node and refuses a larger package before it sends anything. The tool reads at most 1 MiB of a JSON answer or an error answer of a node, at most 2 MiB of the changes of owners of a branch, and no more of a download (a package, a proof, a key log) than the limit of that file. It reads each answer through the shared reader of `@xpscapes/protocol`: the reader counts the bytes that arrive, and it refuses a larger declared length before it reads. `publish` asks a node for one repository on `/meta` and for one release on `/releases/<ID>`, so it has no limit on the number of releases of one repository. The tool was run on macOS only.

## Larger ideas FUTURE_TASK

- One `owners propose` for several branches, an approval with `rotate`, and `--require-attested`.
- Screens (`public/screens/`) in a package that the tool writes.
- A lock that the tool and the companion app share for `inbox/state.json`.
- A command that moves an identity to another computer, and one that changes only the paths of the key files.
- A list of your own releases in the private folder, so that `rotate` keeps them with no folder names.
- Runs on Windows and Linux.
