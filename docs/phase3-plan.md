# Phase 3 Master Plan

This document records the owner-approved architecture decisions and implementation waves for Phase 3 of XP Scapes. It builds on the shipped baseline (`8413692` on `main`).

## Core Principles

1. **Every client verifies every record locally.** Nodes, domains, GitHub, and npm are untrusted channels. They can withhold, delay, or serve old data, and they cannot forge bytes. Authority is a pinned cryptographic ID, not a web domain.
2. **Bound the software root.** Because the root policy signs the official software that runs verification, a compromised root could ship a dishonest verifier. Two defenses bound this risk: reproducible builds verified on independent computers, and a second independent verifier in another runtime (Rust).
3. **Everything is a file, and everything is also a tool call.** The player is the environment. Do not hide player state (`scene`, `look/palette`, `look/change`) in server RAM; represent environment state as files so any editor, script, or coding AI can read and edit it directly. At the same time, expose the same actions as MCP tool calls for clients without local disk access. Keep local `/live` open without a secret key; the owner's hardware signature at `xpscapes sign` is the security boundary.

## Approved Design Decisions

### Nodes, Registry, and Chain of Trust

- **Signed Node Registry:** Publish the registry as a signed release of its own small project (`statements/nodes.json`), reusing `verifyRelease`. Each node holds its own cryptographic `nodeKey` stored outside `/data` and rotated via a new signed operator statement (`xpscapes-node-operator@1`). List entries name `nodeKey`, treat `origin` as a hint, and carry an `expires` date. Clients verify a fresh challenge signature from `nodeKey`.
- **Strict expiry and policy chain:** Preload the pinned root policy ID, owner key logs, and latest registry release in each app. Past `expires`, stop and prompt the user rather than silently continuing. When owners change, clients walk each signed policy version in order.
- **Step-by-step release walk:** Clients query multiple nodes and walk the release chain one step at a time (`n -> n + 1`) from the last accepted release. Refuse jumps so one compromised key cannot lock out readers with a huge release number. Raise an alarm when two distinct releases share one number. Roll the local checkpoint back to the last verifying release if a key-log rotation revokes an accepted release.
- **Delegation and initial root:** Add a signed delegation record (`xpscapes-delegation@1`, with scope and end date) so the root policy stays cold and delegates day-to-day signing to release and registry policies. Start the root as `1-of-1` on the owner's attested hardware keys (one primary, one offline recovery) until two more co-signers hold attested hardware keys to rotate it to `2-of-3`.
- **Seed node hosting progression:** Start experiments on the owner's homelab (Docker + optional Cloudflare Tunnel), add one GCP Compute Engine node (Docker + Caddy TLS) plus Cloudflare (Tunnel / CDN read caching / R2 read-only mirror or Cloudflare Containers), and expand to three independent hosting providers across at least two legal jurisdictions with a written hosting, retention, and complaint policy.

### Self-Hosting XP Scapes

- **Whole-tree source digest:** Project releases currently hash only `scape.pal`, `content/`, and `statements/`. Add a canonical SHA-256 digest of the whole repository tree to project releases, plus `xpscapes verify --source` to recompute it from any checkout.
- **Mirror `main` first:** Do not split the 15 `origin/scape/*` branches into separate node repositories, and never place a signing key in GitHub Actions. Mirror `main` first via manual hardware push at official releases or scheduled node pull. Wait to mirror the 15 Scape branches until a single node repository supports multiple branches.
- **Release-based authority:** Official commits are named by a policy-verified release record with a whole-tree SHA-256 digest, never by a signed Git push alone.

### Cross-Scape References, `closure2:`, and Storage

- **`closure2:` rollout (readers first, then writers):** Unify all three closure calculators (`packages/scape-core` `resolve.ts`, `reuse.ts`, and `apps/player/tools/scape.ts`) into one versioned function with a domain tag, named root entry, lowercase media extensions and digests, and fixed conformance vectors. Ship version-aware `closure2:` readers everywhere first (recomputing using the saved or requested version and comparing matching versions, keeping legacy `.PAL` and `closure1:` readable), then switch writers to emit `closure2:`. Preserve `v1`-only paginated expression listings on nodes for legacy `0.2.x` clients.
- **Multi-publisher credit:** Separate part identity from a set of source records `{ repo, release, manifest, entry }` in `apps/node` so a second publisher never overwrites prior author credit. Support explicit standalone media sharing.
- **Preservation and controls:** Always keep borrowed bytes, proofs, and capability declarations locally. Separate audience (public vs. PQ-encrypted contacts), storage hosts, and catalog listing. Never send private `cipher1:` or `env1:` IDs to public lookups.
- **Layered verifying lookup:** Resolve public content by ID in order: local verified cache -> pinned origin, ordered personal nodes, and registry mirrors -> optional public provider indexes. Treat every remote answer as an untrusted hint and verify manifest digest, `closure2:`, and signatures locally.

### Discovery, Venues, and Friend Hosting

- **Curated Venues (`xpscapes-venue@1`):** Keep Following (1-hop), Introduced by Friends (2-hop mutual `met` + `discovery` consent), and Venues separate. Never grant discovery reach for raw newness alone. Venues are signed data programs hosted and mirrored on ordinary nodes with per-venue local slot budgets and local mute/unfollow controls. No mandatory central venue directory.
- **Friend Hosting Grants (`xpscapes-host-grant@1`):** Node operators sign bounded storage quotas (`hostNodeKey`, `guestPerson`, `maxBytes`, `maxRepos`, `expires`, public/vault flags) enforced natively by `apps/node` with zero accounts and zero payments.

### Identity, Hardware Attestation, Guardians, and Vault Security

- **Attested vs. claimed strength:** Record `attested` (verified hardware maker certificate chain stored at enrollment) vs. `claimed` on device entries. Make `requireHardware` check attestation rather than the `sk-` key prefix.
- **Social Guardians (`k-of-n`):** For regular users, a `k-of-n` set of trusted contacts directly replaces the offline recovery key. Do not add device vetoes or wall-clock timelocks. State clearly that `k` colluding guardians can take the identity. Forbid guardians on any key log that owns a root or release policy.
- **WebAuthn passkeys (narrow role):** Because a web page chooses the signed bytes while the user sees only a platform prompt, limit passkeys (`webauthn-sk-ecdsa-sha2-nistp256@openssh.com`) to low-strength daily device keys only. Passkeys never sign key-log rotations, policy changes, root acts, or high-assurance releases. Move the companion app from `127.0.0.1` to `localhost` when passkeys ship, verify `clientDataJSON`, enforce per-purpose application allow-lists across all callers, and ship readers before writers.
- **Encrypted Vault container and true rekey:** Encrypt `apps/vault`'s `vault/keypair.json` in an AEAD container with at least two independent wraps (for example, OS Keychain / authenticator secret plus a recovery passphrase). Start the Vault daemon locked so `GET /` never grants unauthenticated access. Add vault keypair rotation and true `rekey` content re-encryption with a fresh content key when removing a recipient (distinct from `rewrap`, which only adds recipients). Publish hardware-signed `vaultKeyBinding` cards beside `keylog.json` on nodes. Change the default Vault port from `4190` (blocked by browsers as an unsafe ManageSieve port) to `4191`.

### Plugins, Macros, and Types

- **Portable Capability ABI:** Scapes depend on versioned capability contracts (`voice/rings@1`), not TypeScript implementations. Define declarative contracts with shared numeric and audio conformance vectors verified in both TypeScript and Rust.
- **Hygienic bounded macros:** Build pure, deterministic, bounded `(macro pattern template)` AST transforms based on `roots/pal-ts/src/specialforms/macro.ts`, preserving source-span provenance for studio controls with zero I/O.
- **Keep `.pal` + optional types:** Keep `.pal` for all Pal expressions (including plain numbers) so static numbers can become live formulas without renaming files or breaking references. Layer optional, inferred value, unit, and timing types (`Hz`, `bars`, `0..1`, `static`, `control`, `audio`, `frame`) on top of `.pal`, keeping editorial hints outside `closure2:`.

---

## Implementation Waves

### Wave 3A · File-First Environment + MCP, `closure2:` Readers First, and Vault/Node Hardening

| Track | Owner | Scope and Acceptance Proof |
| --- | --- | --- |
| **3A-1 · File-Backed Player State, Append-Only `/live`, and MCP Bridge** | Claude | Move `apps/player/live-server.ts` in-memory `session` state (`scene`, `look/palette`, `look/change`) to files so everything is inspectable and editable as files. Keep `/live` open without a key, add append-only edit history (undo is a new forward edit; labels are hints), expose the same operations as an MCP tool bridge, and show every changed file since the last release before `xpscapes sign`. **Proof:** A human and an AI edit one Scape concurrently (via files and MCP) with zero lost edits; a hostile script spoofing labels cannot erase history and `xpscapes sign` shows every change. |
| **3A-2 · `closure2:` (Readers First -> Writers) and Shared Unification** | Codex + Claude | **Step 0 (Claude):** Unify all 3 closure calculators (`resolve.ts`, `reuse.ts`, `apps/player/tools/scape.ts`) and both borrow-record encoders into `@xpscapes/scape-core` with version parameter `1 \| 2` and fixed conformance vectors. **Step 1:** Ship version-aware `closure2:` readers in `tooling/cli` (Claude), `apps/site` (Codex), `apps/player` (Claude), and `apps/node` (Gemini) — recomputing with the saved/requested version, comparing matching versions, preserving legacy `.PAL` and `closure1:`. **Step 2:** Flip writers to emit `closure2:`. Deduplicate all 4 copies of node-address validation and all 3 copies of `policy1:` hashing into shared packages. Fix site key-log viewer for software key logs and align `docs/master-plan.md` with code. |
| **3A-3 · Vault AEAD Double-Wrap Lock, Rekey, Safe Port, and Node Verification** | Gemini | Move `apps/vault` default port from `4190` to `4191` (including Tauri config and docs). Encrypt `vault/keypair.json` in an AEAD container with at least two independent wraps; start the Vault daemon locked; add vault keypair rotation and true `rekey` content re-encryption on recipient removal; fix `doctor()` PQC probe, pre-sign hardware check, and shared node-URL validation. On `apps/node`: store and serve signed `repo-create` and signed `vaultKeyBinding`, re-verify signed `repo-create` inside `mirror-peer.ts`, advertise capabilities/routes in `/api/v1/health`, separate part identity from multi-publisher source records `{ repo, release, manifest, entry }` in `expressions-repo.ts` (preserving legacy `.PAL` and standalone media sharing), and keep `v1`-only paginated expression listings for `0.2.x` clients alongside `closure2:` lookups. |

### Wave 3B · Root of Trust, Homelab + GCP + Cloudflare Nodes, and Self-Hosting `main`

| Track | Owner | Scope and Acceptance Proof |
| --- | --- | --- |
| **3B-1 · Policy Chain, Delegation, Whole-Tree Digest, and Root Ceremony** | Claude | `M-of-N` owner-policy version chain, signed delegation records (`xpscapes-delegation@1`), step-by-step release chain walk (refuse jumps, alarm on equivocation, checkpoint rollback on revocation), whole-tree SHA-256 source digest + `xpscapes verify --source`, strict registry expiry (stop and prompt), `xpscapes nodes` failover, independent two-computer reproducible build test, offline software verifier, and the owner's attested `1-of-1` YubiKey root ceremony. |
| **3B-2 · Node Keys, Signed Registry, Mirroring, and Homelab/GCP/Cloudflare Setup** | Gemini | Cryptographic `nodeKey` outside `/data` with challenge signing, `xpscapes-node-operator@1` statements, preloaded signed Node Registry releases, scheduled `mirror-peer.ts --all`, layered verifying CAS resolver, written hosting/retention/complaint policy, Docker + Caddy + Cloudflare Tunnel/CDN/R2-mirror deployment templates for homelab and GCP, mirror `main` first (zero keys in GitHub Actions), and multi-branch node repository support for the 15 Scape branches. |
| **3B-3 · Explorer Multi-Node Recovery and Offline Verification UI** | Codex | Explorer and `/tools` consume the preloaded signed registry, verify `nodeKey` freshness, walk release chains with failover across replicas, and verify signed software archives offline against the pinned root. **Proof:** A clean computer verifies the CLI offline from an out-of-band root pin and recovers a verified Scape from Node 2 after Node 1 goes offline. |

### Wave 3C · Attested Strengths, Guardians, Narrow Passkeys, Venues, and Friend Hosting

| Track | Owner | Scope and Acceptance Proof |
| --- | --- | --- |
| **3C-1 · Attestation, `k-of-n` Guardians, and Narrow Passkeys** | Claude + Gemini | Add `attested` vs. `claimed` device strengths, `k-of-n` Social Guardians replacing recovery keys for regular users (forbidden on root/release policies), and low-strength WebAuthn passkeys (readers first, `localhost` Vault, `clientDataJSON` verification, per-purpose application allow-lists across all callers). **Proof:** A phone-only user creates an identity, loses the phone, and recovers with two trusted friends. |
| **3C-2 · Portable Curated Venues and Discovery UI** | Codex + Gemini | Signed `xpscapes-venue@1` programs hosted and mirrored on ordinary nodes, per-venue inbox budgets, provenance labels, and optional signed venue directories. |
| **3C-3 · Friend Hosting Grants (`xpscapes-host-grant@1`)** | Gemini | Signed per-contact storage quotas enforced natively by `apps/node` for mutual friend backup circles with zero accounts or payments. |

### Wave 3D · Portable Capability ABI, Hygienic Macros, and Optional Types

| Track | Owner | Scope and Acceptance Proof |
| --- | --- | --- |
| **3D-1 · Declarative Capability ABI and Second Verifier in Rust** | Codex + Claude | Declarative capability contracts verified identically in TypeScript and Rust, clean missing-capability fallbacks, and an independent Rust protocol verifier. |
| **3D-2 · Hygienic Bounded AST Macros and Optional Value/Unit/Timing Types** | Codex + Claude | Pure bounded `(macro pattern template)` expander preserving source-span control provenance, plus optional inferred types, units, and timing rates layered on `.pal`. |
