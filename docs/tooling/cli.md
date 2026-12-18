# The xpscapes tool

`xpscapes` is the command-line tool for a person who makes a Scape. It works on a Scape folder that is outside this repository. It makes your identity from your keys, starts a Scape, plays it while you edit, borrows an expression, and packs, signs, verifies and publishes a release. Code: [`tooling/cli/`](../../tooling/cli/). The terms: [docs/concept.md](../concept.md).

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

1. The first command makes a key inside a hardware token. `verify-required` makes the token ask for its PIN for each signature. Without it, the tool refuses each signature of the key.
2. The second command makes a hybrid post-quantum key file. Give it a passphrase. This key adds a post-quantum signature to a release. It cannot prove that a person signed.
3. Make a recovery key on another computer, or move its private file away after you make it. The tool needs only its `.pub` file.

Run `xpscapes doctor` before you continue. It names the `ssh-keygen` that the tool uses and tells you if that OpenSSH can talk to a hardware token.

## Make your identity

```sh
xpscapes init --key ~/.ssh/xpscapes_sk --pq ~/.ssh/xpscapes_pq --recovery /path/to/recovery.pub
```

Each device key signs the first entry of your key log one time. The hardware key asks for its PIN and a touch. Your ID is the hash of that entry: `keylog1:` and 64 hex digits. It depends on no host and no name.

With two hardware tokens you have two choices.

- Give the second token as `--backup`. Then each token can sign a release, and you need a third key for recovery.
- Give the public key of the second token as `--recovery`, and keep that token in a safe place. Then one token signs, and only the other one can change your key log.

`xpscapes init --show` prints the identity that the computer holds.

## Change your keys

Use `rotate` when a device is lost or stolen, or to add a device. Your ID stays the same: the command adds one entry to your key log. Only a recovery key can make this entry. A device key can never change the log.

```sh
xpscapes rotate --with ~/.ssh/recovery --key ~/.ssh/new_sk --pq ~/.ssh/xpscapes_pq \
  --recovery /path/to/next-recovery.pub --keep-proofs my-scape/releases --dry-run
```

1. `--with` is the recovery key that signs the change: one that the last entry of your key log named.
2. `--key`, `--backup` and `--pq` name each device key that you want after the change. A device that you do not name is removed.
3. `--recovery` is the public key of the recovery key for the next change. Use a new key. The key that signs now is known from now on. The command refuses a key that is or was one of your device keys.
4. When the change removes a device, say what you keep. `--keep-proofs <folder>` keeps each release with a proof file (`*.proof.json`) in that folder that the removed device signed. The command checks that signature: it does not keep a proof with no good signature of the removed device. For a Scape this is its `releases` folder. Give the option one time for each Scape. The entry holds one ID for each chain: the last kept release of the chain. That release keeps each release before it in its chain. A reader then needs the proofs of the releases between, so keep each `releases` folder whole. The command cannot know who signed a release. On a branch where this computer accepted a release (with `publish` or `verify --accept`), it keeps the accepted release and each release that the proofs show before it. It does not keep a release after the accepted one, another release with the number of the accepted one, or a release that the proofs do not connect to the accepted one. On a branch with no accepted release, it keeps the last release of each chain and asks you to check that you made it. Before the key signs, the command shows each release that it keeps and each release that it does not keep, with the reason. When the paths hold no proof of the accepted release, the command says so: it cannot see who signed that release, and it does not keep it. To keep a release after the accepted one, accept it first with `xpscapes verify <package> --proof <file> --accept`, or name it with `--keep <id>`. A kept release with the number of another release of the paths on one branch is refused: one of them can be from a thief of the device. The message marks the release that the rules of the command keep. Leave the proof of the release that you do not keep out of the folder, or name the release that you keep with `--keep <id>` and give no `--keep-proofs` for that folder. `--keep <id>` always keeps that statement, for example a release or a grant to an agent. A release that you name also keeps each release before it in its chain. `--keep-nothing` keeps none.
5. `--dry-run` shows the change. It signs nothing and writes nothing. Run the command without it when the list is right.

From then on a reader with your new key log refuses each statement of a removed device unless the entry keeps it. This is also true for an old release. So a thief of the device cannot sign in your name with an old date. A reader with your old key log does not know of the change.

A kept release also keeps each release before it in its chain: each release names the ID of the release before it, and the ID is a hash of its bytes. `verify` and `sign --proof` read the other proof files in the folder of the proof (`*.proof.json`, plain files only, at most 10,000). They give the check the chain from the release to each later release that a key log of the reader keeps. A side chain that someone adds to the folder does not hide that chain. So a reader with your `releases` folder verifies an old release after a device change with no extra option. A copy of one proof alone in another folder does not prove the chain. Then the reader refuses an old release that only a later release keeps. `verify` says that the proof names a key that its owner removed later, and that the proofs of the later releases must be in the folder of the proof.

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
3. When a contact changes their keys, run `xpscapes contact add` again with their new key log. The command needs no ID then. It takes only a key log that continues the one that you hold. It refuses an older key log, and it refuses a key log that does not agree with yours.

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
| `xpscapes.json` | The project ID, the branch ID, the repository name and the ownership policy.           |
| `releases/`     | The packages and the proofs that `pack` and `sign` write. Git ignores the packages.    |

A package holds `scape.pal`, the playable files in `content/` and the records in `statements/`. Nothing else travels: no notes, no project file, no hidden file, no file behind a symbolic link.

`xpscapes dev` serves the player on this computer. While the command runs, each program on this computer can read and change the Scape: in the files of the folder, or through the server. So an AI or another tool can work on the Scape with you in real time. The server asks for no key, no password and no browser header: `curl -X PUT --data '100' http://127.0.0.1:<port>/live/entry/tempo` sets the tempo while the Scape plays. Use the port that the command prints. With `--lan`, each device on the network can do this too. Use `--lan` on a network that you trust.

`xpscapes dev` keeps the session words and the history of edits in `.scape-live/` in the Scape folder. `xpscapes new` writes `.scape-live/` into `.gitignore`, and a package never holds the folder. See [the live folder](../apps/player/harness.md#the-live-folder) for its files, the history, undo and labels.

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
xpscapes borrow closure1:<64 hex digits> --node https://node.example.org --dry-run
```

The ID is `closure1:` or `closure2:` and 64 hex digits. It is the SHA-256 of the meaning of the entry, of what it reads and of its context. The tool gets the package from the node and calculates the ID again on this computer, in the version of the ID that you gave. When the node sends another expression, the tool refuses it and writes nothing. So you need no trust in the node for the meaning. With `--trust <your trust file>` the tool also checks the release proof of the owners, and the reference is dynamic.

## Make a release

```sh
git add -A
git commit -m "First release"
xpscapes sign
xpscapes verify releases/<name>.scape --proof releases/<name>.proof.json --accept
xpscapes publish releases/<name>.scape --proof releases/<name>.proof.json --node https://node.example.org
```

The Scape folder must be the top folder of its own Git repository. A release names a commit of the whole repository, and a push sends the whole repository.

1. `sign` packs the folder, names the last commit as the source, and shows what you approve. Then each key that the release needs signs one time. It compares each packed file with the commit, so it also finds a file that Git ignores. The first `sign` writes the ownership policy into `xpscapes.json`. Commit that file.
2. `verify` gives one of three answers: verified, invalid, cannot verify. Freshness is a separate answer. After a release that you accepted, the command takes `same`, `next` and `resolved` (the next release that ends a conflict and names the release that you accepted). It refuses `jump` (the release skips releases), `fork` (the release follows another release), `rollback` and `conflict`. A release under a newer version of the ownership policy, or a policy that needs attested keys, gives cannot verify. In the folder of a project that you own, the command uses `xpscapes.json`, your key log and the key logs of your contacts. In any other folder, give your own trust file with `--trust`.
3. `--accept` stores this release as the last one that you accepted. The next `sign` then makes the release after it. The stored release only moves forward: an older release, a second release with the same number, a release that skips releases, a release that follows another release and a release under other owners are refused.
4. `publish` checks the release again before it sends anything. Then it asks the node for its address, its protocol and its limits. The node must give the address that you gave with `--node`. Then the command sends your key log, the request for the repository, a signed push of the source, the package and the proof. When the node holds the release already, it sends nothing. The push goes to the Git branch that the node holds for the repository. At the end the command reads the release and the proof back from the node, checks the approvals of that proof, and stores the same checkpoint as `--accept`. `--dry-run` asks the node only for its address and its limits. It shows what the command would send, and sends nothing of yours.

For a project with two owners, the author gives `--owner <person>` before the first release and `--with <person>` on each release. The second owner runs `xpscapes sign --proof <file> --package <file>` in a copy of the project and adds an approval to the same bytes. This form prints the same list of changes for the package that it gets. When the old files are not on this computer, it prints a warning and each file of the package, and it goes on. It refuses `--allow-unlisted`. Each owner adds the other one with `xpscapes contact add`. Each owner runs `xpscapes verify` with `--accept` on each complete release. An owner who skips one cannot approve the release after it.

Exit codes of each command: 0 for success, 1 for a refusal, 2 for a wrong command line, 3 when a check has no answer yet.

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

## Let an agent propose a draft

```sh
xpscapes delegate grant --agent agent.pub --count 5 --days 3
xpscapes delegate draft releases/<name>.scape --delegation delegation-<id>.json --key agent --number 1
xpscapes delegate check releases/<name>.draft-1.json --package releases/<name>.scape
```

You sign the grant with your hardware key. The agent signs each draft with its key file and needs no terminal. A draft names a package. It is never a release. A grant allows at most 100 statements and lasts at most 30 days. Each reader refuses a larger grant, also one that another program made.

## Facts that the code does not show

- **The tool is not the security boundary.** A program on your computer can start `ssh-keygen` itself. The PIN and the touch of the hardware token are the boundary. The tool only refuses to weaken them: it starts `ssh-keygen` with no key agent and no askpass program, and it refuses a hardware key when no person is at a terminal.
- **Do not use `ssh-keygen -Y verify` to decide trust.** It accepts a signature that a hardware token made with no touch. The reader of this project checks the touch, the PIN and the application of the key.
- **A hybrid key file does not prove that a person signed.** Only the hardware key does. The hybrid key adds a post-quantum signature to the same bytes.
- **The two hybrid key types do not mix.** OpenSSH 10.5 writes `ssh-mldsa44-ed25519@openssh.com`. OpenSSH 10.6 writes `ssh-mldsa44-ed25519` and cannot read the older type. The tool takes the type from the `.pub` file. All owners of one policy need the same type.
- **A release names a commit, and the commit is only a pointer.** A reader trusts the manifest digest of the package. `sign` refuses packed files that differ from the commit, so that the pointer leads to the right source.
- **The policy ID is the hash of the owners and the threshold.** The hash also covers each optional field when the policy has it: `version`, `chain`, `requiredSuites`, `requireAttested`, `requireSourceTree` and `forbidGuardians`. The tool reads each of these fields with the shared rules of the protocol package, but it writes only `requiredSuites`. It does not sign under a policy with `requireAttested` or `requireSourceTree`, and `publish` refuses a policy with a field that a node does not take yet. A node computes the ID with the same rule. A release names the ID inside its signed bytes. This version of the tool cannot change the owners of a project.
- **`verify` never stores a release unless you add `--accept`.** A file cannot prove that no newer release exists.
- **The accepted release is stored with its project, its branch and its policy.** The file is `releases/<project>/<branch>/checkpoint.json` in the private folder. The companion app reads and writes the same file. An ID with an upper-case letter or more than 100 characters gets a folder named by its SHA-256 digest, because some disks ignore the case of letters.
- **An act of the person alone needs the hardware key.** A grant to an agent and a request to a node are such acts. When your identity has a hardware key, the tool signs them only with that key, and each reader refuses such an act from a key file.
- **The dev server is open to each program on this computer, by design.** An AI or another tool reads and changes the Scape through it, or in the files, while the Scape plays. The server has no key and no password, and it must not get one: a person and their programs work on a Scape together. The server checks the address and the origin of each request, so a page of another site in your browser cannot write through it. A program can change the Scape that you work on. It cannot approve a release: only the keys of the owners can.
- **The push of `publish` is strict.** Git follows no redirect, stops when the node sends no data for 60 seconds, and never asks for a user name or a password.
- **A signed push must be quick.** The server gives a push 30 seconds between its two steps. Touch the token at once when it blinks.
- **A standalone Scape uses the stock operations.** A package cannot hold `plugins/`. A Scape with its own operations plays only in a checkout of this repository.
- **A request for a repository is good on one node for a short time.** The signed record names the address of the node and the time of the request. The node refuses a request from more than 15 minutes ago or for another node. Set the clock of your computer correctly.
- **A node needs the key log of each owner.** `publish` sends your key log and the key logs of the other owners from your contacts. The node refuses a new repository when an owner has no key log on the node. When a co-owner changed their keys, the first `publish` after you took their new key log sends it to the node.
- **A change of keys keeps only what it names.** The entry of the change lists the statements of each removed device that stay valid. One entry holds at most 64 KiB, which is about 850 statements. `rotate` lists one ID for each chain, so it keeps about 850 chains. A reader accepts a release before a kept release only with the proofs of the releases between. A key log holds at most 128 entries. The private folder does not list your releases, so you name each folder of proofs yourself.
- **A key that was a device can never change a key log.** Each reader refuses such an entry, also when an older entry names the key as a recovery key by mistake. A stolen device stays outside for all time.
- **A reader with an old key log of an owner gets no answer, not a refusal.** When an owner changed all their keys, the reader cannot tell their new key from the key of a stranger. `verify` answers "cannot verify" and names `xpscapes contact add`.
- **A recovery key is used one time, unless you name it again.** The key log holds only the hash of the next recovery key. That hides the key until its first use. `rotate` says so when the key that signs stays your recovery key.
- **`rotate` cannot change the paths of your key files alone.** The identity file holds the paths. They change only with an entry of the key log.
- **The companion app and the tool share the contacts.** The file is `contacts/<64 hex digits of the ID>.json` in the private folder. It holds the key log in `log` and the name in `displayName`. The tool also reads an older form with `keylog` and `label`. It writes the form of the app, and it keeps each field that it does not know.
- **A trust decision for a new contact is yours.** The tool never adds a person from a proof, a package or a release. For a person that you have, it takes a newer key log with no question: only the holder of the recovery key can continue a key log.
- **What the tests prove.** The tests sign with software stand-ins that make the same bytes as a hardware token, and with real key files through the real `ssh-keygen`, including a hybrid key of OpenSSH 10.6. No test touches a hardware token. `publish` is tested against a stand-in for the node that checks each request as the node does. `publish.real.test.ts` and `rotate.real.test.ts` run the whole way against the real node (`apps/node`, or the `app.ts` that `XPSCAPES_NODE_APP` names). The second one changes the keys of a person, and shows that the node then refuses a release of the removed key and takes a signed push of the new key.
- **A closure ID proves the meaning, not each byte.** Comments and the layout of an entry are not part of the ID. So a node can send a package with other comments, and the ID stays the same. The tool then writes those files. With `--trust` the owners approve the exact package, and this cannot happen.
- **A closure ID has two versions.** A `closure1` ID holds the name and the digest of each media file, but not its extension, and not the name of the selected entry. So under a `closure1` ID a node can send a media file under another extension, or the other entry of two entries that read each other. A `closure2` ID adds three things: the name of the selected entry (the root), the extension of each media file in lower case, and a domain tag (`xpscapes:closure2`) before the bytes that the hash covers. The tool reads both versions. It compares an ID only with the ID of the same version that it calculates on this computer, and it refuses a version that it does not know. It writes `closure1` IDs into new records until each reader takes `closure2`. A part with an entry that does not read has a `closure1` ID and no `closure2` ID: repair the entry first.
- **The tool never uses the files in the expression record of a node.** It reads seven small fields of the record and stops. It reads the package itself.
- **Limits.** A package holds at most 256 MiB. A node can take less: `publish` reads the limit of the node and refuses a larger package before it sends anything. The tool reads at most 1 MiB of one answer of a node. A node with the routes `/meta` and `/releases/<ID>` sends one release at a time, so `publish` has no limit on the number of releases of one repository. An older node sends the whole list of releases: with an older node, `publish` stops at about 1000 releases of one repository. The tool was run on macOS only.

## Larger ideas FUTURE_TASK

- A new policy version that the old owners approve, to change the owners of a project.
- Records and node listings with `closure2` IDs, after each reader takes them. See the fact about the two versions above.
- Screens (`public/screens/`) in a package that the tool writes.
- A lock that the tool and the companion app share for `inbox/state.json`.
- A command that moves an identity to another computer, and one that changes only the paths of the key files.
- A list of your own releases in the private folder, so that `rotate` keeps them with no folder names.
- Runs on Windows and Linux.
