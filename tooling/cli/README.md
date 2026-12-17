# xpscapes

`xpscapes` is the command-line tool for a person who makes an XP Scape. It starts a Scape folder, plays it while
you edit it, and packs, signs, verifies and publishes a release.

## What it needs

- Node 24.7 or later. It checks post-quantum signatures.
- Git 2.56.1 or later, to publish.
- OpenSSH 10.5 or later, to sign. A hardware key also needs an OpenSSH with a FIDO2 library (`libfido2`).

## Install

```sh
npm install -g ./xpscapes-cli-<version>.tgz
xpscapes --version
```

The download holds one program and the built pages of the player. It has no dependencies and no install
scripts.

## First commands

```sh
xpscapes doctor          # Check this computer, your identity and the Scape in this folder.
xpscapes init --help     # Read how to make your identity from your keys.
xpscapes new my-scape    # Make a new Scape folder.
xpscapes dev             # Play the Scape in this folder while you edit it.
xpscapes sign --help     # Read how to approve a release with your keys.
```

Run `xpscapes` with no command to see all the commands. Run `xpscapes <command> --help` for the options of a
command. Add `--json` to get a result for a program.

## Your private folder

The tool keeps your identity in `$XPSCAPES_HOME`, or in `~/.xpscapes` when that variable is not set. The
folder holds public records and the paths of your key files. It holds no key and no PIN: `ssh-keygen` signs,
and your key asks you for the PIN.

## Remove the tool

```sh
npm uninstall -g xpscapes-cli
```

This does not remove your private folder. Remove it yourself if you do not need your identity on this
computer.
