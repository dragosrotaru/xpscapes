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

`xpscapes dev` serves the player on this computer only. The address that it prints and opens holds a key for this run, after `#k=`. A page that opens without the key cannot read or change the Scape. Do not share the address: a program with the key can change the files of the Scape. With `--lan`, the server has no key: each program on this computer and each device on the network can connect and change the files of the Scape. Use `--lan` on a network that you trust.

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

The ID is the SHA-256 of the meaning of the entry, of what it reads and of its context. The tool gets the package from the node and calculates the ID again on this computer. When the node sends another expression, the tool refuses it and writes nothing. So you need no trust in the node for the meaning. With `--trust <your trust file>` the tool also checks the release proof of the owners, and the reference is dynamic.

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
2. `verify` gives one of three answers: verified, invalid, cannot verify. Freshness is a separate answer. In the folder of a project that you own, the command uses `xpscapes.json`, your key log and the key logs of your contacts. In any other folder, give your own trust file with `--trust`.
3. `--accept` stores this release as the last one that you accepted. The next `sign` then makes the release after it. The stored release only moves forward: an older release, a second release with the same number and a release under other owners are refused.
4. `publish` checks the release again before it sends anything. Then it asks the node for its address, its protocol and its limits. The node must give the address that you gave with `--node`. Then the command sends your key log, the request for the repository, a signed push of the source, the package and the proof. When the node holds the release already, it sends nothing. The push goes to the Git branch that the node holds for the repository. At the end the command reads the release and the proof back from the node, checks the approvals of that proof, and stores the same checkpoint as `--accept`. `--dry-run` asks the node only for its address and its limits. It shows what the command would send, and sends nothing of yours.

For a project with two owners, the author gives `--owner <person>` before the first release and `--with <person>` on each release. The second owner runs `xpscapes sign --proof <file> --package <file>` in a copy of the project and adds an approval to the same bytes. Each owner must hold the key log of the other one in `contacts/` of the private folder. Each owner runs `xpscapes verify` with `--accept` on each complete release. An owner who skips one cannot approve the release after it.

Exit codes of each command: 0 for success, 1 for a refusal, 2 for a wrong command line, 3 when a check has no answer yet.

## Let an agent propose a draft

```sh
xpscapes delegate grant --agent agent.pub --count 5 --days 3
xpscapes delegate draft releases/<name>.scape --delegation delegation-<id>.json --key agent --number 1
xpscapes delegate check releases/<name>.draft-1.json --package releases/<name>.scape
```

You sign the grant with your hardware key. The agent signs each draft with its key file and needs no terminal. A draft names a package. It is never a release.

## Facts that the code does not show

- **The tool is not the security boundary.** A program on your computer can start `ssh-keygen` itself. The PIN and the touch of the hardware token are the boundary. The tool only refuses to weaken them: it starts `ssh-keygen` with no key agent and no askpass program, and it refuses a hardware key when no person is at a terminal.
- **Do not use `ssh-keygen -Y verify` to decide trust.** It accepts a signature that a hardware token made with no touch. The reader of this project checks the touch, the PIN and the application of the key.
- **A hybrid key file does not prove that a person signed.** Only the hardware key does. The hybrid key adds a post-quantum signature to the same bytes.
- **The two hybrid key types do not mix.** OpenSSH 10.5 writes `ssh-mldsa44-ed25519@openssh.com`. OpenSSH 10.6 writes `ssh-mldsa44-ed25519` and cannot read the older type. The tool takes the type from the `.pub` file. All owners of one policy need the same type.
- **A release names a commit, and the commit is only a pointer.** A reader trusts the manifest digest of the package. `sign` refuses packed files that differ from the commit, so that the pointer leads to the right source.
- **The policy ID is the hash of the owners and the threshold.** The hash also covers the version and the required suites when the policy has them. A node computes the ID with the same rule. A release names the ID inside its signed bytes. This version of the tool cannot change the owners of a project.
- **`verify` never stores a release unless you add `--accept`.** A file cannot prove that no newer release exists.
- **The accepted release is stored with its project, its branch and its policy.** The file is `releases/<project>/<branch>/checkpoint.json` in the private folder. The companion app reads and writes the same file. An ID with an upper-case letter or more than 100 characters gets a folder named by its SHA-256 digest, because some disks ignore the case of letters.
- **An act of the person alone needs the hardware key.** A grant to an agent and a request to a node are such acts. When your identity has a hardware key, the tool signs them only with that key, and each reader refuses such an act from a key file.
- **The dev server needs a key on this computer.** It checks the address and the origin of each request, and then the key. The key is new for each run and stays in memory. The tool prints it one time, in the address after `#`, so the browser never sends it in a request line. The page sends it in the `X-Scape-Key` header. The event stream and the media files cannot send a header. Their address holds a read token, a hash of the key, that opens only these reads. A browser page of another site cannot write through the server, and a program on this computer cannot write without the key. With `--lan` there is no key, and a program on this computer can write.
- **The key has limits.** The tool starts the browser with the address as an argument. For that moment another account on this computer can see the address in the list of running programs. With `--no-open` the address is only printed: put it into the browser by hand. A program that runs as you can read the files of the Scape directly, with or without the key. After a new start of `dev`, the old page has an old key: open the new address.
- **The push of `publish` is strict.** Git follows no redirect, stops when the node sends no data for 60 seconds, and never asks for a user name or a password.
- **A signed push must be quick.** The server gives a push 30 seconds between its two steps. Touch the token at once when it blinks.
- **A standalone Scape uses the stock operations.** A package cannot hold `plugins/`. A Scape with its own operations plays only in a checkout of this repository.
- **A request for a repository is good on one node for a short time.** The signed record names the address of the node and the time of the request. The node refuses a request from more than 15 minutes ago or for another node. Set the clock of your computer correctly.
- **A new repository needs the key log of each owner.** `publish` sends the logs of the other owners from your contacts. The node refuses a new repository when an owner has no key log on the node.
- **What the tests prove.** The tests sign with software stand-ins that make the same bytes as a hardware token, and with real key files through the real `ssh-keygen`, including a hybrid key of OpenSSH 10.6. No test touches a hardware token. `publish` is tested against a stand-in for the node that checks each request as the node does. `publish.real.test.ts` runs the whole way against the real node when `XPSCAPES_NODE_APP` gives the path of its `app.ts`.
- **Limits.** A package holds at most 256 MiB. A node can take less: `publish` reads the limit of the node and refuses a larger package before it sends anything. The tool reads at most 1 MiB of one answer of a node, which is about 1000 releases of one repository. The tool was run on macOS only.

## Larger ideas FUTURE_TASK

- A command that changes the key log with the recovery key: remove a lost device, add a new one.
- A new policy version that the old owners approve, to change the owners of a project.
- A closure ID that also covers the extension of each media file. A node can send a package with another extension of a media file under the same ID.
- Screens (`public/screens/`) in a package that the tool writes.
- A lock that the tool and the companion app share for `inbox/state.json`.
- The newer key log of a co-owner sent to a node for a repository that exists already.
- Runs on Windows and Linux.
