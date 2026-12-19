# XP Scapes Architecture

This document maps the architecture of XP Scapes as shipped on `main`. Each diagram explains the problem it solves, the trust boundary it enforces, and how the parts connect.

> **Core rule:** Every client verifies every record locally against pinned cryptographic IDs. FIDO2 hardware signing keys stay on the user's hardware key (optional hybrid post-quantum key files live locally on the user's device, the verifier also accepts software Ed25519 keys when allowed, and each node keeps its own Ed25519 node-identity key). Public servers hold signed public records, Git objects (which clients must check), and opaque ciphertext.

## Contents

1. [Full System Landscape & Trust Boundaries](#1-full-system-landscape--trust-boundaries)
2. [Repository & Module Architecture](#2-repository--module-architecture)
3. [Self-Sovereign Identity, Hardware Keys & Recovery](#3-self-sovereign-identity-hardware-keys--recovery)
4. [Scape Creation, Publishing, Mirroring & Offline Verification](#4-scape-creation-publishing-mirroring--offline-verification)
5. [Ownership Policy Rotation & Split Recovery](#5-ownership-policy-rotation--split-recovery)
6. [Social Discovery, Curated Venues & Private Hybrid-PQ Vault](#6-social-discovery-curated-venues--private-hybrid-pq-vault)
7. [Seed Node Deployment, Backups & Anti-Rollback Disaster Recovery](#7-seed-node-deployment-backups--anti-rollback-disaster-recovery)
8. [Shipped vs. Planned / In Flight Summary](#8-shipped-vs-planned--in-flight-summary)

---

## 1. Full System Landscape & Trust Boundaries

**Problem solved:** A creator needs to build, sign, publish, and share interactive Scapes without trusting a central platform to guard identity, preserve files, or protect private data.

**Trust boundary:** FIDO2 hardware keys (`ssh:xpscapes`) stay on the user's security key; optional local hybrid PQ key files (`mldsa44-ed25519`) stay on the creator device, and the shared verifier also accepts software Ed25519 keys when a policy does not require hardware keys. Local apps (`apps/vault`, `apps/player`, `xpscapes` CLI) verify all records on the user's device, distinguishing a **package digest check** (file integrity) from an **owner approval check** (pinned `policy1:` signatures). Everything on the public network (`apps/node` with its own Ed25519 node-identity key, static Git mirrors, `xpscapes.com`) is an untrusted channel holding signed public records, Git objects that clients must verify, and opaque ciphertext: servers can withhold or delay data, and they cannot forge valid owner signatures or decrypt private vault files.

```mermaid
flowchart TB
  subgraph creator["Creator Device (Trusted Local Zone)"]
    hwKey["Hardware Key / YubiKey (FIDO2 PIN + Touch, Never Exported)"]
    cli["xpscapes CLI (pack, sign, verify, publish, owners)"]
    playerStudio["Player Studio (Port 5181, File-Backed /live, MCP Bridge)"]
    creatorExplorer["Browser Explorer (/explore, Web Worker + IndexedDB Drafts)"]
    creatorVault["Local Vault Daemon (127.0.0.1:4191) + Tauri v2 Desktop Shell"]
    xpsHome["Shared Local Store ($XPSCAPES_HOME, 0700/0600)"]
  end

  subgraph publicNet["Untrusted Public Network (Signed Records, Git Objects & Opaque Ciphertext)"]
    edge["Edge Ingress (Cloudflare Tunnel or GCP Caddy TLS)"]
    nodes["Self-Hostable Nodes (xpscapes-node@1, Port 4180, Own Ed25519 Node Key)"]
    mirrors["Static Read-Only Git Mirrors (/mirrors/*.git, Optional R2)"]
    site["Public Website on Vercel (xpscapes.com, No Analytics)"]
  end

  subgraph reader["Reader or Friend Device (Independent Local Verification)"]
    readerExplorer["Browser Explorer + Offline /verify.html (Strict CSP)"]
    standaloneViewer["Standalone Single-File .scape Player Viewer"]
    readerVault["Friend Local Vault Daemon (Contacts, Inbox, PQ Decrypt)"]
  end

  subgraph offlineCheck["Independent Offline Conformance Checker"]
    rustChecker["Rust Conformance Reader (packages/protocol/conformance/rust, Zero Crates)"]
  end

  hwKey -->|"Hardware SSHSIG"| cli
  hwKey -->|"Hardware SSHSIG"| creatorVault
  cli <--> xpsHome
  creatorVault <--> xpsHome
  playerStudio -->|"Local .pal & Media Files"| cli
  creatorExplorer -->|"Checked .scape File Handoff"| creatorVault

  cli -->|"Signed Git Push & Releases"| edge
  creatorVault -->|"Signed Releases & Vault Ciphertext"| edge
  edge --> nodes
  nodes -->|"Auto Dumb-HTTP Mirror"| mirrors

  site -->|"Static App & /verify.html"| creatorExplorer
  site -->|"Static App & /verify.html"| readerExplorer
  nodes -->|"Untrusted Signed Records, Git Objects & Ciphertext"| readerExplorer
  nodes -->|"Untrusted Signed Records, Git Objects & Ciphertext"| readerVault
  mirrors -->|"Read-Only Mirror Clones (Client Must Check)"| readerVault
  readerExplorer -->|"Digest + Owner-Approval Checked .scape"| standaloneViewer
  rustChecker -.->|"Independently Checks Shared Test Vectors"| readerExplorer
```

Key facts grounded in the repository:

- `apps/vault` listens on loopback `127.0.0.1:4191` only with zero CORS headers, strict `Host`/`Origin`/`Sec-Fetch-Site` checks, per-session `X-XP-Token` CSRF tokens, and unlock-only `X-XP-Vault-Session` headers. Its native Rust Tauri v2 shell (`apps/vault/desktop`) spawns a private daemon on an OS-assigned ephemeral `127.0.0.1` port (`XPS_VAULT_PORT=0`) with a per-launch 256-bit HMAC proof.
- `apps/vault` and `tooling/cli` share `$XPSCAPES_HOME` (`~/.xpscapes`) for identity config, key logs, contacts, `checkpoint.json`, and `follow.json`. Neither stores FIDO2 hardware private keys or PINs (local hybrid PQ key files used by the CLI stay on the creator device under restricted permissions).
- `packages/protocol/conformance/rust` uses only the Rust standard library (zero external crates) to check the public protocol vectors offline. For hybrid signatures it checks the Ed25519 half and reports the post-quantum half as unsupported; apps run the shared TypeScript verifier in `@xpscapes/protocol`.

---

## 2. Repository & Module Architecture

**Problem solved:** Four user-facing apps, three shared libraries, and two CLI packages must enforce identical cryptographic verification and Pal language rules without duplicating logic or leaking I/O into core verification code.

**Trust boundary:** Every package and app isolates pure rules inside `src/modules/<feature>/_domain/` with zero filesystem, network, or UI imports. I/O adapters (`_repo/`, `_services/`, `_components/`, `_actions/`) sit outside `_domain/` and call inward.

```mermaid
flowchart LR
  subgraph appsGroup["apps/ (User-Facing Apps & Services)"]
    appSite["apps/site (Next.js Vercel Site, Explorer, /verify.html)"]
    appPlayer["apps/player (Studio, TV Output, Remote, Viewer)"]
    appVault["apps/vault (Companion Daemon 127.0.0.1:4191 + Tauri v2)"]
    appNode["apps/node (xpscapes-node@1 Server, Mirror, Grants, Venues)"]
  end

  subgraph toolingGroup["tooling/ (Creator & Repo CLIs)"]
    toolCli["tooling/cli (xpscapes Creator CLI & Release Tarball)"]
    toolWork["tooling/workspace (pnpm work:* & git xp Docker Sandbox)"]
  end

  subgraph pkgGroup["packages/ (Shared Workspace Libraries)"]
    pkgPlugins["packages/plugins (@xpscapes/plugins: WGSL Visuals & Synth Voices)"]
    pkgCore["packages/scape-core (@xpscapes/scape-core: Pal Lisp, .scape, closure2:, proof.ts)"]
    pkgProto["packages/protocol (@xpscapes/protocol: csexp1, SSHSIG, Key Logs, Rotation, PQ Vault)"]
    pkgRust["packages/protocol/conformance/rust (Standalone Zero-Crate Test Reader)"]
  end

  subgraph featureRule["Internal Feature-Module Rule (src/modules/feature/)"]
    bucketUI["_components/ & _actions/ (UI & HTTP Handlers)"]
    bucketSvc["_services/ (Use Cases & Orchestration)"]
    bucketRepo["_repo/ (Disk, Git & Storage I/O)"]
    bucketSchema["_schemas/ & _constants/ (Validation & Caps)"]
    bucketDomain["_domain/ (Pure Logic: Zero I/O, Zero UI)"]
  end

  appSite --> appPlayer
  appSite --> pkgCore
  appSite --> pkgProto
  appSite --> pkgPlugins
  appPlayer --> pkgCore
  appPlayer --> pkgPlugins
  appPlayer --> pkgProto
  appVault --> pkgCore
  appVault --> pkgProto
  appNode --> pkgCore
  appNode --> pkgProto
  toolCli --> pkgCore
  toolCli --> pkgProto
  pkgPlugins --> pkgCore
  pkgCore --> pkgProto
  pkgRust -.->|"Checks Shared Test Vectors"| pkgProto

  bucketUI --> bucketSvc
  bucketSvc --> bucketRepo
  bucketSvc --> bucketSchema
  bucketSvc --> bucketDomain
  bucketRepo --> bucketDomain
```

Key facts grounded in the repository:

- `packages/protocol` (`@xpscapes/protocol`) holds six feature modules (`canonical`, `identity`, `release`, `people`, `node`, `vault`) with zero runtime npm dependencies.
- `packages/scape-core` (`@xpscapes/scape-core`) holds `lisp`, `grammar`, `scape`, `package` (`proof.ts`, `openRelease`, `closure2:` `borrow()`), `live`, `space`, and `doctor`.
- `packages/plugins` (`@xpscapes/plugins`) defines built-in WGSL visual layers (`rings.ts`, `visuals/`) and audio synthesis voices (`synthesis/`). Opening a `.scape` package never installs plugin code.
- `tooling/workspace` manages local task worktrees (`pnpm work:*`) and the local team board / Docker review sandbox (`git xp`).

---

## 3. Self-Sovereign Identity, Hardware Keys & Recovery

**Problem solved:** A person needs one permanent identity that survives device loss and does not rely on DNS, an email provider, or a central account directory.

**Trust boundary:** Daily device keys (FIDO2 hardware `ed25519-sk` or `ecdsa-sk`, optional local hybrid `mldsa44-ed25519` files, or software Ed25519 where permitted) sign releases and social statements only; they can never modify the key log. Only a pre-committed offline recovery key (`sha384:` hash in `next`) can sign a rotation entry. Readers enforce **Rule L1**: once a reader trusts a key log, an offered fork never overwrites it automatically.

```mermaid
flowchart LR
  subgraph genesis["1. Inception (Immutable Person ID)"]
    inception["Genesis Entry seq 0 (keylog1: SHA-256 of Entry 0)"]
    activeDevices["Active Daily Devices (Hardware sk-*, Optional Local Hybrid PQ, or Software Ed25519)"]
    nextCommit["Pre-Committed Next Recovery Key (sha384: Hash in next)"]
  end

  subgraph rotation["2. Rotation, Retention & Vault Binding"]
    reveal["Reveal Offline Recovery Key & Sign Rotation Entry (xpscapes-keylog@1)"]
    retainList["retain List & keptChains (Preserves Explicit Past Release Chains)"]
    vaultBind["Signed Vault Card (xpscapes-vault-key@1 binds vaultkey1: ML-KEM-1024 + X25519)"]
  end

  subgraph forkDefense["3. Fork Isolation (Rule L1)"]
    mergeLogs["mergeLogs Comparison (same / ahead / behind / conflict)"]
    keepTrusted["Keep Trusted Copy & Quarantine Conflicting Fork as Evidence"]
    explicitReplace["Explicit Human Replacement (CLI --replace / Vault Two-Phase / Node replace-log)"]
  end

  subgraph planned3c["4. Planned / In Flight (Wave 3C)"]
    attested["Attested Device Strength (attested vs claimed Maker Certs - Planned)"]
    guardians["k-of-n Social Guardians (Regular Users Only; Never Root/Release - Planned)"]
    passkeys["Narrow WebAuthn Passkeys (Daily Device Only; Never Rotations - Planned)"]
  end

  inception -->|"Authorizes Daily Signing"| activeDevices
  inception -->|"Locks Next Rotator"| nextCommit
  activeDevices -->|"Hardware-Signs PQ Public Key"| vaultBind
  nextCommit -->|"Device Lost, Added, or Policy Anchor"| reveal
  reveal -->|"Removed Devices Lose Unlisted Statements"| retainList
  reveal -->|"Publish Extended Key Log"| mergeLogs

  mergeLogs -->|"ahead (continues)"| activeDevices
  mergeLogs -->|"conflict (fork)"| keepTrusted
  keepTrusted -->|"Out-of-Band Head Verification"| explicitReplace

  attested -.->|"Planned"| activeDevices
  passkeys -.->|"Planned"| activeDevices
  guardians -.->|"Planned"| reveal
```

Key facts grounded in the repository:

- A key log holds at most `128` entries (`MAX_LOG_ENTRIES`), and each rotation entry can anchor up to `64` policy records (`MAX_ANCHORS`). The genesis entry (sequence `0`) cannot carry anchors.
- When a rotation removes a device, `retain` names the last kept statement of each chain. `keptChains` walks back by `previous` across up to `1,024` later release proofs (`2 MiB` each, `32 MiB` combined, at most `16` chains) so honest history stays verifiable while a stolen key cannot forge backdated releases.
- Rule L1 replacement requires out-of-band confirmation of the full new head ID: `xpscapes contact add --replace --head` in CLI, two-phase `POST /api/contacts/replace-log` (`review` + `confirm: true` + full `head`) in Vault, or `admin.ts replace-log <person-id> --head <entry-id>` on a Node.
- **Planned / In Flight (Wave 3C):** Policy fields (`requireAttested`, `forbidGuardians`) already exist in `@xpscapes/protocol`, and `verifyRelease` currently returns `cannot-verify` when `requireAttested: true`. Hardware attestation certificate verification, `k-of-n` Social Guardians, and narrow WebAuthn passkeys (moving Vault from `127.0.0.1` to `localhost`) are not yet shipped.

---

## 4. Scape Creation, Publishing, Mirroring & Offline Verification

**Problem solved:** A creator edits a Scape live with studio controls or AI tools, freezes an exact signed release with a hardware key, distributes it across independent nodes and mirrors, and allows any reader to verify the bytes offline.

**Trust boundary:** Live editing (`/live`, MCP tools, Explorer drafts) cannot sign or publish. Authority starts when the creator checks the exact manifest digest (`sha256:`) and approves the release with their hardware key (`xpscapes-release@1`, plus optional local hybrid PQ key file). Nodes re-verify signatures and Git commit ancestry before accepting or mirroring. Readers separate two distinct checks: (1) **package digest verification** (the `.scape` bytes match the manifest `sha256:`), and (2) **owner approval verification** (`openRelease` checks owner signatures and `followPolicy` against the pinned `policy1:`). CLI and Vault advance local `checkpoint.json` monotonically; Browser Explorer can verify without a checkpoint (marking freshness unknown) and never updates a local checkpoint automatically — the visitor saves and reuses `trust-next.json`.

```mermaid
sequenceDiagram
  participant Author as Author / Studio / MCP
  participant Signer as Vault or xpscapes CLI
  participant Key as Hardware Key (+ Optional Local PQ File)
  participant Node as Primary Node
  participant Peer as Peer Node / Mirror
  participant Reader as Reader (Explorer / Vault / CLI)
  participant Offline as Offline /verify.html

  Author->>Author: Edit .pal & media files via /live, MCP, or Explorer draft
  Author->>Signer: Pack .scape (sha256: manifest, Pal 2, closure2: parts) & checked handoff
  Note over Author,Signer: Vault handoff uses POST /api/scapes/review-package then POST /api/scapes/publish (X-XP-Manifest, up to 256 MiB)

  Signer->>Key: Request release signature (xpscapes-release@1, ssh:xpscapes)
  Key-->>Signer: Hardware SSHSIG (PIN + touch) + optional local hybrid PQ signature

  Signer->>Node: git push --signed (pre-receive checks TOP-step active owners, up to 256 MiB)
  Signer->>Node: POST /api/v1/repos/:name/uploads (signed proof)
  Node-->>Signer: Single-use upload ticket
  Signer->>Node: PUT /api/v1/repos/:name/packages/:manifestHex.scape?upload=ticket (up to 256 MiB)
  Signer->>Node: POST /api/v1/repos/:name/releases (re-checks proof, digest, commit ancestry)
  Node-->>Signer: Published release + closure2: expression index updated

  Node->>Peer: Update read-only dumb-HTTP mirror (/mirrors/:name.git)
  Peer->>Node: mirror-peer.ts pulls key logs, repo-create proof, Git objects & paginated releases
  Note over Peer: Peer re-verifies owner signatures, policy chain, commit ancestry & package digest

  Reader->>Node: Fetch .scape, .proof.json & GET /api/v1/repos/:name/owners
  Reader->>Reader: 1) Check .scape package digest (sha256: integrity only)
  Reader->>Reader: 2) Check owner approval via openRelease against pinned policy1:
  Note over Reader: CLI/Vault advance local checkpoint.json; Explorer checks without checkpoint (freshness unknown) or saves/reuses trust-next.json

  Reader->>Offline: Open saved /verify.html offline to check xpscapes CLI separately (strict CSP)
  Offline->>Offline: Check CLI tarball SHA-256 checksum now (owner signatures still to publish)
```

Key facts grounded in the repository:

- Player Studio stores session state (`scene`, `look/palette`, `look/change`) and append-only edit history as files in `.scape-live/` (ignored by Git and excluded from `.scape` packages). Both `xpscapes mcp` and `apps/site/tools/mcp.mjs` expose bounded MCP tools that cannot sign or publish.
- Shared part reuse computes deterministic `closure2:<sha256>` IDs via `borrow()` in `@xpscapes/scape-core/reuse`. Node expression listings (`GET /api/v1/expressions`) keep deduplicated multi-publisher `sources[]` with forward `nextCursor` pagination; Explorer re-computes `closure2:` locally after fetching the package.
- **Planned / In Flight:** Whole-tree repository digests (`tree1:` schema is verified in `@xpscapes/protocol`, while CLI computation and `xpscapes verify --source` are Planned / In Flight), cold root-to-sub-policy delegation (`xpscapes-delegation@1`), preloaded public Node Registry releases, and multi-branch node mirroring for all 15 `origin/scape/*` branches.

---

## 5. Ownership Policy Rotation & Split Recovery

**Problem solved:** Projects change owners over time, and co-owners can fall out or lose keys. The protocol must verify every ownership handoff from genesis without letting removed owners hijack a branch, roll back security floors, or force readers onto a single server's view during a split.

**Trust boundary:** Every reader starts at the branch's immutable first policy (`policy1:`, no `version`) and runs the one pure `followPolicy` walk in `@xpscapes/protocol/rotation`. Servers cannot pick a branch winner for visitors. On any unresolved conflict, nodes fail closed on Git pushes and release writes (`409`) until either a mutual `policy-resolve` settles the version or each human/operator records a private local choice.

```mermaid
flowchart TD
  firstPolicy["First Policy (policy1:, Version 1, Immutable Genesis)"]
  proposeRotate["policy-rotate Record (Next Policy + Release Cut: effectiveAfter, from)"]
  joinsAnchors["Incoming Owner Joins (xpscapes-policy-rotate@1) + Prior Owner Key-Log Anchors (Recovery Key)"]
  walk["followPolicy Walk (Up to 64 Branch Records, policyStep Floor Checks)"]
  rules["Walk Rules: L1 Trusted Logs, L2 First Slot Anchor, L3 Human Choice, Rule (c) & CONTESTED Guard"]
  outcome{"Walk Result"}
  validPath["Valid Policy Path (Active TOP-Step Owners)"]
  splitConflict["Split Conflict (status: conflict, /meta conflict.previousPolicy)"]
  failClosed["Node Fails Closed (Git Pushes Blocked, Release Writes Return 409)"]
  resolveRecord["Mutual policy-resolve (Anchors: Prior + Kept + Rule (c) Valid Excluded Next Owners)"]
  localChoice["Private Local Choice (follow.json in CLI/Vault or /keys branchFollows on Node)"]
  checkStale{"staleCheckpoint Check (Accepted Release At or Past New Cut?)"}
  acceptRelease["verifyRelease & Monotonic Checkpoint Update"]
  explicitRewind["Explicit Reset or Rewind (CLI --reset / Vault Two-Phase Reset / Node admin rewind --confirm)"]

  firstPolicy --> proposeRotate
  proposeRotate --> joinsAnchors
  joinsAnchors --> walk
  rules -.-> walk
  walk --> outcome

  outcome -->|"Unique Valid Chain"| validPath
  outcome -->|"Competing Records or CONTESTED Drop"| splitConflict

  splitConflict --> failClosed
  splitConflict -->|"All Affected Owner Groups Agree"| resolveRecord
  splitConflict -->|"No Mutual Resolve"| localChoice
  resolveRecord --> walk
  localChoice --> walk

  validPath --> checkStale
  checkStale -->|"Checkpoint Valid"| acceptRelease
  checkStale -->|"Checkpoint Stale or Dropped"| explicitRewind
  explicitRewind --> acceptRelease
```

Key facts grounded in the repository:

- **One-way security floors (`policyStep`):** A policy rotation can never turn off `requireAttested`, turn off `requireSourceTree`, or re-allow guardians (`forbidGuardians: false`).
- **Rule L2 & `slot1:`:** Each approval anchors `{ id, slot }` inside a recovery-key-signed key-log entry, where `slot` hashes `{ kind, project, branch, chain, version, after }`. Each 13-field `policy-rotate` includes `carryDelegations` (`[]` when none), policies may name `headSigners` disjoint from `owners`, and `followPolicy` filters records to its own `(project, branch, chain)` before counting its 64-record budget. Only an owner's first anchor in a slot counts, unless a valid `policy-resolve` drops the earlier record and meets all three stability conditions (including approval from the excluded change's `next` owners).
- **Rule (c) & `CONTESTED` step guard:** `checkResolve` requires anchors from (a) `before` owners, (b) `keep` owners (when `keep` is set), and (c) the `next` owners of every held valid excluded change. In addition, `followPolicy` treats any resolve that tries to drop a change that already has a valid next step as `CONTESTED`, turning it into a `conflict` rather than silently erasing later steps.
- **No automatic checkpoint rollback:** Every reader checkpoint uses the strict 4-key form `{ id, sequence, rotation, segment }` (`9` keys on disk in CLI and Vault, guarded by `checkpointMoves` and stored under `folderName(id)`), and every portable trust file uses the single canonical form `{ project, branch, policy, logs, changes, follow, root, heads, checkpoint? }`. If an accepted release falls on a dropped branch or at/past a newly discovered `from` cut, `staleCheckpoint` stops promotion and requires an explicit human action (`xpscapes verify --reset`, Vault two-phase `POST /api/scapes/reset`, or Node `admin.ts rewind <repo> <branch> --confirm <old-tip> <target>`).
- **Planned / In Flight (Wave 3B-1):** Signed root-to-sub-policy delegation (`xpscapes-delegation@1`, with scope and end date) will let a root policy stay cold offline while delegating day-to-day signing to release and registry policies.

---

## 6. Social Discovery, Curated Venues & Private Hybrid-PQ Vault

**Problem solved:** Users want to discover works through trusted friends and independent curators without exposing private contact lists to scrapers, and store private files on untrusted servers with post-quantum encryption.

**Trust boundary:** Contact lists stay local and private; 2-hop discovery requires explicit mutual consent and supports instant salted revocation. Venue directories are untrusted hints until the client checks the curator's signature chain and verifies each listed release separately. Private vault keys stay inside an encrypted AEAD container (`vault/keystore.v1.json`) locked behind an unlock-only session token; nodes receive only opaque `cipher1:` and `env1:` blobs.

```mermaid
flowchart LR
  subgraph socialGraph["1. Private Contacts & Opt-In 2-Hop Discovery"]
    contacts1Hop["1-Hop Contacts (Private met Records, Hardware Signed)"]
    discovery2Hop["Opt-In 2-Hop Discovery (Mutual met + discovery Consent + Salted Exclusions)"]
    withdrawRevoke["Salted withdraw Record (Instant 2-Hop Path Teardown)"]
  end

  subgraph venuesGroup["2. Portable Curated Venues (venue1:)"]
    venueProgram["Signed Venue Issues (xpscapes-venue@1, 64 KiB Cap, 30-Day Max Span)"]
    venuePages["Paginated Node Directory (GET /api/v1/venues & /history, 16 Issues / 2 MiB)"]
    localInbox["Local Telemetry-Free Inbox (Per-Venue Slot Budgets & Local-Only Mutes)"]
  end

  subgraph pqVault["3. Double-Wrapped Hybrid-PQ Vault (127.0.0.1:4191)"]
    keystore["AEAD Keystore (vault/keystore.v1.json, 2 Independent Unlock Secrets)"]
    sessionGuard["Locked Session Guard (X-XP-Token + Unlock-Only X-XP-Vault-Session)"]
    pqCrypto["Hybrid PQ Seal (ML-KEM-1024 + X25519 with ChaCha20-Poly1305 64 KiB Chunks)"]
    rewrapRekey["Access Changes: rewrap (New env1:, Same cipher1:) vs rekey (Fresh CEK & cipher1:)"]
  end

  subgraph nodeStorage["4. Untrusted Node Storage & Quotas"]
    dumbCas["Dumb Ciphertext CAS (PUT/GET /api/v1/vault/:id, xpscapes-vault-put@1)"]
    hostGrants["Friend Hosting Grants (xpscapes-host-grant@1: Bytes, Repos, Expiry, No Accounts)"]
  end

  contacts1Hop -->|"Preview Before Touch"| discovery2Hop
  withdrawRevoke -->|"Revokes Link"| discovery2Hop
  contacts1Hop -->|"Matches Known Authors Locally"| localInbox

  venueProgram --> venuePages
  venuePages -->|"Verify Curator Chain & Each Release"| localInbox

  keystore --> sessionGuard
  sessionGuard --> pqCrypto
  pqCrypto --> rewrapRekey
  pqCrypto -->|"Opaque cipher1: + env1:"| dumbCas
  rewrapRekey -->|"Updated Blobs"| dumbCas
  hostGrants -->|"Enforces Per-Guest Storage Quotas"| dumbCas
```

Key facts grounded in the repository:

- **No full contact-list exports:** `met` (`xpscapes-met@1`, max `90` days in-person or `30` days online) and `discovery` (`xpscapes-discovery@1`, with salted `exclude` hashes) require explicit hardware touch. Vault previews exact 2-hop reachability (`POST /api/contacts/discovery/preview`) before signing. Salted `withdraw` records revoke links without exposing withdrawn IDs to non-holders.
- **Portable curated venues:** Nodes paginate directories (`GET /api/v1/venues?limit=12`, `GET /api/v1/venues/:venue/history`, up to `16` issues / `2 MiB` per page). Vault (`POST /api/inbox/venues/pull-node`) and Explorer check up to `12` venues and `128` issues per call, discarding any collection whose tip or count changes mid-download.
- **Hybrid PQ vault cryptography:** `hybrid-mlkem1024-x25519@1` combines X25519 and ML-KEM-1024 with a SHA3-256 combiner, wraps a random 256-bit content encryption key (CEK), and encrypts payloads in `64 KiB` ChaCha20-Poly1305 STREAM chunks with a 32-byte key-commitment tag. `rewrap` changes recipients via a new `env1:` without altering `cipher1:`; `rekey` encrypts under a fresh CEK (`cipher1:`) when removing a recipient (honest limit: removing a recipient cannot revoke copies they already hold).
- **Zero-account friend hosting:** Node operators sign `xpscapes-host-grant@1` statements specifying `hostNodeKey`, `guestPerson`, `maxBytes`, `maxRepos`, `expires`, and public/vault permissions. `apps/node` enforces these quotas natively when `XPS_NODE_REQUIRE_GRANTS=1`.

---

## 7. Seed Node Deployment, Backups & Anti-Rollback Disaster Recovery

**Problem solved:** Operators need to deploy hardened seed nodes across independent providers and take verifiable backups without leaking the node private key or allowing an old backup restore to resurrect deleted content or revoked permissions.

**Trust boundary:** Every node enforces a hard storage split between `/data` (public records, Git repos, ciphertext, snapshotted by `backup.ts` with a SHA-256 `manifest.json`) and external `/keys` (`node-key.pem` and `.pins.json`, strictly outside `/data` and excluded from data backups). If an older `/data` snapshot is restored, the external monotonic pins in `/keys` block operator rollback, grant resurrection, and tombstone erasure.

```mermaid
flowchart TB
  subgraph homelab["Option 1: Homelab Seed Node (No Open Router Ports)"]
    cfTunnel["Cloudflare Tunnel (cloudflared Outbound)"]
    homeNode["xpscapes-node Docker (--cap-drop=ALL, no-new-privileges, Port 4180)"]
  end

  subgraph gcp["Option 2: Independent GCP Compute Engine Seed Node"]
    caddy["Caddy Reverse Proxy (Auto HTTPS, request_body max_size 260MiB)"]
    gcpNode["xpscapes-node Docker (--cap-drop=ALL, no-new-privileges, Port 4180)"]
  end

  subgraph edgeRead["Optional Read-Only Edge Mirror"]
    r2Mirror["Cloudflare R2 Static Mirror (mirrors/, releases/, expressions/, vault/)"]
  end

  subgraph dataZone["Per-Node /data Volume (Backed Up via apps/node/src/tools/backup.ts)"]
    dataStores["10 Persistent Folders (identities, meta, git, mirrors, releases, expressions, vault, operator, grants, venues)"]
    backupTool["backup.ts create / verify / restore (xpscapes-node-backup@1, SHA-256 manifest.json)"]
  end

  subgraph keysZone["Per-Node External /keys Volume (NEVER Inside /data or /data Backups)"]
    nodeKey["node-key.pem (Ed25519 nodekey1:, Challenge Signing, Refuses Silent Regen)"]
    antiRollback["External Anti-Rollback Pins (.pins.json)"]
    pinFields["Monotonic Pins: operator, operatorHighWater, grantHighWater, tombstones, branchFollows"]
  end

  subgraph clients["Live Verification & Failover Clients"]
    liveVerify["verify-live-node.mjs & Explorer /explore#recover (Fresh Challenge + Failover)"]
  end

  cfTunnel --> homeNode
  caddy --> gcpNode
  homeNode <-->|"Scheduled Peer Federation (mirror-peer.ts)"| gcpNode
  gcpNode -.->|"Optional Static Sync (Read-Only)"| r2Mirror

  homeNode --> dataStores
  gcpNode --> dataStores
  homeNode --> nodeKey
  gcpNode --> nodeKey
  homeNode --> antiRollback
  gcpNode --> antiRollback
  antiRollback --> pinFields

  dataStores <-->|"SHA-256 Snapshot & Clean Restore"| backupTool
  antiRollback -.->|"Blocks Old /data From Resurrecting Revoked Grants or Tombstones"| dataStores
  liveVerify --> cfTunnel
  liveVerify --> caddy
```

Key facts grounded in the repository:

- **Provider independence & proxy rate limiting:** Keep the GCP node direct behind Caddy TLS (`apps/node/deploy/docker-compose.gcp.yml`, `XPS_NODE_TRUST_PROXY=forwarded`) while the homelab node uses Cloudflare Tunnel (`apps/node/deploy/docker-compose.homelab.yml`, `XPS_NODE_TRUST_PROXY=cloudflare`), so two seed nodes do not share one Cloudflare proxy/CDN account when counted as independent quorum sources and clients behind a reverse proxy never share one write rate-limit bucket (`XPS_NODE_TRUST_PROXY` defaults to `none` for direct exposure). The container image builds on `node:24-trixie-slim` (Git `2.47`).
- **Refuse silent key regeneration (DR-11):** On startup, if `/data/operator/statement.json` already binds a `nodeKey` and `/keys/node-key.pem` is missing, `OperatorService` refuses to start instead of generating an unnoticed replacement key. Operators restore `/keys` from an encrypted offline backup or rotate explicitly via a signed `replaces` operator statement.
- **Local Vault backups:** On user devices, `apps/vault/src/tools/backup.ts` (and `/api/backup/*`) creates SHA-256 verified snapshots of allowlisted `$XPSCAPES_HOME` directories, verifies the double-wrapped AEAD keystore header, refuses raw SSH or PEM private keys, and restores cleanly with `0700`/`0600` permissions.

---

## 8. Shipped vs. Planned / In Flight Summary

| Area | Shipped on `main` | Planned / In Flight |
| --- | --- | --- |
| **Identity & keys** | `keylog1:` genesis, `sha384:` next-key rotation, `retain` + `keptChains`, L1 fork isolation & explicit replacement, `vaultkey1:` binding cards | Wave 3C: `attested` hardware maker-cert enrollment, `k-of-n` Social Guardians, narrow WebAuthn passkeys (`localhost` Vault) |
| **Releases & ownership** | `xpscapes-release@1`, `policy-rotate`, `policy-resolve`, `followPolicy` (L1/L2/L3, Rule (c), `CONTESTED`), `staleCheckpoint`, offline `/verify.html` (CLI SHA-256 checksum now; owner signatures still to publish), standalone Rust conformance reader | Wave 3B-1: CLI `tree1:` whole-tree source digest computation (`xpscapes verify --source`), cold root delegation (`xpscapes-delegation@1`), owner root ceremony & signed CLI release |
| **Nodes & federation** | `xpscapes-node@1`, `nodeKey` challenge signing, `xpscapes-node-operator@1`, signed Git + dumb-HTTP mirrors, `mirror-peer.ts`, `backup.ts`, external `/keys` anti-rollback pins, Homelab/GCP Compose + Caddy `260MiB` | Wave 3B-2: preloaded public Node Registry releases, multi-branch node mirroring for all 15 `origin/scape/*` branches |
| **Social, venues & vault** | Private `met`, opt-in 2-hop `discovery` + preview + salted `withdraw`, paginated `venue1:` directories, hybrid ML-KEM-1024 + X25519 AEAD vault (`cipher1:`/`env1:`, `rewrap`, `rekey`), `xpscapes-host-grant@1` | Wave 3D: declarative capability ABI (`voice/rings@1`), hygienic bounded AST macros, optional inferred `.pal` value/unit/timing types |

## Related Documents

- [INDEX.md](../INDEX.md) — full repository map
- [Concept](concept.md) — terms, layers, and mental model
- [Phase 3 Plan](phase3-plan.md) — approved design decisions and Waves 3A–3D
- [Ownership Policy Contract](packages/protocol/policy-change.md) — full `policy-rotate`, `policy-resolve`, and `followPolicy` specification
- [Node README](../apps/node/README.md) & [Deploy Guide](../apps/node/deploy/README.md) — routes, admin recovery, Docker templates, and backups
- [Vault README](../apps/vault/README.md) — local companion security model, publishing handoff, and Tauri desktop shell
- [Rust Conformance Reader](../packages/protocol/conformance/rust/README.md) — standalone offline compatibility checks
