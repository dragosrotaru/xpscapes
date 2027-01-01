If you are reading this, read [AGENTS.md](AGENTS.md) first.

## `apps/`

User-facing apps and deployable services.

- [apps/site](apps/site/README.md) — public website on Vercel (`xpscapes.com`): manifesto, playable demo Scape, embedded viewer, CLI downloads, node explorer
- [apps/player](apps/player/README.md) — live music and visuals studio, TV output, phone remote, and standalone single-file `.scape` viewer
- [apps/vault](apps/vault/README.md) — local-first identity, social discovery, inbox, and hybrid post-quantum vault daemon (`127.0.0.1:4191`) with Web UI and Tauri desktop shell
- [apps/desktop](apps/desktop/README.md) (`@xpscapes/desktop`) — **XP Scapes App** (native Tauri v2 shell + loopback daemon `127.0.0.1:4195`) with Explore (Curated Venues & verified playback), embedded Studio, full Vault, built-in Docs & Manifesto, and 1-click Local Node (TypeScript and Rust versions)
- [apps/node](apps/node/README.md) — self-hostable multi-user accountless Git host, dumb-HTTP static mirror, `.scape` publisher, shared-expression store, and ciphertext-only vault store (`xpscapes-node@1`)
  - [Adversarial network simulations](apps/node/tools/simulations/) — deterministic Node ESM stress tests (`discovery-sybil.mjs`, `network-resilience.mjs`, `upgrade-rollout.mjs`) and `node --test` regression suite (`simulations.test.mjs`)
  - [Weird machines & differential fuzzing suite](apps/node/tools/fuzz/) — deterministic zero-dependency fuzzing harnesses (`csexp`, `sshsig`, `scape-container`, `pal-differential`, `action-monitor`, `media-codecs`), CLI runner (`run-fuzz.mjs`), and `node --test` suite (`fuzz.test.mjs`) ([guide](docs/weird-machines-fuzzing.md))

## `packages/`

Shared pnpm workspace packages. Each package organizes code into `src/modules/<feature>/` with `_domain/`, `_schemas/`, `_services/`, `_repo/`, `_actions/`, `_components/`, and `_constants/` buckets plus `src/lib/`.

- [packages/protocol](packages/protocol/package.json) (`@xpscapes/protocol`) — pure zero-dependency protocol core: `csexp1` canonical encoding, SSHSIG hardware-key verification, key logs, release proofs, checkpoints, people/discovery records, and hybrid ML-KEM-1024 + X25519 vault envelopes
  - [Offline compatibility tests in Rust](packages/protocol/conformance/rust/README.md) independently check the public examples. Rust is optional.
  - [Lean 4 formal verification suite](packages/protocol/formal/XpScapes.lean) — zero-dependency Lean 4 (`v4.23.0`) mechanized safety proofs for checkpoints, key logs, policy handovers, and scoped delegation ([guide](docs/formal-verification.md))
- [packages/scape-core](packages/scape-core/package.json) (`@xpscapes/scape-core`) — Pal Lisp parser/evaluator/runtime, Scape header/content/inventory model, `.scape` archive packaging, `borrow()` shared-expression reuse, grammar, conformance suites, and environment `doctor`
- [packages/plugins](packages/plugins/README.md) (`@xpscapes/plugins`) — built-in WGSL visual layers (`rings`, `visuals`) and audio synthesis voices (`synthesis`)
- [packages/viewer](packages/viewer/README.md) (`@xpscapes/viewer`) — embeddable verified `.scape` playback SDK (`<xpscapes-viewer>` Web Component, `mountScapeViewer`, `loadVerifiedScape`) for any website or app

## `crates/`

Zero-dependency pure-Rust Cargo workspace mirroring all five functional pillars plus the `xpscapes-rs` CLI:

- [crates/xpscapes-protocol](crates/xpscapes-protocol/README.md) — pure-Rust `csexp1`, SSHSIG/ML-DSA/SLH-DSA/FIDO2 attestation, KeyLog, release policy, `tree1:`, Curated Venues (`xpscapes-venue@1`), and PQ vault envelope headers
- [crates/xpscapes-core](crates/xpscapes-core/README.md) — Pal Lisp v2 parser/evaluator, Scape header inspector, and bit-exact `XPSCAPE1` `.scape` archive codec
- [crates/xpscapes-viewer](crates/xpscapes-viewer/README.md) — read-only Scape playback runtime (`RenderBackend`/`AudioBackend` traits + deterministic headless renderer & benchmark telemetry)
- [crates/xpscapes-vault](crates/xpscapes-vault/README.md) — local-first identity keylog verifier, contacts, venue subscriptions, and private/shared `.scape` index
- [crates/xpscapes-node](crates/xpscapes-node/README.md) — standalone or embeddable pure-Rust `xpscapes-node@1` HTTP/1.1 server (identities, Curated Venues, authenticated ciphertext CAS)
- [crates/xpscapes-cli](crates/xpscapes-cli/README.md) (`xpscapes-rs`) — Rust CLI for `verify`, `inspect`, `pack`, `bench`, `vault status`, and `node start`

## `tooling/`

Creator and repository CLIs.

- [tooling/cli](tooling/cli/README.md) (`xpscapes`) — standalone creator CLI (`init`, `new`, `dev`, `borrow`, `pack`, `sign`, `verify`, `publish`, `doctor`) and deterministic release tarball builder
- [tooling/workspace](tooling/workspace/package.json) — local worktree manager (`pnpm work:*`), local team board & Docker review sandbox (`pnpm xp` / `git xp`), and `AGENTS.md` symlink hook

## Starter Scape (on `main`)

- [examples/first-light/README.md](examples/first-light/README.md) — local starter guide and standalone-repository rule for `xpscapes`
- [examples/first-light/scape.pal](examples/first-light/scape.pal) — header for the starter Scape (**First Light**)
- [examples/first-light/content/](examples/first-light/content/) — editable `.pal` entries and media for the starter Scape

## Docs, Brand & Archive

- [docs/welcome.md](docs/welcome.md) — first-visit introduction to XP Scapes
- [docs/quickstart.md](docs/quickstart.md) — 5-minute technical creative quickstart: boot, worktrees, live editing, MCP, and signing a `.scape`
- [docs/manifesto.md](docs/manifesto.md) — single-source public manifesto rendered at `xpscapes.com/manifesto`
- [docs/guide/](docs/guide/01-overview.md) — single-source 16-chapter user guide (`01-overview.md`–`16-reference.md`) rendered at `xpscapes.com/docs`
- [docs/concept.md](docs/concept.md) — terms, layers, and mental model
- [docs/architecture.md](docs/architecture.md) — system architecture diagrams, trust boundaries, protocol flows, and deployment topology
- [docs/architecture/os-layers.md](docs/architecture/os-layers.md) — strict 5-layer XP Scapes OS boundary map (Protocol / Language & Core / Standard Library & Gear Library / Rig OS & Studio / Scape Content), hardcoded-glue audit hit list, and `apps/site` compatibility contract
- [docs/architecture/distribution-and-ecosystem.md](docs/architecture/distribution-and-ecosystem.md) — Distribution × Functionality Matrix, dual TypeScript (`@xpscapes/*`) & Rust (`xpscapes-*`) package architecture, 3 distribution pathways, `xpscapes-pkg@1` manifest/registry/skills/prompts blueprint, 18-Scape migration plan, and first live Curated Venue plan
- [docs/ai-interoperability.md](docs/ai-interoperability.md) — model-agnostic AI interoperability (Gemini Helium Interactions API, Local AI, Browser AI, WebMCP, MCP), tiered `thinking_level` routing, `>= 4,096`-token prompt caching, Out-of-Model Action Monitor, parallel variant remixing, WGSL+GLSL QA sweep, and human-only signing boundary
- [docs/capabilities-delta.md](docs/capabilities-delta.md) — audit of all 15 `origin/scape/*` branches and top shared platform capabilities
- [docs/crypto-agility.md](docs/crypto-agility.md) — post-quantum crypto-agility audit, shared-root protocol upgrades, and legacy-base Scape branch analysis
- [docs/design.md](docs/design.md) — how a Lisp expression becomes a control
- [docs/formal-verification.md](docs/formal-verification.md) — Lean 4 formal verification guide mapping every mechanized protocol theorem to its TypeScript and Rust implementations
- [docs/master-plan.md](docs/master-plan.md) — architecture and security roadmap
- [docs/network-simulations.md](docs/network-simulations.md) — unified empirical report for social discovery, Curated Venues, Friend Hosting Grants, Multi-Node Failover, and post-quantum/protocol upgrade rollouts
- [docs/phase3-plan.md](docs/phase3-plan.md) — owner-approved Phase 3 design decisions and implementation waves (Waves 3A–3D)
- [docs/root-ceremony.md](docs/root-ceremony.md) — ASD-STE100 owner root ceremony, reproducible CLI release, and independent seed node deployment runbook
- [docs/weird-machines-fuzzing.md](docs/weird-machines-fuzzing.md) — ASD-STE100 guide to the deterministic weird-machines and parser-differential fuzzing suite, invariants proved, nightly seeds, and discovered parser edge cases
- [docs/workspaces.md](docs/workspaces.md) — branches, worktrees, checks, handoffs, and Docker sandbox
- [docs/apps/player/player.md](docs/apps/player/player.md) — player language reference, layers, and art table
- [docs/apps/player/live-rave.md](docs/apps/player/live-rave.md) — Live Rave setup guide for Windows, Zoom LiveTrak L-12, dual displays, MIDI, and QLC+ DMX512
- [docs/packages/scape-core/capability-abi.md](docs/packages/scape-core/capability-abi.md) — declarative Capability ABI (`xpscapes-capability@1`), deterministic `voice/rings@1` modal resonator, conformance vectors, and optional `:used` fallbacks
- [docs/packages/scape-core/grammar.md](docs/packages/scape-core/grammar.md) — Pal language grammar
- [docs/packages/scape-core/macros-and-types.md](docs/packages/scape-core/macros-and-types.md) — hygienic bounded AST macros, source-span provenance, and optional `;@type` value, unit, and timing checks
- [docs/packages/scape-core/stdlib.md](docs/packages/scape-core/stdlib.md) — Standard Library v1 signal, curve, gate, and 2D SDF operations
- [docs/packages/protocol/policy-change.md](docs/packages/protocol/policy-change.md) — contract for a change of owners: records, checks, the walk from the first policy, and the test vectors
- [docs/packages/protocol/scope.md](docs/packages/protocol/scope.md) — contract for scopes: grant, revoke, head and root file forms, the walk of a scope, head rules, the check of a release, live checks, all answer codes and refusal texts, limits, and test vectors
- [docs/packages/protocol/suites-and-attestation.md](docs/packages/protocol/suites-and-attestation.md) — contract for the centralized signature suite registry, orthogonal custody and post-quantum axes, one-form `xps-mldsa65-ed25519` and `xps-slhdsa-shake-192s` wire layouts, derived-challenge `ssh-sk-attest-v01` hardware attestation, whole-history `forbidGuardians`, and narrow WebAuthn passkeys
- [docs/packages/protocol/tree1.md](docs/packages/protocol/tree1.md) — contract for `tree1`, the source tree digest of a release: record, path rules, fold key and Unicode data, Git, copy and tar forms, and the test vectors
- [docs/specs/pal-ebnf.md](docs/specs/pal-ebnf.md) — formal ISO-14977 EBNF and ABNF specification for Pal Lisp v2, `.scape` containers, and `csexp1` canonical encoding
- [docs/specs/implementing-a-node-and-harness.md](docs/specs/implementing-a-node-and-harness.md) — clean-room polyglot implementation blueprint for verifiers, XP Scapes Nodes (`xpscapes-node@1`), and harnesses/players
- [docs/specs/packages-and-venues.md](docs/specs/packages-and-venues.md) — specification for `xpscapes-pkg@1`, generalized `references[]`, two-layer namespacing, `xpscapes-lock@1` cryptographic pinning, `xpscapes-prompt@1`, and multi-artifact Venue channels
- [docs/tooling/cli.md](docs/tooling/cli.md) — the `xpscapes` tool: keys, identity, releases, drafts of agents and the download
- [docs/brand/](docs/brand/README.md) — brand bible: visual identity (`identity.md`), approved manifesto (`thesis.md`), experience design, and decisions (`changelog.md`); visual assets and design tokens live in [apps/site/public/brand/](apps/site/public/brand/tokens.json)
- [roots/](roots/AGENTS.md) — historical Pal research archive (read-only; leave unchanged)
