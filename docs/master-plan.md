# XP Scapes Master Plan

**Status: design.** Sections 1 to 7 describe what we will build. Nothing in them exists in the code unless the text says so.

This document is the shared architecture and build plan for XP Scapes. Read [Concept](concept.md) first for the core model, [Design](design.md) for how expressions become controls, and [Workspaces](workspaces.md) for branch and review rules.

This plan separates verified baseline facts from future build work. All implementation stages without fixed dates appear under headings that end in `FUTURE_TASK`.

---

## 1. Goal and Three-Layer Architecture

XP Scapes builds a resilient, decentralized medium for human and human-AI creative works. A person can author, play, study, share, and recompose a work offline or online without depending on any single company, server, domain, or AI provider.

The system splits into three clean layers:

1. **Layer 0 · Signed Statements and Content-Addressed Objects (Domain-Agnostic):** Immutable objects addressed by algorithm-tagged content hashes, signed authorship/release records, key logs, and public provenance statements. Layer 0 works for Scapes, books, audio recordings, notes, prompts, and non-Scape media without needing a Scape player.
2. **Layer 1 · Portable Scape Specification and Conformance:** A language-versioned expression syntax, deterministic evaluation rules, explicit `requires` capabilities (`used` vs. `required`), and a shared conformance test suite stored inside the repository (`y_` accept, `n_` reject, `i_` implementation-defined). Semantics split into three tiers:
   - **Bit-exact:** syntax, content hashing, evaluation rules, exact rational time math, seeded PRNG, pattern-to-event lists, and compiled intermediate graphs.
   - **Tolerance-tested:** rendered audio buffers (sample error + glitch bounds) and visual frames (per-channel and pixel-count fuzzy bounds).
   - **Explicitly implementation-defined:** host sample rate, block size, latency, oscillator band-limiting, GPU precision, and frame pacing.
3. **Layer 2 · Replaceable Players, Cores, and Authoring Tools:** Independent runtimes implementing explicit profiles (`full`, `audio-only`, `headless`, `hardware`), including the browser authoring board, static zero-server viewer, and non-TypeScript/Rust cores. As an optional later step to reduce cross-browser Web Audio divergence (such as `DynamicsCompressorNode` and resampler differences), Layer 2 can later use a single portable DSP core (Rust or Faust) compiled to WebAssembly for browser `AudioWorklet` and native `Wasmtime`.

### Open Recomposition and Authoring Capabilities

Keep the core open to every way people recompose works: branching, content-addressed expressions and assets, plugins, metaprogramming, prompts and ideas, and live performances. Real authoring experiments also identify six shared engine capabilities to grow cleanly on `main`: 3D scene-graph scrubbing, multi-pass/instanced draws, continuous transport seek, audio-clock input, state-transition reducers with session state, and text/speech primitives.

---

## 2. Cryptographic Agility, Post-Quantum Readiness, and Hardware Custody

### Core Invariant · Separate Meaning Pinning from Trust Upgradeability

A Scape branch pins `content/`, `plugins/`, and its declared **language version** and capabilities to an earlier `main` commit (`M1`) so the piece plays as its language version specifies, within conformance tolerances. **Never pin an old player as the trusted shell** (older branches carry unpatched local servers). An older custom harness or plugin runs ONLY inside the opaque-origin sandbox, while the **trusted shell, identity, key logs, signing, publishing, and verification live outside the frozen branch** in the user's current host toolchain and up-to-date outer verifier (`M2`).

- **Never run a verifier from inside a package.** A modern reader verifies envelopes in the current outer verifier first, then passes only verified bytes to the current player (running the release's language version) or to a sandboxed legacy screen.
- **No rebasing required to upgrade crypto.** An author editing an `M1` Scape signs and publishes it with current host tooling and current post-quantum (PQ) keys while leaving the `M1` art untouched. (Slice 3 verifies this directly by publishing **Aurora at its current tip** from a later `main` tool with zero new commits on the Aurora branch.)
- **Project Root ID is NOT a Git commit ID.** Record Git object IDs with their algorithm. A conversion to a different object format changes IDs; an upgrade of Git alone leaves existing IDs intact. Releases bind to our own algorithm-tagged content hashes (Git commit IDs are locators only), and the project root is a **signed project record** that can reference the Git root in both SHA-1 and SHA-256 formats.
- **Early, witnessable PQ archival checkpoints (authors AND readers):** Code and release signatures require long-lived integrity, and an author who disappears cannot re-sign later. Start PQ archival `checkpoint` statements and PQ co-signatures early so both authors and friends/readers can witness Merkle roots of key logs and releases they hold. Readers display three honest verification states: **`verified`**, **`invalid`**, or **`cannot verify`** (failed verification alone cannot prove forgery), and display **freshness separately**.
- **Overlap, anti-downgrade, and local suite policy:** Use fixed suites per statement version with **zero negotiation**. During migrations, carry both old and new signatures for an overlap window and ensure the new verifier release can be verified by the old verifier. Each key log states the sequence number from which a suite becomes mandatory, and every signature covers the full list of suites on its statement so an attacker cannot strip a PQ half. Ship a signed, dated suite-status list in `main` (`accepted`, `accepted-with-checkpoint`, `retired`) that every reader can override locally (no single authority decides for everyone).
- **Hash retirement and separate key envelopes:** When a hash retires, old IDs stay as names linked via signed mappings (dual digests protect only when created before the break). For private encrypted files, store **key envelopes as separate objects** from the encrypted payload so `rewrap` to a future KEM (`HQC`) never changes the ciphertext ID; ship hybrid PQ KEM (`X-Wing`) from day one because rewrapping cannot protect ciphertexts already copied.
- **Honest hardware lag limit:** Shipped FIDO2 security keys sign classically (`Ed25519`/`P-256`) only; vendor post-quantum security-key betas are for testing only, not production. Once classical ECC breaks, hardware *"physical presence"* cannot be cryptographically proven until GA PQC hardware tokens ship—state this limit plainly. Meanwhile, 90-day `met` record renewals naturally migrate the trust graph onto new suites without extra ceremony.

### Threat Model and Proposed Cryptographic Profile

- **Design against these threats:**
  1. **Harvest-Now, Decrypt-Later (HNDL):** Future cryptographically relevant quantum computers threaten classical-only private encryption harvested today.
  2. **Harvest-Now, Forge-and-Repudiate-Later (HNFRL):** Historical classical signatures lack forward secrecy and require PQ archival checkpoints before classical keys can be broken to forge backdated histories.
  3. **AI-accelerated implementation and side-channel attacks:** Automated fuzzing and LLM analysis accelerate discovery of parser-before-verify bugs, canonicalization mismatches, compiler-introduced timing leaks (`KyberSlash`, `Clangover`), hardware EM leaks (`EUCLEAK` on older hardware-token firmware), and fault attacks (`SLasH-DSA`).
  4. **Structured-lattice math concentration:** Relying on a single post-quantum mathematical family creates correlated risk. Keep algorithm agility ready across independent families (structured lattices, stateless hash-based signatures, code-based KEMs, and unstructured LWE) without hardcoding any single scheme.
- **Current symmetric and hash baseline:** Standard 256-bit+ symmetric AEAD and 256/384-bit cryptographic hashes remain sound today; keep all digests algorithm-tagged for clean migration if assumptions change.

### Proposed Algorithm-Agile Suite (For Independent Security Review)

The suite choices below are **proposals for independent security review** before production lock. Every digest, key record, signature envelope, and encrypted header carries an explicit version and algorithm tag.

| Function | Primary (V1) | Upgrade / Backup Path |
| --- | --- | --- |
| **Private Scape / Vault KEM (HNDL)** | **X-Wing (`MLKEM768-X25519`)** or **`ML-KEM-1024 + X25519`** via HPKE (`SHA3-256` combiner) wrapping a **256-bit (32-byte) random CEK** (prefer `ML-KEM-1024` for long-lived archives; never mix PQ and classical-only recipients on one file). | Future `HQC + X25519` / `FrodoKEM` via separate-envelope `rewrap`. |
| **Private Payload AEAD** | **`XChaCha20-Poly1305`** (256-bit key, 192-bit random nonces, 64 KiB STREAM chunks) + **32-byte key-commitment tag** binding header and CEK. | `AES-256-GCM` only where hardware acceleration and strict counter nonces apply. |
| **Content Addressing (Files / Chunks)** | Algorithm-tagged raw file **`sha256:<hex>`** (bridges Git, S3 single-`PutObject`, Blossom, OCI, and browser WebCrypto). | Dual-tagged `sha3-384:<hex>` / `blake3:<hex>` via multihash tags. |
| **Identity Root and KERI Pre-Rotation Digests** | **`SHA-384`** (`sha384:`, native in browser WebCrypto and Node; 192-bit Grover preimage and 128-bit collision even under idealized BHT). | `sha3-384:` via tagged algorithm agility if needed. |
| **Daily Human Signing (2× Hardware Keys)** | Two **FIDO2 hardware keys** enrolled as equal active keys using OpenSSH **`sk-ssh-ed25519@openssh.com`** (and `sk-ecdsa-sha2-nistp256@openssh.com` for Secure Enclave; recommend patched firmware and a FIDO2 PIN set on each key). | Co-sign releases/key-log events from day one using our own versioned PQ suite (`ML-DSA-87` or OpenSSH's hybrid key type, named `ssh-mldsa44-ed25519@openssh.com` in OpenSSH 10.5 and `ssh-mldsa44-ed25519` in 10.6; Internet-Draft). We use this key type as a tool. Our format names each suite with its own identifier and keeps its own test vectors. Rotate active hardware keys when GA PQC tokens ship. |
| **Offline Pre-Rotated Recovery Key Set** | Pre-commit by `SHA3-384` digest inside KERI `icp`/`rot` events to a **set of two independent PQ families**: **`ML-DSA-87`** AND lattice-independent **`SLH-DSA-SHAKE-192f`** (reveal whichever remains unbroken at rotation time). | Survives simultaneous classical ECC and structured-lattice breaks without changing the Person ID. |
| **Historical Archival Integrity** | Periodic **`checkpoint` event** in the key log committing Merkle roots of prior key-log and release hashes, signed by the owner's PQ key and optional PQ witnesses. | Periodic archival renewal (RFC 4998 pattern). |

### Mandatory Cryptographic and Key-Custody Rules

1. **Our own verifier enforces human presence:** OpenSSH `ssh-keygen -Y verify` accepts `sk-*` signatures with `flags=0x00` (no touch, no PIN), lacks `touch-required`/`verify-required` options in `allowed_signers` on stock macOS OpenSSH 10.5p1, and allows local processes with write access to `~/.ssh` key files to strip touch options via `ssh-keygen -p` (from the OpenSSH manual; not tested on a hardware key). Therefore, Git and `ssh-keygen` prove byte integrity only—**never** human presence. Every human-only act (vouch, discovery opt-in, release approval, key rotation) MUST pass our own verifier enforcing: byte-for-byte pinned public key, fixed non-empty app namespace, pinned `application` (`"ssh:"` or `"ssh:xpscapes"`), User Presence (`flags & 0x01`), User Verification (`flags & 0x04` per policy), and monotonic `counter`.
2. **Touch is presence, not consent:** Same-OS-user malware or AI agents can swap bytes before a touch or scrape a terminal PIN. Human signing MUST go through a small dedicated signing UI on an isolated origin (never the player origin) displaying the human-readable statement summary and namespace. Run autonomous agents in a separate OS user, VM, or container without access to `$SSH_AUTH_SOCK`, Keychain, `allowed_signers`, or shell profiles. Validate every supported key custody path against a 17-step same-OS-user agent isolation proof test before release.
3. **Passkeys are device keys, never identity roots:** WebAuthn passkeys are bound to a single web origin/RP ID. They may be enrolled as secondary browser device keys in a Person's key log, never as the root of an identity (avoiding DNS lock-in). Do not rely on WebAuthn PRF for key derivation until cross-device outputs are consistent.
4. **Verify-before-parse and non-malleability:** Every signed envelope uses a tiny fixed binary/framed outer shell wrapping opaque payload bytes. Reject invalid signatures, mismatched namespaces, missing hardware flags, and oversize frames before any Lisp, CBOR, JSON, or media parser runs. Enforce strict RFC 8032 / ZIP-215 Ed25519 verification; when verifying hybrid PQ signatures (such as OpenSSH `ssh-mldsa44-ed25519` used as a tool, or our own versioned suites), require BOTH halves to pass.
5. **Runtime crypto engine split:** Use native `node:crypto` (OpenSSL 3.5+ `ML-KEM`, `ML-DSA`, `SLH-DSA`) on Node 24+ CLI tools. Because no browser ships `ML-DSA` in WebCrypto today (Chrome is developer-testing only; Firefox and WebKit have no position; Node WebCrypto `ML-DSA` is experimental; `@noble/curves` does not implement `ML-DSA`), browser clients MUST use a vetted WASM or JS implementation—preferring formally verified **`libcrux` compiled to WASM** for secret-bearing PQ ops and PQ signature verification (with pure-TS WebCrypto + `@noble/curves` fallback for classical `SSHSIG` verification).
6. **Social recovery without Shamir SSS (post-V1):** Provide `k-of-n` guardian approval with a 1–3 day cancel window after V1, and after a review of the wait period. A device key alone can never cancel a recovery or change the guardians. This uses existing friend keys and moves zero secret shares, avoiding Shamir Secret Sharing's persistent library bug history and lack of share revocation.
7. **Preflight `doctor` tool floors:** Check minimum versions automatically: **Git `>=2.56.1`** (signature parsing fixes), **OpenSSH `>=10.5`** (locked-agent fix and `sk-*`/hybrid PQ support), and **Git LFS `>=3.8.1`** (`CVE-2026-105803` `.lfsconfig` RCE fix whenever LFS is installed).

---

## 3. Git, Signed Releases, Co-Ownership, and Sovereign Mirrors

### One Project, Drafts, and Signed Publication Authority

Each Scape lives on a branch linked to a signed project record (which may reference Git's root commit with explicit hash algorithm tags in SHA-1 and/or SHA-256) and carries an immutable private genesis branch ID (stable from creation before first publish). Record Git object IDs with their algorithm: a conversion to a different object format changes IDs, whereas an upgrade of Git alone leaves existing IDs intact.

- **A working draft ahead of a release is normal editing.** Do not force the working branch tip to equal the published tip.
- **Publication authority belongs to an immutable signed release record** (carriable inside Git or an offline `.scape` package) containing: project ID, stable branch ID, source commit (with hash algorithm), selected manifest digest, prior release ID, sequence number, active ownership policy, and required key-log head(s).
- **Anchoring, policy rollback, fast-forward recovery, and contradiction handling:** Index each release in Git with a fresh immutable release ref and a conditional update of the current-release pointer (`git update-ref` expected old value; `--atomic` where supported; accept both 40-char SHA-1 and 64-char SHA-256 Git object IDs). Keep a private recoverable checkpoint per branch. Every ownership policy record carries a **monotonic policy version number** so an attacker cannot roll back branch policy to an older trusted key set. Accept a successor only when signed by distinct authorized people under the previously accepted policy and chained from the last accepted release. On contradiction, split view, or TUF-style **fast-forward** recovery after key compromise, **stop promotion, preserve both competing tips, keep the last verified release active, and require an explicit resolution record.** A resolution must satisfy the **last accepted ownership policy, including its threshold** (no single-key reset on a `2-of-2` branch), and **name both competing tips**—never auto-merge and never blindly pick the highest counter. Optional static C2SP tile-log checkpoints with witnesses provide split-view detection on static mirrors.
- **Freshness limit and alternatives evaluated:** A single file cannot prove that nothing newer exists; the reader shows the newest release that it has seen and states that freshness is unknown when offline. We evaluated existing release-authority systems: a Git reference state log (`gittuf`, in beta, with a policy-rollback bug fixed in May 2026), in-repo signer policies (`GNU Guix`, `sequoia-git`), TUF, and C2SP static tile logs with witnesses. None is stronger for a reader holding one offline file. We will compare a reference state log directly in Slice 2 before freezing the final format; witnessed static tile logs are the later step against split views (note that tile-log checkpoints require plain Ed25519/ECDSA keys, which FIDO `sk-*` keys do not produce).
- **Key revocation and timestamps:** Signer-chosen commit dates are untrusted. Every statement pins the current `:keylog` head, retains a complete `:previous` chain for counts, and lists explicitly retained historical statements on key revocation. Never delete retired keys from `allowed_signers`; close their validity windows and always load `allowed_signers` from a trusted commit.

### Ownership and Branch Stewardship

- **Solo Scape:** `1-of-1` for edits and publication.
- **Co-owned pair (default):** `1-of-2` for working edits; **`2-of-2` for publication and ownership/policy changes** (with an explicit opt-in switch if co-authors want `1-of-2` publishing).
- **Distinct humans required:** Approvers are counted by verified Person ID after resolving device and delegation chains. A second device of the same person or a software agent CANNOT satisfy the second human approval slot.
- **Existing Scape branches:** Each author owns and approves updates to their own Scape branches. Any Scape may carry an optional `LICENSE` file and release terms field when its author chooses one; the shared repository carries no trunk license until the owner decides at publication time.

### Sovereign Hosting and Mirroring Order

Use one identical package, manifest, and mirror protocol across managed cloud, homelabs, and personal servers.

- **Direct object storage for media:** Store content-addressed media blobs (`sha256:<hex>`) on S3-compatible / R2 / Backblaze B2 / Blossom storage (`CORS: *`, HTTP `Range`, single `PutObject` full-object SHA-256 checksums for blobs `<=5 GB`; never rely on S3 multipart composite SHA-256; never push 30 MB media packs through serverless functions capped at 4.5–20 MiB; do not depend on hosted IPFS gateways).
- **Phased Git hosting rollout:**
  - **Slices 1–3:** Static mirrors (`rclone`-portable), explicit allowlisted signed `.scape` packages (never default to raw Git bundles that can leak deleted private files from parent history), and a rebuildable index.
  - **Slice 4:** Add a real `git push`/`git clone` adapter tested on a real Scape branch (for example, a small container running `git http-backend` with automated off-host mirroring on every push, or an evaluated managed Git store such as Cloudflare Artifacts within its 1 GB/32 MiB limits).
- **Mandatory `pre-receive` auth rule for SSH signed pushes:** Under `gpg.format=ssh`, a hook that checks only `GIT_PUSH_CERT_STATUS=G` and `GIT_PUSH_CERT_NONCE_STATUS=OK` **accepts any stranger's SSH key** (Git leaves `GIT_PUSH_CERT_SIGNER` empty when no principal matches `allowed_signers`). Every server `pre-receive` hook MUST require all three: `STATUS=G`, `NONCE=OK`, AND a non-empty `GIT_PUSH_CERT_SIGNER` authorized for every pushed ref under the branch's trusted policy.

---

## 4. Human Network, Delegated Agents, and 2-Hop Discovery

### Transparent Note on the 2-Hop Discovery Mechanism

The early concept imagined that if you add Friend A and Friend B adds you, Friend A becomes discoverable by Friend B automatically. Three independent round-2 simulations across 20 to 600 synthetic people showed, under their stated assumptions, two hard failure modes of sharing full contact lists:

1. **Privacy collapse:** Even with mutual-only lists and no transitive re-export, at 50–80% opt-in a 5% scraper coalition reconstructs **45.8%–71.2%** of hidden social edges and exposes **73.0%–92.8%** of quiet private non-creators (and **95.5%–99.7%** if transitive).
2. **Infiltration:** Exposing contacts through any online contact raises the share of honest people who accepted a fake from **22.1%** to **93.3%** (one-sided opt-in) or **70.6%** (two-sided opt-in), in a model using acceptance rates from one 2011 field study.

To keep the exact human goal—friends effortlessly finding each other and each other's creative work—without exposing private address books or inviting Sybil infiltration, **works travel two hops, people are introduced one at a time, both sides consent explicitly, and nobody ever exports a full contact list.**

### Eleven Hard Network Rules

1. **Split private `know` from a Work-First "Recommended Creators" Shelf:** Never export the private `know` address book, not even opt-in. Instead, easy 2-hop discovery uses a **Work-First, Double-Consent, Topic-Scoped "Recommended Creators" Shelf** (cap 6–8 creators per topic plus 1 rotating *Newcomer Spotlight*, mixing `know` and `follow` creators so scrapers cannot tell private friendships from public follows, with no transitive re-export). A creator appears only if they opted into `discoverable` AND their friend placed them on that shelf; discoverable creators can exclude named people.
2. **Distinguish `met in person` from `accepted online`:** Show *"shared friend"* social proof ONLY for contacts marked `met in person`. Combining **consent of both sides** AND **`met in person`** drops honest fake acceptance from `93.3%` to `25.0%` and attacker link visibility from `85.2%` to `2.6%` (with consent of both sides alone, the rates stay at `70.6%` and `47.5%`). For online-only contacts, show *"accepted, not met"* and grant zero social proof. Remind users to renew weak-tie bridge records first before 90-day expiry so bridges do not silently lapse.
3. **Delegated, non-vouching AI agent keys:** Agents sign with distinct delegated keys displayed as *"an agent, for \<Person\>"*. An agent key can **never** vouch, pass on, turn discovery on, or expand recipient sets (an agent may only turn discovery *off*). Readers count and cap slots by the **authorizing human Person ID** AND by route independently before display.
4. **Clear, non-coercive consent UX:** Private by default. Prompt opt-in at natural moments (a meeting, a first publish) rather than hiding it in settings. Show real names from the person's own contacts as an audience preview, two equal neutral buttons with nothing pre-selected, and a plain explanation of residual pass-on attribution leakage (plus an option for unattributed direct-link shares). Turning discovery off clearly explains what stops and what stays.
5. **Fair per-introducer round-robin rotation:** Never popularity-sort or hub-sort inside a friend's introduction slot; rotate fairly by freshness so hubs do not starve newcomers.
6. **Transport-layer pull caps and burst collapsing:** Enforce per-peer pull budgets (max manifests and bytes per window plus burst circuit breakers) at the **sync/fetch layer**, not only in the UI—preventing 10×–100× bandwidth DoS under compromised human keys. Collapse rapid posts from one author into a single grouped stack in `Following` with a burst warning and one-click mute.
7. **Local subjective filtering—no global scores, no detector gates:** Compute all ranking and muting locally on the reader's device. Ship zero global social-credit scores, zero public like/dislike totals, and zero automated dislike broadcasts. Treat AI provenance declarations (*"made with tool X, edited by hand"*) and AI detectors strictly as hints, never gates.
8. **Time-decaying attenuation and key-rotation recovery:** Local silent attenuation uses a decaying weight half-life (unless the reader chose explicit Mute/Block) so a temporarily compromised bridge friend is not permanently shadow-muted after recovering. When a friend rotates a compromised key, surface a local 1-click *"Friend secured their key — restore recommendations?"* prompt.
9. **Hardened *"Tell Bob"* abuse warnings:** Strictly 1-to-1 mutual `know` contacts only (drop non-mutuals), strictly human-decided (zero automated throttling, revocation, or aggregate warning counters), rate-limited, and backed by a concrete signed abuse artifact (burst flood, impersonation, malware). Separate *"Not my taste"* cleanly from *"Account looks hacked/spamming"* so hostile brigades cannot silence experimental artists.
10. **Moderated Cross-Cluster Venues, Guest Exchanges, and Blind Newcomer Slots:** Sparse social bridges alone cannot carry debut art across clustered echo chambers under bounded human attention. Support independent moderated venues with submission rate limits, a **Cross-Venue Guest Exchange (`guestPicks`)** where venues optionally trade 1–2 labeled weekly picks across scenes, **one blind open showcase slot** per reader per period (maker name hidden until opened), zero-cost first introductions for unconnected newcomers, and welcome nudges.
11. **Empirical 10-Metric Small-Group Trial:** Because no controlled trial exists for small decentralized friend graphs (<100 people), tune introducer budgets, decay half-lives, and newcomer slots during Slices 3–4 using 10 measured metrics: per-introducer flag rate/latency, seeded attack-edge reach, reach Gini, newcomer non-introducer reach/latency, mute hop distance, weekly moderation load, inter-reader top-item disagreement, monthly audit of false hides, visibility flip rate, and within-person A/B comparison (`no score` vs. `local budget`).

---

## 5. Ideas, Provenance, Dependencies, and Local AI Interoperability

- **Public statements beside content, zero private leakage:** Store public signed provenance, prompt trails, critiques, and links to non-Scape works (books, films, essays) in `statements/` beside `content/`. Keep private journals, chats, and drafts strictly out of public releases with zero pointers or hashes from public releases to private chats. When a manifest references a private encrypted object, reference it ONLY by its **ciphertext hash** under a per-scope AEAD key; salt credential-ID hashes in withdrawal logs.
- **Offline-first expression dependencies:** A release can play offline with its required files and a compatible player. Optional `@static` and `@dynamic` upstream references let an author receive an explicit *"Update available — audition diff?"* prompt without silent mutation.
- **Canonical statement encoding (dual-hash pattern):** Never use raw Lisp text as a signed protocol envelope (unescaped quotes allow statement injection). Pair raw-file `sha256:<hex>` digests in signed manifests with a deterministic canonical format selected via a two-way TypeScript-vs-Rust bake-off across all 769 `.pal` entries from the 15 Scape branches plus adversarial vectors (**Typed Canonical S-Expressions** using RFC 9804 framing vs. **Deterministic CBOR** per RFC 8949).
- **Executable Idea -> Test -> Multi-Implementation loops and local LLMs:** Treat ideas and tests as first-class addressable statements that multiple independent implementations can satisfy. Export the harness's typed expression grammar/vocabulary schema so local sovereign 7B–13B LLMs can generate valid Scape expressions via **constrained decoding** without cloud API lock-in.

---

## 6. Security, Sandboxing, and Static Playback Boundaries

1. **Four-class Scape file inventory:** Replace coarse piece/shared path matching with an explicit 4-class inventory classifying every file as `entry`, `media`, `author`, or `program`. Any Scape carrying executable JS/HTML/screen code (`program`) is explicitly flagged before opening or publishing.
2. **Opaque-origin iframe wall for all foreign programs:** Run every foreign `program` file—including from friends—inside an opaque-origin sandboxed iframe by default, with zero ambient access to player origin, signing keys, or local editing routes.
3. **Local dev-server hardening:** Reject requests with a different or `null` `Origin`, require the matching server `Origin` for edits (`PUT`, `PATCH`, `DELETE`), allow same-origin reads and local tools that omit `Origin`, and serve `/live/file/*` responses with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`. This is a browser boundary, not LAN authentication. (Land Slice 1 `A1` and `A2` before pushing this plan to any public remote, unless the owner explicitly approves otherwise.)
4. **Zero-server static playback and clean sessions:** Extract a six-operation `ContentSource` interface (`all`, `events`, `keep`, `create`, `set`, `remove`) with dev-server and in-memory/static implementations. Route playback-driven writes (such as `journey` scene/palette transitions) into a session overlay layer so playback never dirties Git; in read-only viewer mode, all interactive controls write to the session overlay only.
5. **Declared media types and fault-tolerant cold loads:** Declare media kinds and MIME types in the manifest and `ContentSource` rather than inferring them from URL filename extensions (enabling `<base>/<sha256>` and `Blob` URLs). Replace missing images/audio with safe placeholder textures/silence so cold loads never black-screen.
6. **Parser, evaluator, and 3D mesh DoS limits:** Version the Lisp language (`lang 1` preserves legacy parsing; `lang 2` adds scientific notation, string escapes, and exact round-trip printing). Add DAG memoization and per-entry/per-frame step and node budgets in `evalNumber` and `compile` to block exponential DAG blowups. Add GLB node-cycle detection and enforce vertex/byte limits before allocating buffers in `mesh-files.ts`.

---

## 7. Thirteen End-to-End Verification Tests

No slice or milestone is complete until its target tests pass reproducibly on real repository content.

| # | Test | Pass Condition |
| --- | --- | --- |
| **1** | **Offline Branch Restore** | Reconstruct real Scapes offline (`PATH=""`), verifying exact expression differences and zero leakage of private notes. |
| **2** | **Signed Release Authority & Split-View** | Verify 14+ Q3 cases: draft ahead of release passes; contradiction halts promotion and keeps last verified release; 2 devices of 1 person and human+agent fail `2-of-2`; split views surface both tips. |
| **3** | **Explicit Allowlisted Export** | Packaging excludes deleted/unlisted private history (unlike raw Git bundles) and detects 1-byte tamper. |
| **4** | **Discovery, Delegation & Privacy Bounds** | 1,000 delegated drafts from 1 human fill at most 1 slot (0 without approval); `know` never exports; Work-First Shelf holds 0% private non-creator leak; `met in person` bounds infiltration; hardened *Tell Bob* defeats 50-account brigade. |
| **5** | **Cross-Language Determinism** | Independent TypeScript and Rust/native evaluators agree within tight tolerances across numeric, rational-time, and invalid-input vectors. |
| **6** | **Public Idea Trail & Non-Scape Media** | Reconstruct a signed public idea trail offline, detect omitted statements, link a non-Scape book without a player, and keep private journals out. |
| **7** | **Executable Sandbox & Dev-Server Wall** | 4-class inventory flags all program-bearing Scape branches; foreign programs run in opaque-origin iframes; cross-port localhost requests get `403`; `.svg` file responses carry `nosniff` + sandbox CSP. |
| **8** | **Zero-Server Static Viewer & Clean Session** | Aurora plays from an in-memory/static source with zero `/live` requests; playing a `journey` leaves `git status` clean; extensionless media URLs load by declared MIME type; missing images show placeholders. |
| **9** | **Private Ciphertext-Hash CAS & HNDL Vault** | Private manifests reference private blobs by ciphertext hash only; X-Wing + 256-bit CEK + `XChaCha20-Poly1305` + key-commitment tag encrypts/decrypts and supports `rewrap` via separate key-envelope objects without changing ciphertext IDs. |
| **10** | **Idea -> Test -> Multi-Impl & Local Constrained LLM** | Typed grammar schema drives a local constrained-decoding model to emit compiling Scape entries that pass shared tests. |
| **11** | **Hardware Key Custody, PQ Bridge & Old-Branch Publish** | Real FIDO2 hardware key `sk-ssh-ed25519` + WebCrypto verifier passes UP/UV/counter checks, rejects `flags=0x00`, passes 17-step same-OS-user agent isolation proof, rotates via pre-committed offline PQ key set + witnessable PQ checkpoint, and publishes **Aurora at its current tip** from a later `main` tool with zero new commits on the Aurora branch. |
| **12** | **Context-Complete Resolver & DoS Budgets** | `band/pad` evaluated in two different keys produces two distinct closures; 2 KB exponential DAG faults in `<10 ms`; cyclic/oversized GLB faults before large allocation. |
| **13** | **Sovereign Mirror, Accountless Git Push & Recovery Drills** | Hardened `pre-receive` rejects unsigned and unknown-key SSH pushes while accepting authorized Ed25519 and hybrid PQ pushes; Space/Model swap, kill-primary mirror, lost-laptop, and move-server drills pass. |

---

## 8. Execution Plan — FUTURE_TASK

Execution runs in four sequential slices using one Git worktree per writer (`pnpm work:new`), cross-review via `git xp` in Docker, and full `pnpm work:check --all` verification (`format:check`, `typecheck`, `lint`, `test`, `build`, workspace tests, and site checks) before any commit lands on `main`.

### Mandatory Owner Approval Gates and Repo Rules

- **Always ask the owner first** before any remote `git push`, cloud storage setup, DNS change, deployment, or spend.
- **Never modify `roots/`:** Leave `roots/` unchanged per repository rules; clean-room reuse of sound ideas or algorithms into `harness/` or `scripts/` is allowed (do not reuse broken `hyper-fs`/`hyper-ts` crypto or storage code).
- **Failing-first tests:** Write the failing test for every work item before implementing the fix.

### Slice 1 · Security, Static Runtime, DoS Limits, and Inventory (Zero-Collision Parallel Split)

Five non-overlapping file groups run concurrently in separate worktrees:

- **Group A · Server Hardening and Static Runtime (Worktree 1):**
  - `A1` + `A2`: Set `cors: false` in `harness/vite.config.ts`; in `harness/live-server.ts` reject a different or `null` `Origin`, require the matching server `Origin` for edits, allow same-origin reads and local tools that omit `Origin` (browser boundary, not LAN auth), and add `nosniff` + `Content-Security-Policy: sandbox` on `/live/file/*`.
  - `A3`: Extract the 6-operation `ContentSource` abstraction in `harness/src/live/env.ts` with dev-server and in-memory implementations across `control/main.ts`, `output/main.ts`, and `remote/main.ts`.
  - `A4`: Route `journey` playback writes (`look/change`, `scene`, `look/palette`) into the session overlay layer so playback leaves `git status` clean; keep manual edits writing to the piece in editor mode and to the session layer in viewer mode.
  - `A5`: Replace URL-extension regex guessing with declared media kinds/MIME types across `harness/src/live/env.ts`, `harness/live-server.ts`, `harness/content.ts`, `samples.ts`, `images.ts`, `models.ts`, and `videos.ts`.
- **Groups B and C · Parser, Eval Budgets, and Mesh Safety (Worktree 2):**
  - `B1`: Add versioned language support in `harness/src/lisp/parse.ts` (`parse(source, { language = 1 })`: `lang 1` legacy compatibility; `lang 2` scientific notation, string escapes, exact round-trip printer) with full corpus round-trip tests. A Scape declares language 2 via an optional `:language 2` entry in `scape.pal` (wired in Slice 2 to avoid touching `harness/content.ts` concurrently with Group A; Scapes without it default to language 1).
  - `B2`: Add DAG memoization and per-entry/per-frame step and node budgets in `harness/src/lisp/eval.ts` and `harness/src/lisp/compile.ts` so a 2 KB exponential chain faults cleanly in `<10 ms`.
  - `B3`: Add safe missing-media placeholders in `harness/src/lisp/compile.ts` so cold loads never black-screen.
  - `C1`: Add GLB node-cycle detection and enforce vertex/byte caps before buffer allocation in `harness/src/visual/mesh-files.ts` and `mesh-files.test.ts`.
- **Groups D, E, and Integration · Inventory, Corpus Vectors, and Integration (Worktree 3):**
  - `D1`: Implement the 4-class file inventory (`entry`, `media`, `author`, `program`) across `scripts/work.mjs` and `harness/tools/scape.ts` with tests flagging all program-bearing Scape branches.
  - `E1`: Export deterministic test vectors covering all 769 `.pal` entries across all 15 Scape branches plus adversarial edge cases for the Slice 2 encoder bake-off.
  - **Integration:** Cross-review Groups A, B, and C in Docker, run `pnpm work:check --all`, and merge cleanly onto `main`.

### Slice 2 · Context-Complete Resolver, Contracts, and Encoder Bake-Off

- Unify `eval`, `compile`, `inspect`, and closure extraction behind one context-complete resolver capturing all implicit ambient state (`key`, `scale`, `tempo`, `swing`, `slot`, `look/*`, `palette/*`, `level/*`, `mute/*`, `voice/*`, `SIGNALS`); pass the failing-first test that `band/pad` in two keys produces two distinct closures.
- Define versioned `requires` capability contracts and player profiles (`full`, `audio-only`, `headless`, `hardware`) plus the repo-hosted conformance suite (`y_`, `n_`, `i_`).
- Run the TypeScript-vs-Rust canonical encoder bake-off across all 769 corpus entries + adversarial float/Unicode/escape vectors comparing **Typed Canonical S-Expressions (RFC 9804 framing)** vs. **Deterministic CBOR (RFC 8949)**, and freeze the Layer 0 statement envelope format.

### Slice 3 · Identity, Hardware Custody, PQ Vaults, Packaging, and Read-Only Browser Viewer

- Implement KERI pre-rotated key logs (`SHA3-384` root and next-key-set commitments), `doctor` tool-version checks, strict WebCrypto + CLI `SSHSIG` verifiers (`sk-ssh-ed25519`, `sk-ecdsa-sha2-nistp256`, plus our own versioned PQ suites alongside OpenSSH's hybrid key tool requiring both halves), PQ archival `checkpoint` events, and X-Wing / `ML-KEM-1024` + 256-bit CEK + `XChaCha20-Poly1305` private vaults with separate-envelope `rewrap`.
- Run live enrollment with the owner's two FIDO2 hardware keys (verifying firmware, FIDO2 PIN, touch + UV flags, counter progression, and offline PQ rotation key-set commitment) and pass the 17-step same-OS-user agent isolation proof on an isolated signer origin.
- Build the explicit allowlisted `.scape` package reader/writer with bundled `statements/`, the opaque-origin iframe sandbox for `program` files, and the read-only zero-server browser viewer.
- Pass end-to-end tests on **Aurora**, **Inhale**, **The Last Broadcast**, and a **non-Scape book**, running two-person verification with a second independent tester.

### Slice 4 · Author Rollout, Sovereign Mirrors, Accountless Git Push, Local LLMs, and Drills

- Roll out clean upgrades to existing Scape branches only with each branch author's explicit approval.
- Stand up two replaceable static mirrors (`rclone`-portable) plus a real `git push`/`git clone` adapter with hardened `pre-receive` verification (`STATUS=G`, `NONCE=OK`, non-empty authorized `GIT_PUSH_CERT_SIGNER`), tested with **Horse Dream** (only after explicit owner sign-off for any external host, DNS, or spend).
- Run Space and Model provider-swap tests, including exporting the typed grammar schema for local constrained-decoding LLMs.
- Run the 10-metric small-group discovery trial (Work-First Shelf, `met in person` badges, hardened *Tell Bob*, Cross-Venue Guest Exchanges) and execute kill-primary mirror, lost-laptop, and move-server recovery drills.

---

## 9. Deferred Past V1 and Explicit Non-Goals — FUTURE_TASK

- **Minors policy and safety UX:** Deferred past V1 for dedicated legal review. V1 ships zero public or signed minor indicators.
- **Core repository licensing:** Deferred until publication time at the owner's sole discretion. Individual Scapes may include a `LICENSE` file like any Git repository.
- **LAN remote hardening (`--host` mode):** Add an explicit pairing token before encouraging untrusted LAN edits.
- **Mobile hardware signing and GA PQC tokens:** Add a phone remote signer (or NFC CTAP bridge) and rotate active keys to GA PQC hardware tokens when shipping.
- **Explicit non-goals:** No in-protocol payments (not Crypto 2.0), no global social-credit or public downvote scores, no hosted IPFS dependency, and no Shamir Secret Sharing recovery.
