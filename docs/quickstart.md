# Quickstart

Go from a fresh clone to live music, WebGPU/WebGL 2 visuals, multi-branch playback, AI editing, and a signed `.scape` package in five minutes.

## Prerequisites

Install these tools before you start:

- **Node.js 24+** (`24.7` or later for standalone CLI tarballs and native ML-DSA-44 WebCrypto verification)
- **pnpm 10** (`pnpm@10.29.3` is declared in [`package.json`](../package.json))
- **Any modern browser** with WebGPU or WebGL 2 and Web Audio (Chrome, Safari, Firefox, or Edge; the player uses WebGPU first and falls back to WebGL 2 automatically)
- **Git 2.56.1+** (checked by `xpscapes doctor`, `xpscapes sign`, and `xpscapes verify --source`)
- **Optional for release signing:** OpenSSH `10.6+` (for FIDO2 hardware keys and standardized `ssh-mldsa44-ed25519` hybrid post-quantum keys) and a FIDO2 security key such as a **YubiKey 5C NFC**

## 1. Boot the starter Scape in 60 seconds

Clone the repository, install workspace dependencies, and start the live player:

```sh
git clone https://github.com/dragosrotaru/xpscapes.git
cd xpscapes
pnpm install
pnpm player
```

1. Open `http://localhost:5181` in your browser.
2. Press **Space** to start playback. Press **F** or double-click the canvas for full screen.

You are now playing **First Light** from [`examples/first-light/`](../examples/first-light/). Its single shared word `words/swell` drives `control/glow`, which moves the upper oscillator of `synth/dawn`, the `(rings ...)` glow, and the `(mist ...)` layer together.

## 2. Try published Scape branches with worktrees

Each published Scape lives on its own Git branch (`origin/scape/<name>`) with its own `scape.pal` and `content/` at the branch root. Use worktrees so `main` and every Scape stay isolated on separate folders and ports:

```sh
git fetch origin
pnpm work:scape inhale
pnpm work:scape nye-live-rave
pnpm work:open inhale
```

- `pnpm work:open <name>` launches the player on that worktree's assigned port and sets `XPSCAPES_SCAPE=.` automatically for root-layout branches.
- Run `pnpm work:open nye-live-rave` to switch to the second worktree, or keep both open side by side.
- Run `pnpm work:list` to see every local worktree path and port.
- Run `pnpm work:new my-remix --from scape/inhale` to start a personal branch from any published Scape.

See [Workspaces](workspaces.md) for the full worktree, check, and handoff workflow.

## 3. Three ways to edit live

While the player runs, all edits apply without restarting the server or stopping the clock.

### Way 1: Edit `.pal` files directly

Open any file in [`examples/first-light/content/`](../examples/first-light/content/) in your editor and save:

- `content/tempo.pal` — change `96` to `124` to speed up the beat.
- `content/words/swell.pal` — change `:length (bars 4)` to `:length (bars 2)` to double the modulation rate.
- `content/picture.pal` — change `(oculus :panels 18 ...)` to `(mosaic :tiles 28)` or add `(text "FIRST LIGHT" :size 0.16 :box 0.6)`.
- `content/band/keys.pal` — edit the 16-step `:notes` pattern or swap `synth/dawn` for a built-in voice such as `rhodes` or `pluck`.

The live server watches `content/`, pushes changes to the Studio, TV output (`output.html`), and phone remote (`remote.html`) over Server-Sent Events (`/live/events`), and logs every edit in `.scape-live/history.ndjson`.

You can also push a single entry over the local HTTP live API from any terminal script:

```sh
curl -X PUT --data '118' http://localhost:5181/live/entry/tempo
```

### Way 2: Use generated Studio sliders and transport controls

The Studio parses every `.pal` entry and generates live controls directly from your Lisp expressions:

- Drag sliders for `tempo`, `words/swell` defaults (`:length`, `:depth`), `synth/dawn` oscillator and envelope parameters, `band/keys` level/reverb/gate, and `picture` layer options.
- Scrub the **transport bar** to jump across bars and beats, pause, or test section transitions.
- Every slider move writes clean Pal Lisp numbers back to `content/*.pal` (debounced on disk so drags stay smooth) while keeping your comments and structure intact.

### Way 3: Connect an AI agent over MCP

Use `xpscapes mcp` to expose any Scape folder as a local Model Context Protocol (MCP) stdio server (JSON-RPC over stdin/stdout). It shares `.scape-live/` with `pnpm player` and `xpscapes dev`, so agent edits show up live in the browser and can be undone one record at a time.

Add this block to your MCP client configuration (replace the absolute path with your Scape folder):

```json
{
  "mcpServers": {
    "xpscapes": {
      "command": "pnpm",
      "args": ["--dir", "/absolute/path/to/xpscapes", "xpscapes", "mcp", "/absolute/path/to/my-scape", "--label", "claude"]
    }
  }
}
```

If you installed the standalone `xpscapes` binary globally, set `"command": "xpscapes"` and `"args": ["mcp", "/absolute/path/to/my-scape", "--label", "claude"]`.

The MCP server exposes nine scoped tools (`scape_read`, `scape_entry_read`, `scape_entry_write`, `scape_entry_edit`, `scape_entry_delete`, `scape_session_set`, `scape_history`, `scape_history_text`, `scape_undo`) and cannot sign or approve releases. For programmatic HTTP access against a running player dev server, scripts on localhost can also call `/live/all`, `/live/entry/<name>`, `/live/session/<name>`, `/live/history`, and `/live/undo/<n>`.

## 4. Create, pack, sign, and verify a standalone `.scape`

Publishable Scapes live in their own Git repository with `scape.pal` and `content/` at the top folder. Build and install the standalone `xpscapes` binary (`node tooling/cli/build.ts --out ../downloads`) or run the source CLI directly from any Scape folder via `node /path/to/xpscapes/tooling/cli/src/bin.ts <command>` (note: `pnpm --dir /path/to/xpscapes xpscapes ...` changes the working directory to the monorepo root, so use the installed `xpscapes` binary or `node .../bin.ts` once you `cd ../my-scape`).

### Create a new Scape and make the first commit

```sh
pnpm xpscapes new ../my-scape
cd ../my-scape
git add -A
git commit -m "First release"
```

`xpscapes new` creates `scape.pal`, `content/`, `xpscapes.json`, and `.gitignore`, and runs `git init -b main` without making an initial commit.

### Initialize your signing identity once and run `doctor`

Create a FIDO2 hardware device key (with PIN and touch required) and an offline recovery key, plus an optional hybrid post-quantum key:

```sh
ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f ~/.ssh/xpscapes_sk
ssh-keygen -t mldsa44-ed25519 -f ~/.ssh/xpscapes_pq
ssh-keygen -t ed25519 -f /offline-storage/xpscapes_recovery
```

Register your identity locally (give only the `.pub` file of the recovery key) and run `xpscapes doctor`:

```sh
xpscapes init --key ~/.ssh/xpscapes_sk --pq ~/.ssh/xpscapes_pq --recovery /offline-storage/xpscapes_recovery.pub
xpscapes init --show
xpscapes doctor
```

> If you do not have a hardware token yet, you can test locally with a software Ed25519 key by passing `--software` to `xpscapes init`. Production nodes enforce FIDO2 hardware keys (`sk-*`) by default. `xpscapes doctor` checks Node, Git 2.56.1+, OpenSSH 10.6+ FIDO2/PQ support, your identity, and the committed Scape in the current folder.

### Pack, sign, and verify

Pack a portable single-file `.scape` archive at any time:

```sh
xpscapes pack
```

To create a cryptographically signed release bound to `HEAD` and its `tree1:` source digest, run `sign` and `verify --source` (replace `<digest>` with the 12-hex-digit digest suffix that `sign` prints):

```sh
xpscapes sign
xpscapes verify releases/my-scape-<digest>.scape --proof releases/my-scape-r0-<digest>.proof.json --source . --accept
```

- `xpscapes sign` packs `scape.pal`, `content/`, and `statements/`, computes the deterministic `tree1:` digest directly from the Git objects of `HEAD`, asks your key(s) to sign the canonical `csexp1` release record, and writes `releases/<name>-<digest>.scape` and `releases/<name>-r<seq>-<digest>.proof.json` (for example `r0` for the first release). On the first release it also writes the ownership policy to `xpscapes.json` — commit `xpscapes.json` before your next release.
- `xpscapes verify --source .` verifies every signature over raw bytes before parsing, checks ownership policy and freshness, confirms the `.scape` manifest digest matches the signed release, and proves the Git source tree equals `sourceTree`. Passing `--accept` stores the release as your local checkpoint.

### Share your Scape

You have two ways to distribute a verified release:

- **Direct file sharing in Explorer or Vault:** send the `.scape` file (plus `.proof.json` and your trust file) to anyone. They can open and verify it offline at [xpscapes.com/explore](https://xpscapes.com/explore) or inside the isolated **Play** tab of the local Vault companion app.
- **Self-hosted Node:** publish directly to your own or a friend's XP Scapes Node (`pnpm node` starts a local node at `http://127.0.0.1:4180`):

```sh
xpscapes publish releases/my-scape-<digest>.scape --proof releases/my-scape-r0-<digest>.proof.json --node https://node.example.org
```

## Where to go next

- [Player manual](apps/player/player.md) — entries, layers, sound controls, and the live folder
- [Standard Library v1](packages/scape-core/stdlib.md) — waves, curves, 2D SDFs, `(text ...)`, and built-in voices
- [The `xpscapes` CLI](tooling/cli.md) — key rotation, multi-owner projects, borrowing expressions, and agent delegation
- [Pal Lisp v2 Formal EBNF Specification](specs/pal-ebnf.md) — exact syntax, sub-grammars, `.scape` container, and `csexp1` wire encoding
- [Implementing a Node and Harness](specs/implementing-a-node-and-harness.md) — clean-room polyglot specification for nodes, players, and verifiers
