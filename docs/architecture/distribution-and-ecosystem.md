# XP Scapes — Distribution Matrix, Dual TS/Rust Packages, Ecosystem Libraries & Prompts

This document defines the product, packaging, and ecosystem architecture of XP Scapes above the [5-Layer OS Boundary](os-layers.md). It replaces the current mix of separate apps (`apps/vault`, `apps/player`, standalone `viewer.html`, `verify.html`, and `tooling/cli`) with:

1. One **Distribution × Functionality Matrix** built on clean, reusable packages in **both TypeScript and Rust**.
2. Four clear UX surfaces: **Website** (`xpscapes.com`), **XP Scapes App** (TypeScript version and Rust version), **Node** (embedded or standalone), and **CLI & Code Packages** for developers.
3. One standard **Package Manifest (`xpscapes-pkg@1`)**, **Official + Third-Party Registry**, **Skills**, and **Shareable Prompts**.
4. Concrete migration plans for the **18 legacy GitHub Scapes** and the **first live Curated Venue**.

---

## 1. The Distribution × Functionality Matrix

Every XP Scapes product is assembled from **five independent functional pillars** delivered across **four distribution channels**. Nothing is trapped inside a single web app or desktop shell.

### The Five Functional Pillars (Dual TypeScript + Rust Packages)

Both implementations share the same protocol wire formats (`csexp1`, `tree1:`, `keylog1:`, `xpscapes-node@1`), Pal Lisp v2 grammar, `xpscapes-capability@1` contracts, and conformance vectors.

| Pillar | What It Does | TypeScript Package (npm) | Rust Package (Cargo) |
|---|---|---|---|
| **1. Verification** | Offline & live verification of `.scape` archives, signatures (`SSHSIG`, `ML-DSA`, `SLH-DSA`), `KeyLog v2`, `tree1:` digests, scopes, guardians, and FIDO2 attestation. Zero UI, zero network required for offline checks. | `@xpscapes/protocol` | `xpscapes-protocol` |
| **2. Viewing** | Pure, read-only `.scape` playback and rendering (`WebGPU` / `WebGL2` + `WebAudio` in TS; `wgpu` + `cpal` in Rust). Zero editor chrome. Embeddable in any website or app. | `@xpscapes/viewer` | `xpscapes-viewer` |
| **3. Studio (Player / Creation / Editing)** | Pal Lisp v2 compiler, stateful CHOP Signal Bus, Standard Library (`sig/*`, `fx/*`, `layer/*`, `voice/*`), `rig.pal` Patchbay, generic Display Output Manager, live audio/MIDI/DMX I/O, and AI-assisted creation/editing. | `@xpscapes/scape-core`<br>`@xpscapes/plugins`<br>`@xpscapes/studio` | `xpscapes-core`<br>`xpscapes-plugins`<br>`xpscapes-studio` |
| **4. Vault** | Local-first identity, passkeys & hardware keys, social graph, inbox, Curated Venues, prompt feed, and hybrid post-quantum (`ML-KEM-1024 + X25519`) private encrypted sync. | `@xpscapes/vault` | `xpscapes-vault` |
| **5. Node** | Self-hostable multi-user accountless Git host, static mirror, `.scape` release server, package/skill/expression registry store, ciphertext-only vault store, and Curated Venue host (`xpscapes-node@1`). Runs headless on a server or embedded on a laptop. | `@xpscapes/node` | `xpscapes-node` |

### Why Both TypeScript and Rust?

- **TypeScript (`@xpscapes/*`)** powers the zero-download browser experience, runs natively in Node/Bun/edge runtimes, and connects directly to the massive JavaScript/TypeScript plugin and web ecosystem.
- **Rust (`xpscapes-*`)** powers ultra-low-latency native hardware I/O (CoreAudio, ASIO, ALSA, CoreMIDI, Art-Net/DMX), native GPU/DSP performance (`wgpu` + native audio threads), independent cryptographic verification, and a second high-performance plugin ecosystem (native & WASM).
- Shipping the **XP Scapes App in both TypeScript and Rust versions** lets us benchmark frame latency, audio jitter, and memory directly against each other while supporting both plugin worlds.

### The Distribution × Functionality Matrix

| Distribution Channel | Verification | Viewing | Studio (Create / Edit / Rig) | Vault (Identity / Social / Sync) | Node (Host / Mirror / Registry) |
|---|---|---|---|---|---|
| **Website (`xpscapes.com` — TypeScript)** | Built-in in-browser verifier (zero install) | Instant verified playback on `xpscapes.com` | Browser Studio + Prompt-to-Scape creation | Web account (passkey + encrypted sync) | Connects to Official Nodes (`ulysses`, `odysseus`) or any custom node URL |
| **XP Scapes App (TypeScript version & Rust version)** | Built-in local verifier | Full-screen & multi-display native playback (4K+) | Full Studio, Rig Patchbay, native multi-channel audio/MIDI/DMX | Full local-first Vault + hardware keys + private sync | **Embedded Node** on your machine (one toggle) — or connect to official, friend, or standalone nodes |
| **CLI (`xpscapes` / `xpscapes-rs`)** | `xpscapes verify` (CI, scripts, air-gapped checks) | `xpscapes play` / headless frame & audio render | `xpscapes new`, `dev`, `pack`, `borrow`, `doctor` | `xpscapes init`, `sign`, `rotate`, `publish`, `scope` | Run a standalone Node (`xpscapes node start / mirror / venue`) |
| **Code Packages (`@xpscapes/*` + `xpscapes-*`)** | Verify `.scape` & identities in any app | Embed `<xpscapes-viewer>` or Rust widget in any site/app | Author TS or Rust plugins, custom studios, or DAW/VJ hosts | Build custom social clients, wallets, or identity integrations | Embed or deploy custom nodes, mirrors, and registries |

### Mapping Today's Repo to the Clean Matrix

| Current Location | Problem Today | Target Home in the Matrix |
|---|---|---|
| `packages/protocol` + `conformance/rust` | TS package is clean; Rust is test-only conformance | `@xpscapes/protocol` (npm) + `xpscapes-protocol` (full Rust crate) |
| `packages/scape-core` + `packages/plugins` | Coupled to `apps/player` for runtime & viewer builds | `@xpscapes/scape-core`, `@xpscapes/plugins` + `xpscapes-core`, `xpscapes-plugins` |
| `apps/player` (`index.html`, `viewer.html`, `output.html`, `remote.html`) | Mixes standalone viewer, full studio, and output engine in one app | Split into reusable `@xpscapes/viewer` (pure read-only embed) + `@xpscapes/studio` (authoring/rig UI), assembled inside the XP Scapes App and `xpscapes.com` |
| `apps/vault` (`src/server.ts` + Tauri shell) | Separate standalone app (`localhost:4191`) disconnected from the Studio | Extract logic into `@xpscapes/vault` / `xpscapes-vault`; merge UI into the **XP Scapes App** |
| `apps/node` | Standalone server only | Extract core into `@xpscapes/node` / `xpscapes-node`; run both embedded inside the XP Scapes App and independently on servers/homelab/cloud |
| `apps/site` (`xpscapes.com`) | Duplicates viewer/verify pages and mixes developer & consumer terminology | Pure Website distribution consuming `@xpscapes/protocol`, `@xpscapes/viewer`, `@xpscapes/studio`, and `@xpscapes/vault` |
| `tooling/cli` | Monolithic CLI | Thin CLI shell calling `@xpscapes/*` packages (with Rust CLI parity calling `xpscapes-*`) |

---

## 2. Four Clear UX Surfaces

Instead of asking people to figure out how separate tools fit together, XP Scapes presents **four clear UX surfaces**:

1. **Website (`xpscapes.com` — TypeScript)**
   - Zero-download web experience for anyone: discover Scapes through Curated Venues, play verified Scapes in the browser, verify identities, and sketch live ideas in the browser Sandbox.
   - Connects automatically to official nodes (`ulysses.xpscapes.net`, `odysseus.xpscapes.org`).
2. **XP Scapes App (TypeScript version and Rust version)**
   - One desktop download available in both the **TypeScript version** and the **Rust version**.
   - Combines **your Vault** (identity, keys, human-centered sharing with people you know, inbox, encrypted backup), **your Viewer & Studio** (4K multi-display playback, Rig Patchbay, native audio/MIDI/DMX hardware), and an optional **embedded Node** right on your machine.
3. **Node (Embedded inside the XP Scapes App, or run independently)**
   - Accountless Git host, static mirror, signed `.scape` release server, Curated Venue host, and ciphertext-only vault store (`xpscapes-node@1`).
   - Toggle it on right inside the XP Scapes App, or run it independently (`xpscapes node start` / `xpscapes-rs node start`) on a server, homelab, or cloud VM.
4. **CLI & Code Packages (`xpscapes` / `xpscapes-rs`, `@xpscapes/*`, `xpscapes-*`) — for developers**
   - Install `xpscapes` (TypeScript) or `xpscapes-rs` (Rust) for terminal workflows, signing ceremonies, offline checks, and standalone nodes.
   - Install `@xpscapes/*` (npm) or `xpscapes-*` (Cargo) to embed verified Scapes into your own website, build custom desktop/mobile apps on the protocol, or publish TypeScript and Rust plugins.

---

## 3. Ecosystem: Packages, Libraries, Registry, Skills & Prompts

We intentionally hold off on building out the standalone Gear Library (`TASK-1145`) until one shared packaging and registry format covers **all** reusable ecosystem artifacts: plugins, Pal expressions, open content, hardware setup guides, artist skills, and prompts.

### One Standard Manifest (`xpscapes-pkg@1` / `xpscapes.pkg.json`)

Just as npm has `package.json`, every shareable ecosystem unit in XP Scapes uses one signed manifest format:

```json
{
  "format": "xpscapes-pkg@1",
  "id": "@xpscapes/skill-tx6-rig",
  "kind": "skill",
  "version": "1.0.0",
  "title": "Teenage Engineering TX-6 Rig Setup",
  "description": "12-channel USB audio routing, clock sync, and rig.pal presets for the TX-6.",
  "runtime": "markdown",
  "license": "CC-BY-4.0",
  "attribution": {
    "author": "XP Scapes Official",
    "sources": [
      {
        "label": "Teenage Engineering TX-6 Official User Guide (PDF)",
        "url": "https://teenage.engineering/guides/tx-6",
        "owner": "Teenage Engineering AB",
        "license": "manufacturer-external-reference"
      }
    ]
  },
  "capabilities": [],
  "entrypoints": {
    "skill": "SKILL.md",
    "rigTemplate": "templates/tx6-12ch.rig.pal"
  },
  "requires": {
    "scapeCore": ">=0.3.0"
  }
}
```

Supported `kind` values under `xpscapes-pkg@1`:

| `kind` | What It Packages |
|---|---|
| `plugin` | Visual layers (`layer/*`, `fx/*`), stateful signals (`sig/*`), audio synths (`voice/*`), or I/O bridges — in TypeScript, Rust, or WASM, declaring `xpscapes-capability@1` contracts. |
| `expression` | Reusable Pal Lisp v2 words, macros, palettes, and `borrow()` closures (`closure2:`). |
| `content` | Open-source and public-domain audio samples, wavetables, shaders, 3D meshes, fonts, and textures — with mandatory `license` (SPDX) and `attribution` metadata so original creators are always credited accurately. |
| `skill` | Agent and human instruction files (`SKILL.md` + optional templates/snippets): **artist aesthetic skills** (how to create in a signature visual/sonic style) and **hardware setup skills** (how to wire and configure a specific instrument or interface with XP Scapes, linking out to the manufacturer's official PDF manual rather than mirroring copyrighted files). |
| `prompt` | Standalone or bundled prompt recipes with optional referenced skills and parameter hints. |

### Official Curated Registry + Permissionless Third-Party Publishing

- **Official Registry (Curated by XP Scapes):** Published under signed official scopes on `ulysses.xpscapes.net` and `odysseus.xpscapes.org`. Holds the vetted Standard Library, official hardware setup skills, and a bootstrapped library of open-source / public-domain content (CC0, CC-BY, MIT, Apache-2.0) ingested with strict license verification and creator attribution.
- **Third-Party Publishing (Open Network):** Any artist, plugin developer, or hardware company can publish their own `xpscapes-pkg@1` packages to their own node or any community node. Verification uses the exact same protocol (`keylog1:` identity + `tree1:` source digest + release proof) — no gatekeeper required.
  - An artist can publish a **style skill** so anyone can craft Scapes in their aesthetic.
  - A hardware company can publish an **official signed skill** for a new synth, mixer, or lighting rig the day it ships.

### Shareable Prompts (Social Feed + "Try" Flow)

Prompts become a first-class social artifact alongside notes in the Vault and on `xpscapes.com`:

- **Private or Public:** Keep prompts private in your encrypted Vault notebook, or publish them to your public feed (like a short-form post) or to a Curated Venue.
- **Attach Proof, Not Just Text:** Optionally attach the Scape you generated with that prompt (and any skills/packages it used) so people can preview what the prompt produced.
- **"Try" From Scratch (Not Remix):** Every shared prompt has a **"Try"** action. Instead of forking or remixing the author's finished `.pal` code, **"Try"** opens a fresh generation using that prompt (and its referenced skills) so anyone can grow their own original Scape from the same seed idea.

---

## 4. Scape Migration & Normalization (`TASK-1159`)

Before `ulysses.xpscapes.net` and `odysseus.xpscapes.org` went live, 18 example Scapes were built on GitHub as `origin/scape/*` branches:

`aurora`, `ebb`, `fools-court`, `horse-dream`, `inhale`, `inner-sea`, `last-broadcast`, `last-king`, `nye-live-rave`, `prove-you-exist`, `prove-you-exist-crescendo`, `prove-you-exist-pre-dream`, `prove-you-exist-tuesday`, `raveinspace2045`, `signal-ark`, `teutoburg`, `thermae`, `western`.

### Migration & Normalization Rule

1. **Retire GitHub as the Scape host:** Each Scape moves into its own clean repository hosted and mirrored on `ulysses.xpscapes.net` and `odysseus.xpscapes.org` (`xpscapes publish` with signed Git push + `.scape` release proof).
2. **Normalize to the 5-Layer Architecture:**
   - Remove branch-local player/TypeScript forks; keep only Layer 5 content (`scape.pal`, `xpscapes.json`, `content/*.pal`, `content/rig.pal`, and verified free-to-use media).
   - Upgrade shaders, audio, and signal routes to Pal Lisp v2 and Standard Library v2 (`sig/*`, `fx/*`, generic outputs).
   - Verify every migrated Scape runs cleanly on `main`'s Player Studio, Web Viewer, and offline verifier (`xpscapes verify`).
3. **Preserve history safely:** Archive or freeze legacy GitHub branches only after each migrated Scape is live and verified on both seed nodes.

---

## 5. First Live Curated Venue (`TASK-1162`)

To validate the entire Curated Venues protocol end-to-end on real infrastructure:

1. Publish our first official **Curated Venue** on `ulysses.xpscapes.net` and mirror it to `odysseus.xpscapes.org`, populated with the first batch of normalized Scapes (starting with **First Light** plus migrated flagship Scapes).
2. Verify the complete loop across all surfaces:
   - Signed venue feed served by both nodes and verified against the root/venue identity.
   - Discovered automatically in the **Vault** (Inbox / Venues) and on **`xpscapes.com/explore`**.
   - Playable in one click in both the browser viewer and the local Studio.

---

## 6. Execution Roadmap & Tracking Tickets

| Ticket | Scope | Status |
|---|---|---|
| `TASK-1159` | **Scape Migration & Normalization** — migrate the approved legacy GitHub `origin/scape/*` branches onto Ulysses & Odysseus and normalize them to the 5-layer Pal v2 + Stdlib v2 architecture. | Done |
| `TASK-1160` | **Distribution × Functionality Matrix & Dual TS/Rust Packages** — decompose into clean `@xpscapes/*` (npm) and `xpscapes-*` (Cargo) pillars, combine Vault + Studio + embedded Node into the **XP Scapes App** (TypeScript and Rust versions), and align `xpscapes.com` + CLI. | Done |
| `TASK-1161` | **Ecosystem Libraries, `xpscapes-pkg@1` Manifest, `xpscapes-lock@1`, Multi-Artifact Venues, Skills & Shareable Prompts ("Try")** — TS & Rust specs, Node `/api/v1/packages` + `/api/v1/prompts`, CLI `pkg`/`prompt` workflow, and matching Library & Prompts UI across `xpscapes.com` and **XP Scapes App**. | Done |
| `TASK-1168` | **Bootstrap Official XP Scapes Venue** — compliant SPDX open-content attribution pipeline and vetted starter packs (`content`, `expression`, `plugin`, `skill`, `prompt`) published across Ulysses & Odysseus. | Planned |
| `TASK-1162` | **First Live Curated Venue** — stand up and verify a live Curated Venue end-to-end on Ulysses, Odysseus, Vault, and `xpscapes.com`. | Done |
| `TASK-1145` | **Gear Library** — hardware setup `skill` packages under `xpscapes-pkg@1` with generalized `references[]` (now unblocked by `TASK-1161`). | Ready |
| `TASK-1148` | **Native Desktop Hardware Host (Rust CoreAudio/CoreMIDI/wgpu)** — feeds directly into the Rust version of the XP Scapes App (`TASK-1160`). | Planned |
| `TASK-1149` | **Migrate `odysseus` to independent GCP VM** — geographic/infrastructure diversity for the two official seed nodes. | Planned |
