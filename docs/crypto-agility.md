# Post-quantum crypto-agility, protocol upgrades, and legacy Scape branches

This report answers two owner questions from the XP Scapes master plan (`TASK-1053`):

1. What cryptographic risks exist in 2026 from quantum computing, mathematics, and AI?
2. Can XP Scapes switch cryptographic protocols cleanly because clients share a root, and what happens to a Scape built on an earlier `main` commit?

Every code claim in this report cites the shipped `main` branch at commit `4a05ffe` (18 December 2026).

---

## 1. Threat matrix (2026 math, AI, and quantum)

Cryptographic risks split into four distinct threat classes. Each threat class requires a different engineering defense.

| Threat class | Target property | Timeline | Root cause | Primary defense in XP Scapes |
| --- | --- | --- | --- | --- |
| Harvest-Now, Decrypt-Later (HNDL) | Confidentiality of private files and messages | Active today | Adversaries record encrypted blobs now and decrypt them when a cryptographically relevant quantum computer (CRQC) arrives. | Hybrid `ML-KEM-1024 + X25519` vault encryption (`hybrid-mlkem1024-x25519@1`) with 256-bit ChaCha20-Poly1305 keys. |
| Real-time forgery and Harvest-Now, Forge-and-Repudiate-Later (HNFRL) | Authenticity and integrity of releases, identities, and histories | Before 2030 deprecation and 2035 disallowance (NIST IR 8547) | Shor's algorithm recovers Ed25519 and P-256 private keys from public keys. Digital signatures have no forward secrecy. | Multi-suite signatures (`sk-*` + PQ), post-quantum key-log pre-commitments (`sha384:`), and early PQ archival Merkle checkpoints. |
| AI-assisted implementation, parser, and side-channel attacks | Verifier soundness and key secrecy | Active today (highest near-term risk) | LLMs, fuzzers, and symbolic tools find parser-before-verify bugs, canonicalization differentials, polyglots, and timing leaks faster than math breaks occur. | Strict verify-before-parse, canonical `csexp1` encoding, explicit byte caps, independent Rust conformance verifier, and hardware key isolation. |
| Hash collisions and structured-lattice concentration | Content integrity and single-family PQ resilience | SHA-1 broken today; lattice risk is low but correlated | Chosen-prefix SHA-1 collisions exist today. Both `ML-KEM` and `ML-DSA` rely on Module-LWE and Module-SIS lattices. | Algorithm-tagged SHA-256 content IDs (`sha256:`, `tree1:`, `stmt1:`), SHA-384 pre-commitments, and planned hash-based `SLH-DSA` fallback. |

### 1.1 Harvest-Now, Decrypt-Later (confidentiality)

An adversary can copy ciphertext from any public node today and store it for ten years. Once a CRQC runs Shor's algorithm against classical X25519 or RSA, that adversary decrypts every classical-only file ever harvested. Waiting until quantum computers mature is too late for confidential data.

XP Scapes already eliminates HNDL for private vaults by encrypting with hybrid `ML-KEM-1024 + X25519` from day one.

### 1.2 Real-time forgery and HNFRL (authenticity and integrity)

A future CRQC cannot change a hash digest, but it can forge a classical Ed25519 or P-256 signature once it extracts a private key from a public key. This creates two distinct forgery risks:

1. **Real-time forgery:** Once a CRQC breaks ECC in real time, an attacker can forge new releases, new key-log rotations, new `vault-key` bindings, and new node challenges.
2. **Retroactive forgery (HNFRL):** Even if a creator stops using Ed25519 in 2029, an attacker in 2033 can extract the 2026 Ed25519 key and forge a backdated release or competing history.

Preventing HNFRL requires post-quantum archival checkpoints recorded before classical keys break.

### 1.3 AI-assisted implementation and parser attacks ("weird machines")

AI has not broken `SHA-256`, `SHA-384`, `ChaCha20`, `AES-256`, `Ed25519`, `ML-KEM`, or `ML-DSA`. Instead, AI accelerates finding implementation bugs:

- **Parser-before-verify bugs ("weird machines"):** If a client parses JSON, Lisp, CBOR, or media before it verifies a signature, an attacker crafts malicious bytes to trigger memory bugs or parser differentials.
- **Canonicalization and polyglot attacks:** If two implementations decode one byte stream differently (for example, Unicode NFD vs. NFC, duplicate map keys, or `-0.0` vs. `+0.0`), one verifier accepts what another rejects.
- **Side-channel and compiler leaks:** Automated analysis finds timing leaks (`KyberSlash`, `Clangover`), hardware EM leaks (`EUCLEAK` on pre-5.7 YubiKeys), and fault attacks (`SLasH-DSA`).

### 1.4 Hash collision risks (Git SHA-1 vs. SHA-256)

SHA-1 chosen-prefix collisions are practical today. Git repositories that use SHA-1 object IDs cannot treat a Git commit hash as a standalone integrity proof.

XP Scapes treats Git commit IDs as locators only, never as the root of trust (`packages/protocol/src/modules/release/_domain/release.ts:18-19`). Signed releases bind package files with SHA-256 manifests (`sha256:`) and support whole-tree SHA-256 digests (`tree1:`).

---

## 2. What XP Scapes already protects today (verified from code)

This table lists every cryptographic primitive verified in the shipped repository on `main` (`4a05ffe`).

| Layer | Shipped primitive and parameters | Exact source code location | Security posture today |
| --- | --- | --- | --- |
| Private vault KEM | Hybrid `ML-KEM-1024 + X25519` (`hybrid-mlkem1024-x25519@1`) with `SHA3-256` domain-separated combiner (`xpscapes:hybrid-kem:v1\0`) binding PQ shared secret, X25519 shared secret, PQ ciphertext, ephemeral X25519 SPKI, and recipient X25519 SPKI. | `packages/protocol/src/modules/vault/_services/vault.ts:48, 93-137, 250-280, 352-362` | Strong HNDL protection. IND-CCA secure if either `ML-KEM-1024` or `X25519` holds. |
| Private vault payload AEAD | Random 256-bit (32-byte) CEK, 64 KiB STREAM chunks, `ChaCha20-Poly1305` (16-byte tag), 32-byte random salt, 12-byte chunk nonces from `HKDF-SHA-256`, AAD binding magic `XPV1` + chunk index + final flag, and explicit 32-byte `SHA-256` key-commitment tag (`xpscapes:vault-commit:v1\0`). | `packages/protocol/src/modules/vault/_services/vault.ts:78-79, 139-248, 377-403` | 128-bit post-quantum symmetric margin under Grover's algorithm. Blocks multi-recipient key-mismatch attacks. |
| Vault ciphertext and envelope split | Separate `cipher1:<sha256>` blob and `env1:<sha256>` canonical record (`vault-envelope@1` + `stanza@1`). `rewrapVaultEnvelope` updates recipients without changing `cipher1:`. | `packages/protocol/src/modules/vault/_services/vault.ts:282-304, 409-417` | Enables KEM algorithm migration without re-encrypting large ciphertext blobs. |
| Local vault keystore | `ChaCha20-Poly1305` AEAD encrypting `keystore.v1.json`, wrapped under at least two independent passphrases (`primary` and `recovery`) with `scrypt` (`N=16384, r=8, p=1`, 16-byte salt, 32-byte master key). | `apps/vault/src/modules/vault/_domain/keystore.ts:4-11, 75-115, 174-224` | Separates primary and recovery wraps. Default `N=16384` needs raising (see Section 3.4). |
| Signature suites (`SSHSIG`) | Shared SSH verifier supporting 4 suites: `ssh-ed25519`, `sk-ssh-ed25519@openssh.com`, `sk-ecdsa-sha2-nistp256@openssh.com`, and `ssh-mldsa44-ed25519` (the name of OpenSSH 10.6 and later; the OpenSSH 10.5 name `ssh-mldsa44-ed25519@openssh.com` is refused, so each key has one line). Enforces `sha512` hash only, `ssh:xpscapes` application, hardware `UP` (`0x01`) + `UV` (`0x04`) flags, optional `counterAbove`, and BOTH halves of hybrid `ML-DSA-44 + Ed25519` (`1312+32` key bytes, `2420+64` sig bytes). | `packages/protocol/src/modules/identity/_domain/sshsig.ts` | Blocks hardware flag bypasses and hybrid stripping. The site includes an offline verifier for browsers that lack native ML-DSA-44 (see Section 3.5). |
| Key logs and recovery | Immutable person ID `keylog1:<domain-sha256>` of genesis entry 0 (`MAX_LOG_ENTRIES = 128`). Pre-commits next recovery keys as `sha384:<96 hex>`. Enforces strict device vs. recovery key separation, `retain` + `keptChains` on device removal, and Rule L1 fork isolation. | `packages/protocol/src/modules/identity/_domain/keylog.ts:50-52, 71-73, 147-256, 347-441` | Permanent identity survives device loss and key algorithm upgrades. `sha384:` pre-commitments resist quantum preimage attacks (192-bit Grover margin). |
| Releases and policy walk | Canonical `v: 1` release records (`MAX_RELEASE_BYTES = 64 KiB`, `MAX_RELEASE_SIGNATURES = 64`), strict verify-before-parse (`release.ts:458-524`), multi-suite enforcement (`head.entry.suites` union `policy.requiredSuites`, `release.ts:681-689`), one-way floors (`requireAttested`, `requireSourceTree`, `forbidGuardians` in `policy.ts:156-163`), and pure `followPolicy` walk (`policy-rotate`, `policy-resolve`, `slot1:`, Rule L2, Rule (c), `CONTESTED`, `staleCheckpoint`). | `packages/protocol/src/modules/release/_domain/policy.ts`, `release.ts`, `rotation.ts` | Prevents suite stripping, policy rollback, and silent split-view takeover. |
| Canonical encoding (`csexp1`) | Typed Canonical S-Expressions (RFC 9804 framing + 1-byte type tags), depth cap `256`, byte cap `16 MiB`, UTF-8 byte-order key sorting, ill-formed surrogate rejection, NFC Unicode enforcement, safe integers only, and round-trip canonicality verification on decode. | `packages/protocol/src/modules/canonical/_domain/canonical.ts:1-297`; `packages/protocol/src/modules/release/_domain/record.ts:16-64` | Eliminates parser polyglots, key-order ambiguity, and JSON/Lisp injection. |
| Domain-separated IDs | `domainSha256` prefixes `xpscapes:keylog1\0`, `xpscapes:stmt1\0`, and `xpscapes:nodekey1\0` before SHA-256. Package manifests use raw `sha256:` over canonical sorted file lists. | `packages/protocol/src/modules/canonical/_domain/canonical.ts:290-304`; `record.ts:62-64`; `apps/node/src/modules/operator/_domain/node-identity.ts:70-73` | Prevents cross-type hash confusion between files, statements, key logs, and node keys. |
| Archival Merkle checkpoints | RFC 6962 SHA-256 Merkle trees (`0x00` leaf, `0x01` node) with `merkleRoot`, `inclusionProof`, `verifyInclusion`, and `verifyCheckpoint`. | `packages/protocol/src/modules/release/_domain/checkpoint.ts:51-199` | Core Merkle math ships today; signature verifier needs hardening (see Section 3.6). |
| Hardened signed Git pushes | `pre-receive` hook requires `GIT_PUSH_CERT_STATUS=G`, `GIT_PUSH_CERT_NONCE_STATUS=OK`, non-empty `GIT_PUSH_CERT_SIGNER`, and per-ref authorization from `xpscapes-owners` (synced to active TOP-step owners). | `apps/node/service.mjs:22-48`; `apps/node/src/modules/repos/_services/repos-service.ts:82-146` | Blocks the Git unknown-key SSH push bypass. |
| Independent Rust conformance reader | Zero-crate (`std` only) Rust verifier checking `csexp1`, SHA-256/384/512, Ed25519, P-256, `SSHSIG`, `closure2:`, `release`, `keptChains`, and `followPolicy` against shared JSON test vectors. | `packages/protocol/conformance/rust/src/sshsig.rs`, `release_policy.rs`, `rotation.rs`, `README.md` | Cross-checks TypeScript logic offline. Currently returns `Unsupported` for the ML-DSA-44 half (`sshsig.rs:431-433`). |

### Important code-reality note on policy flags

Shipped `OwnerPolicy` (`packages/protocol/src/modules/release/_domain/policy.ts:12-28`) does not use a boolean `requireHybrid` flag or a policy-level `requireHardware` flag. Instead:

- `OwnerPolicy` uses `requiredSuites?: readonly string[]` (up to `MAX_POLICY_SUITES = 4` sorted suite names from `KEY_TYPES`) plus `requireAttested?: boolean`, `requireSourceTree?: boolean`, and `forbidGuardians?: boolean`.
- `NodeConfig` (`apps/node/src/lib/config.ts:18, 83`) enforces `requireHardware` (default `true` unless `XPS_NODE_ALLOW_SOFTWARE_KEYS=1`) by checking `head.entry.suites.some((s) => s.startsWith('sk-'))` (`apps/node/src/modules/identities/_domain/identity.ts:80-84`).

Using `requiredSuites` instead of a binary `requireHybrid` boolean makes protocol upgrades much cleaner. A branch can move from `ssh-mldsa44-ed25519` to `ml-dsa-65` or `slh-dsa-shake-192s` without changing the policy schema.

---

## 3. Remaining cryptographic gaps and transition risks

Code inspection reveals seven concrete gaps that XP Scapes must close across Waves 3B, 3C, and 3D.

### 3.1 Git SHA-1 defaults vs. `tree1:` source-tree protection

- **Where SHA-1 still exists:** The XP Scapes repository itself uses SHA-1 (`git rev-parse --show-object-format` returns `sha1`). `xpscapes new` runs `git init -q -b main` (`tooling/cli/src/modules/scape/new.ts:60`), and `apps/node/service.mjs:57` runs `git init --bare --quiet --initial-branch=main`. Both default to SHA-1.
- **What already supports SHA-256 Git:** `release.ts:49, 164-169` validates both `commit.algorithm: 'sha1'` (40 hex chars) and `'sha256'` (64 hex chars). `source.ts:87-90` detects `git rev-parse --show-object-format`. `ReleasesService.verifyCommitReachable` (`apps/node/src/modules/releases/_services/releases-service.ts:290-299`) verifies `extensions.objectformat` on bare repos. Dumb-HTTP mirrors (`apps/node/src/modules/git/_services/git-http.ts:13`, `service.mjs:177`) accept both 40-hex and 64-hex object and pack paths.
- **How `tree1:` neutralizes Git SHA-1 collisions:** Even if an attacker builds a SHA-1 collision inside a legacy Git repository, they cannot alter the signed SHA-256 package `manifest` (`package.ts:100-108`) or the signed `sourceTree` (`tree1:<64 hex>`, `release.ts:67, 658-663`). Step 4 `tree1:` hashes canonical `(path, mode, sha256(blob), size)` tuples with `domainSha256('xpscapes:tree1', bytes)` and omits Git object IDs. A SHA-1 repository and a SHA-256 repository with identical files produce the exact same `tree1:` ID.
- **Shipped Step 4 status:** `tree1:` whole-tree SHA-256 digests (`@xpscapes/protocol/tree`, `tree-git`, `tree-folder`), CLI `sign`/`verify --source`, Node `readBareRepository` enforcement, Vault 1-click publish, offline browser tar verification, and Rust conformance shipped on `main` (`8154d51`).

### 3.2 Classical-only Ed25519/ECDSA sites and single-signer lock-in

Code inspection shows four places where classical-only signatures still sit without PQ co-signing:

1. **Single-signer human statements (`vault-key`, `node-operator`, `host-grant`, `repo-create`, `repo-branch`, `venue`, `met`, `discovery`, `delegate`, `withdraw`):**
   - On releases (`release.ts:681-689`) and `policy-rotate` joins (`rotation.ts:422-449`), a signer signs with every suite in `head.entry.suites` union `policy.requiredSuites`.
   - On all other signed records, the wire format carries only ONE `signer: { key, keylog, signature }`. Worse, `records.ts:118-122`, `apps/node/src/modules/identities/_domain/identity.ts:87-97` (`assertHumanHardwareDevice`), and `apps/vault/src/modules/vault/_domain/key-binding.ts:116-119` reject any non-`sk-*` key whenever the key-log head contains an `sk-*` hardware key.
   - **Impact:** A user who enrolls both a FIDO2 YubiKey and a hybrid PQ key **cannot** attach a PQ signature to `vault-key` binding cards, `node-operator` records, `host-grant` records, `repo-create`, `venue` issues, or `met`/`discovery` records. Once classical ECC breaks in real time, an active attacker could forge a `vault-key` card to substitute an attacker's `ML-KEM-1024` public key.
2. **Key-log rotation entries (`keylog.ts:194-210`):**
   - A `v: 1` rotation entry reveals one recovery key (`reveal: string`). Only that key authorizes the rotation. Each device key that the entry adds also signs it, as a proof that the person holds it (`signers = [entry.reveal, ...added devices]`).
   - **Impact:** Today a person must pick either a classical FIDO2 hardware recovery key (`sk-*`, proves touch, classical ECC only) OR a software hybrid PQ recovery key (`ssh-mldsa44-ed25519`, resists quantum forgery, no hardware element). They cannot require BOTH on one rotation entry until `keylog` `v: 2` supports `reveals: string[]`.
3. **Node identity keys (`nodekey1:`):**
   - `apps/node/src/modules/operator/_domain/node-identity.ts:76, 92, 160` hardcodes Ed25519 for `node-key.pem` and `xpscapes-node-challenge@1`.
   - **Impact:** Low risk today because `nodeKey` proves only live endpoint possession, never content authenticity (clients verify manifests, `closure2:`, and owner releases locally). Before real-time ECC forgery arrives, `nodekey2:` must add hybrid PQ challenge signing to stop endpoint spoofing.
4. **FIDO2 hardware lag (YubiKey 5C NFC):**
   - Shipped FIDO2 security keys sign only classical `sk-ssh-ed25519@openssh.com` and `sk-ecdsa-sha2-nistp256@openssh.com`.
   - Pairing a FIDO2 hardware key with a software PQ key via `head.entry.suites` and `policy.requiredSuites` is a split defense: the FIDO2 key proves human touch against today's malware, while the PQ key protects against future quantum forgery. Neither single key does both today.
   - **Honest limit:** Once classical ECC breaks in real time, a classical-only FIDO2 token can no longer prove physical presence cryptographically until production PQ hardware tokens ship. State this limit plainly to users.

### 3.3 Lattice concentration and lack of `SLH-DSA` backup

Both `ML-KEM-1024` (vault) and `ML-DSA-44` (`sshsig.ts`) rely on structured lattices (Module-LWE and Module-SIS). If a mathematical or AI-assisted breakthrough weakens structured lattices, both schemes face correlated risk.

Node 24+ (OpenSSL 3.5+) already ships `ml-dsa-65`, `ml-dsa-87`, and stateless hash-based `slh-dsa-shake-192s` (FIPS 205), and `packages/scape-core/src/modules/doctor/_domain/doctor.ts:39` already checks for all three. However, `sshsig.ts` currently supports only OpenSSH `ML-DSA-44` (NIST Level 2) and has no `ML-DSA-65` (Level 3) or `SLH-DSA` (hash-based, zero lattice assumptions) signature slot.

### 3.4 Symmetric, KDF, and hash-truncation posture

- **Payload AEAD (`ChaCha20-Poly1305`, 256-bit CEK):** Grover's quantum search cuts brute-force key search from 256 bits to 128 bits. A 128-bit post-quantum symmetric margin is sound.
- **Chunk nonces and commitment (`HKDF-SHA-256` and `SHA-256`):** 12-byte derived nonces (`vault.ts:139-145`) and 32-byte key commitments (`vault.ts:147-156`) are sound.
- **Local keystore `scrypt` cost (`apps/vault/src/modules/vault/_domain/keystore.ts:5-8`):** `DEFAULT_SCRYPT_N = 16_384` (`r = 8, p = 1`, 16 MiB memory) and `MIN_SECRET_LENGTH = 8` are too weak if an attacker steals `vault/keystore.v1.json` and runs offline GPU/ASIC cracking. The keystore already stores per-wrap `N`, `r`, and `p` (`keystore.ts:37-39`), so raising `DEFAULT_SCRYPT_N` to `131_072` (128 MiB) preserves backward compatibility with existing wraps.
- **`vaultkey1:` ID truncation (`vault.ts:100-108`):** `vaultkey1:` truncates `SHA-384` to 32 hex characters (128 bits, or 64-bit classical collision bound). This is safe as a stanza lookup hint inside a recipient list, but future `vaultkey2:` should use 64 hex characters (256 bits) to match `keylog1:`, `stmt1:`, and `nodekey1:`.

### 3.5 Browser, Rust, and Vault multi-suite runtime gaps

A hybrid approval is like a document with two required signatures. The reader must check both against the same document. A valid Ed25519 signature alone cannot approve the release.

1. The [shared SSH reader](../packages/protocol/src/modules/identity/_domain/sshsig.ts) checks the format, key and purpose of the signature. It verifies Ed25519 first.
2. If WebCrypto supports ML-DSA-44, the reader uses it. If that check fails, the reader stops. It never asks a second implementation to overturn the result.
3. When native support is missing, the reader can use a verifier that the application registered before its first hybrid check. A match completes the signature check. A mismatch rejects the signature. If the verifier is missing, throws or gives no clear answer, the reader reports `unsupported`. The release remains unverified.

The [site adapter](../apps/player/src/lib/browser-mldsa.ts) registers once in each browser context. Explorer checks packages in a worker. Its server panel and the Identity page check public records on the main thread. The [offline checker](../apps/site/tools/verifier.mjs) and [standalone viewer](../apps/player/tools/viewer.ts) each include the verifier in one HTML file. A signature check needs no second download, server connection or permission to run WebAssembly. The adapter receives only public verification inputs. It cannot sign a release.

**Limit of the evidence.** The site pins `@noble/post-quantum` at `0.8.0`. Its [security notes](https://github.com/paulmillr/noble-post-quantum#security) report no independent audit. The [interoperability test](../apps/site/tools/browser-mldsa.test.mjs) checks a signature from OpenSSH 10.6 and rejects changes to the message and either signature. These tests do not establish the security of the implementation.

Other readers have separate limits.

- **Rust conformance verifier (`packages/protocol/conformance/rust/src/sshsig.rs:406-434`):** Rust checks the Ed25519 half of `ssh-mldsa44-ed25519` and returns `Unsupported` for the ML-DSA-44 half. Until Rust verifies PQ halves, independent dual-implementation checking covers only classical signatures.
- **Vault 1-click publish guard (`apps/vault/src/modules/scapes/_services/publish-trust.ts:116-118`):** `if (suites.size !== 1 || ![...suites][0]!.startsWith('sk-'))` blocks publishing from Vault whenever an identity or policy requires a second suite (such as `ssh-mldsa44-ed25519`). Creators with PQ keys must use the CLI until Vault signs all required suites.
- **Scattered suite checks:** More than 15 files check `.startsWith('sk-')` or `.startsWith('ssh-mldsa44-ed25519')` directly instead of calling one shared suite registry.

### 3.6 `checkpoint.ts` verification gaps

`packages/protocol/src/modules/release/_domain/checkpoint.ts:144-199` has three gaps that weaken HNFRL archival protection:

1. Line 151 calls `decodeRecord(bytes)` BEFORE verifying any signature (violating verify-before-parse).
2. `verifyCheckpoint` checks no byte-length cap or signature-count cap before parsing or verifying.
3. Lines 175-191 accept any single valid device signature per signer without checking `head.entry.suites` or `requiredSuites`. An attacker could strip the PQ signature from a multi-suite witness and leave only the classical half.

---

## 4. Why shared-root upgrades are easier than blockchains, and where they still bite

### 4.1 Why XP Scapes upgrades faster and cleaner than a blockchain

A blockchain freezes cryptography behind global consensus. Changing a signature algorithm requires a synchronized network hard fork, miner or validator supermajority, and wallet migration across every unspent output. Every address is typically the hash of a single algorithm's public key.

XP Scapes avoids global consensus through four shipped mechanisms:

1. **Algorithm-independent identity (`keylog1:`):** A person's permanent ID is the domain-separated SHA-256 hash of entry 0 (`keylog.ts:172, 214`). Adding a new PQ device or new PQ suite appends one rotation entry (`xpscapes rotate`) and keeps the exact same `keylog1:` ID.
2. **Per-branch policy upgrades without consensus (`policy-rotate`):** Owners of a branch add a new required suite (`xpscapes owners propose --require-suite <suite>`, `tooling/cli/src/modules/owners/propose.ts:37, 133-145`) at an exact release cut `(effectiveAfter, from)`. Notice that `policyStep` (`policy.ts:177-179`) warns when removing a suite rather than forbidding removal, which lets branches later retire a broken suite after migrating to a stronger one.
3. **Versioned, self-describing records (`csexp1`):** Every record includes `v: 1` and `kind` (`release`, `policy-rotate`, `checkpoint`, `vault-envelope@1`, `stanza@1`), and every hash carries an algorithm prefix (`sha256:`, `sha384:`, `tree1:`, `cipher1:`, `env1:`). Adding `v: 2`, `tree2:`, or `vault-envelope@2` never breaks old decoders. For private files, `rewrapVaultEnvelope` (`vault.ts:409-417`) upgrades recipients to a new KEM suite by writing a new `env1:`/`env2:` record without changing a single byte of `cipher1:`.
4. **Shared software and registry root:** The owner's cold root (`software:xpscapes-cli` in `packages/protocol/src/modules/release/_domain/software.ts` plus planned `xpscapes-delegation@1` in `docs/phase3-plan.md:18`) publishes upgraded CLI, Vault, Explorer, and Rust verifiers. Clients verify the new verifier archive under the old suite first, install it, and immediately understand the new suite.

### 4.2 Where shared-root upgrades still bite

A shared root makes upgrades far easier than a blockchain, but it does not make them effortless. Five hard engineering constraints remain:

1. **Readers must ship before writers (overlap window required):** If an author signs a release with a new suite (for example, `slh-dsa-shake-192s`) before readers upgrade, old readers return `cannot-verify` (`unsupported`). Every cryptographic migration must follow a strict 3-phase rollout:
   - Phase 1: Ship upgraded verifiers signed with BOTH the old suite and the new suite so old verifiers authenticate the upgrade.
   - Phase 2: Enroll the new suite in key logs and co-sign releases with old + new suites during an overlap window.
   - Phase 3: Raise `requiredSuites` via `policy-rotate` and retire the old suite via signed, locally overridable `statements/suites.json`.
2. **Root concentration risk:** Because the shared root signs official verifier releases, a compromised root could ship a dishonest verifier. XP Scapes bounds this risk with cold offline root keys (`1-of-1` moving to `2-of-3` attested hardware keys), short-lived delegated release policies (`xpscapes-delegation@1`), reproducible builds checked on independent machines, and an independent Rust verifier (`docs/phase3-plan.md:8`).
3. **Hardware token lag:** Software upgrades happen in days; FIDO2 hardware tokens take years to add standardized PQ algorithms. Split custody (classical hardware FIDO2 + local PQ file) bridges the gap until PQ hardware ships, with the explicit limitation noted in Section 3.2.
4. **Dormant or vanished authors:** No shared root can rotate a dead or absent author's private keys. Only early PQ archival checkpoints (co-signed by witnesses before classical keys break) preserve abandoned works.
5. **Fixed chain ceilings:** Key logs cap at `MAX_LOG_ENTRIES = 128` (`keylog.ts:50`), and branch walks cap at `MAX_CHANGES = 64` (`rotation.ts:39`). Routine renewals and archival checkpoints must never consume key-log entries.

---

## 5. Exact seam: what happens to a Scape built on an earlier `main` base?

This repository already contains 15 real Scape branches (`origin/scape/*`). All 15 branches fork from the same earlier SHA-1 `main` commit (`7c6a734`, 16 December 2026). Inspecting `git diff 7c6a734..<branch>` separates all legacy-base Scapes into three concrete cases.

| Legacy branch case | Real branches on `origin/scape/*` (base `7c6a734`) | Files outside `content/` and `scape.pal` | Rebase needed to upgrade crypto? |
| --- | --- | --- | --- |
| Case 1: Data-only Scape | `aurora`, `ebb`, `horse-dream`, `inhale`, `teutoburg`, `thermae`, `western` (plus `prove-you-exist-crescendo` and `prove-you-exist-pre-dream` with `author/` helper scripts only) | None (or `author/pye-cards.mts` only, excluded from `.scape`) | No. |
| Case 2: Custom-code / screen / plugin Scape | `fools-court`, `last-broadcast`, `last-king`, `prove-you-exist`, `prove-you-exist-tuesday` (`public/screens/`), and `inner-sea` (`harness/screens/sea/`) | Custom HTML/JS/CSS/GLSL and vendored `three.module.min.js` | No for signing/verification; targeted migration needed for safe sandboxed packaging and playback. |
| Case 3: Historical proof signed before a crypto break | Any release signed with classical-only keys before classical ECC breaks (for example, Ed25519 breaking in 2032) | Old `.proof.json` and `.scape` releases | No; requires pre-break PQ witness re-anchoring via `checkpoint.ts`. |

### Case 1: Data-only Scape branch (`content/*.pal`, `scape.pal`, media)

A data-only Scape is completely decoupled from `apps/player` and `@xpscapes/protocol` on its old base commit:

1. **Packing ignores the old engine:** `packFolder` (`tooling/cli/src/modules/package/pack.ts:31-50`) and `selectionPaths` (`tooling/cli/src/modules/scape/_repo/folder.ts:48-61`) select ONLY `scape.pal`, `content/**`, and `statements/*.json`. Old player code on commit `7c6a734` never enters the `.scape` archive.
2. **Meaning stays pinned without pinning old code:** `scape.pal` declares `:language 2`, `:used`, and `:requires` (`packages/scape-core/src/modules/scape/_domain/header.ts:3-46`). A current player on a newer `main` opens the verified `.scape` archive directly and executes Pal 2 semantics.
3. **SHA-1 Git history stays untouched:** `sourceCommit` (`tooling/cli/src/modules/release/_services/source.ts:87-90`) records `commit: { algorithm: 'sha1', id }` as a source locator. The `.scape` manifest (`sha256:`) and whole-tree `sourceTree` (`tree1:`, SHA-256) bind the exact bytes independent of Git SHA-1.
4. **Seamless PQ upgrade path:** The author installs the current outer `xpscapes` CLI, enrolls a PQ suite (`xpscapes rotate`), proposes a suite upgrade (`xpscapes owners propose --require-suite <suite>`), and runs `xpscapes sign` against the existing Scape folder (in its own standalone Scape repository, as `source.ts:54-62` requires). Zero Git commits on the artist's creative history change.

### Case 2: Custom-code, screen, or plugin Scape branch

Branches that ship custom executable web screens (`public/screens/` on 5 branches) or legacy engine paths (`harness/screens/sea/` on `inner-sea`) introduce one strict trust rule (`docs/master-plan.md:34-36`):

- **Never run the old branch's player, `/live` server, or verifier as the trusted shell.** Older `main` commits contain unpatched local servers and outdated signature verifiers.

Follow this exact three-part migration path:

1. **Outer verification first:** The user's current outer toolchain (`xpscapes` CLI, Vault, Explorer) verifies the release signatures, key logs, `manifest`, and `tree1:` before passing verified bytes to any runtime.
2. **Sandboxed screen execution:** `fileRole()` (`packages/scape-core/src/modules/package/_domain/package.ts:28-29`) already classifies `public/screens/<name>/*` as `'program'`. Verified `'program'` files run ONLY inside an opaque-origin sandboxed iframe with zero access to signing keys or `/live` write routes (`docs/master-plan.md:150`).
   - *Current code gap:* `selectionPaths()` (`tooling/cli/src/modules/scape/_repo/folder.ts:48-61`) does not pack `public/screens/` yet, and `inner-sea` places files under the pre-monorepo `harness/screens/sea/` path. Move `inner-sea` screens to `public/screens/sea/` and add an explicit opt-in `--include-screens` flag in `pack.ts` that flags `'program'` content before signing and opening.
3. **Engine decoupling (Wave 3D):** Over time, migrate custom audio and visual plugins onto declarative versioned capability contracts (`voice/rings@1`, declared in `scape.pal` `:requires`, `docs/phase3-plan.md:48`). Cherry-picking `scape.pal`, `content/`, and `public/screens/` into a standalone Scape repository cleanly separates the creative work from engine commits.

### Case 3: Historical proofs signed before a cryptographic break

Suppose a creator publishes Release 0 in 2026 with a classical `sk-ssh-ed25519` key only, and Ed25519 breaks in 2032. After 2032, a valid Ed25519 signature alone proves nothing because an attacker can forge any Ed25519 signature retroactively.

XP Scapes protects historical proofs through **witness re-anchoring** before the classical break window opens:

1. **Build a SHA-256 Merkle checkpoint early:** Using `packages/protocol/src/modules/release/_domain/checkpoint.ts:65-88`, an author, friend, or seed node collects historical `stmt1:` release IDs, `keylog1:` head IDs, `policy-rotate` IDs, and `tree1:` digests into an RFC 6962 SHA-256 Merkle tree and computes `root`.
2. **Co-sign with surviving PQ suites:** The author and independent witnesses sign the checkpoint record (`xpscapes-checkpoint@1`) using a strong PQ suite (`ML-DSA-65`) plus a lattice-independent hash-based suite (`SLH-DSA-SHAKE-192f`).
3. **Verify historical releases after classical retirement:** When a reader in 2033 opens the 2026 `.scape` release under a policy that marks Ed25519 `accepted-with-checkpoint`:
   - The reader verifies the SHA-256 package `manifest` and `tree1:` digest.
   - The reader verifies the Merkle inclusion proof (`verifyInclusion`, `checkpoint.ts:91-126`) showing that the 2026 `stmt1:` ID belongs to the pre-retirement checkpoint `root`.
   - The reader verifies the surviving PQ and `SLH-DSA` signatures on the checkpoint.
   - The reader displays an honest verification status: verified through a pre-retirement PQ checkpoint, never falsely claiming a live classical proof.

---

## 6. Actionable engineering checklist (P0 to P2)

### P0: Ship before root ceremony (Wave 3B to Wave 3C)

1. **Harden archival checkpoints and add CLI re-anchoring**
   - Files: `packages/protocol/src/modules/release/_domain/checkpoint.ts`, new `tooling/cli/src/modules/checkpoint/`
   - Actions: Add `MAX_CHECKPOINT_BYTES = 64 * 1024` and `MAX_CHECKPOINT_SIGNATURES = 64`. Verify signatures over raw bytes BEFORE calling `decodeRecord`. Require every suite in `head.entry.suites` union optional `requiredSuites` for each signer so an attacker cannot strip PQ halves from checkpoints. Add `xpscapes checkpoint create`, `cosign`, and `verify`.
2. **[Shipped on `main` (`8154d51`)] Step 4 `tree1:` source-tree digest across CLI, Node, Vault, Site, and Rust**
   - Files: `packages/protocol/src/modules/release/_domain/tree.ts`, `tooling/cli/src/modules/release/{sign,verify}.ts`, `apps/node`, `apps/vault`, `apps/site`, `packages/protocol/conformance/rust`
   - Result: Canonical `tree1:` SHA-256 digests are computed independent of Git SHA-1/SHA-256 object format, written on every signed release, enforced by nodes via `readBareRepository`, and cross-checked in Explorer, `/verify.html`, and Rust.
3. **Centralize suite metadata and `suiteStrength()`**
   - Files: new `packages/protocol/src/modules/identity/_domain/suites.ts` plus all `.startsWith('sk-')` call sites across `protocol`, `cli`, `node`, `vault`, `site`.
   - Actions: Replace scattered `.startsWith('sk-')` and `ssh-mldsa44-ed25519` string checks with one pure suite table reporting `{ family, pqLevel, hardwarePresence, attestedCapable, status }`.
4. **Browser verification of hybrid signatures**
   - Explorer, Identity, the standalone viewer and the offline CLI checker now use the shared reader with the verification-only fallback described in Section 3.5.
   - On a dependency update, review the upstream audit status and license notices. Test both native and fallback results. Check that the offline file still works without any network access.

### P1: Wave 3C crypto-agility and PQ hardening

5. **Add `ML-DSA-65` and lattice-independent `SLH-DSA-SHAKE-192f` signature suites**
   - Files: `packages/protocol/src/modules/identity/_domain/sshsig.ts`, `suites.ts`, `keylog.ts`, `packages/protocol/src/modules/release/_domain/policy.ts`, `packages/protocol/conformance/rust/src/sshsig.rs`
   - Actions: Register NIST Level 3 `ML-DSA-65` and stateless hash-based `SLH-DSA-SHAKE-192f` (both already available in Node 24+ and checked by `doctor.ts:39`). Implement PQ verification in the Rust conformance verifier so dual-implementation coverage includes PQ suites.
6. **Upgrade single-signer records to multi-suite signature arrays**
   - Files: `apps/vault/src/modules/vault/_domain/key-binding.ts:116-128`, `apps/node/src/modules/identities/_domain/identity.ts:197-205`, `apps/node/src/modules/operator/_domain/node-identity.ts:239-245`, `apps/node/src/modules/grants/_domain/grant.ts:259-266`, `apps/node/src/modules/repos/_domain/policy.ts`, `packages/protocol/src/modules/people/_domain/records.ts:106-132`, `packages/protocol/src/modules/people/_domain/venue.ts`
   - Actions: Support `signatures: []` requiring `head.entry.suites` on non-release human statements, starting with `vault-key` binding cards so `ML-KEM-1024` public keys carry both hardware FIDO2 and PQ signatures.
7. **Support multi-suite publishing in `apps/vault`**
   - Files: `apps/vault/src/modules/scapes/_services/publish-trust.ts:116-118`, `apps/vault/src/modules/scapes/_services/publish-service.ts:474-502`
   - Actions: Remove the `suites.size !== 1` restriction so Vault signs with both the primary FIDO2 hardware key and the local PQ key when required by the key log or policy.
8. **Add Key Log `v: 2` multi-reveal rotations**
   - Files: `packages/protocol/src/modules/identity/_domain/keylog.ts:23-44, 183-210`, `tooling/cli/src/modules/identity/_domain/entry.ts`, `tooling/cli/src/modules/identity/rotate.ts`
   - Actions: Allow `v: 2` rotation entries with `reveals: string[]` so owners can require both a hardware FIDO2 recovery key and a PQ or `SLH-DSA` recovery key to authorize rotations and policy anchors.
9. **Add Git SHA-256 repository creation option**
   - Files: `tooling/cli/src/modules/scape/new.ts:60`, `apps/node/service.mjs:57`, `apps/node/src/modules/repos/_domain/policy.ts`, `apps/node/src/modules/repos/_services/repos-service.ts:265`
   - Actions: Support `--object-format=sha256` in `xpscapes new` and an optional `objectFormat: 'sha1' | 'sha256'` field in `repo-create` records (node `verifyCommitReachable` and dumb-HTTP mirrors already accept SHA-256).
10. **Strengthen local Vault keystore `scrypt` defaults**
    - Files: `apps/vault/src/modules/vault/_domain/keystore.ts:5-8, 114`
    - Actions: Raise `DEFAULT_SCRYPT_N` from `16_384` to `131_072` (raise `maxmem` to `256 MiB`) and raise `MIN_SECRET_LENGTH` from `8` to `12` for new wraps while reading stored `N, r, p` for existing keystores.

### P2: Wave 3D and post-V1 longevity

11. **Add hybrid PQ node identity keys (`nodekey2:`)**
    - Files: `apps/node/src/modules/operator/_domain/node-identity.ts:70-166`, `packages/protocol/src/modules/node/_domain/registry.ts`
    - Actions: Support hybrid `ML-DSA-65 + Ed25519` challenge keys with seamless rotation via existing `replaces` in `xpscapes-node-operator@1`.
12. **Add Vault KEM suite agility (`vault-envelope@2`) and 256-bit `vaultkey2:` IDs**
    - Files: `packages/protocol/src/modules/vault/_services/vault.ts:48, 100-108, 290, 341`, `apps/vault/src/modules/vault/_domain/key-binding.ts:20-33`, `apps/node/src/modules/identities/_domain/identity.ts:109-122`
    - Actions: Replace the single `VAULT_KEM_SUITE` constant with a dispatch map so code-based `HQC + X25519` can join via `rewrapVaultEnvelope` without touching `cipher1:` blobs, and widen `vaultkey2:` from 32 hex chars to 64 hex chars.
13. **Package `public/screens/` safely and adopt Wave 3D capability contracts**
    - Files: `tooling/cli/src/modules/scape/_repo/folder.ts:48-61`, `tooling/cli/src/modules/package/pack.ts`, `packages/scape-core/src/modules/package/_domain/package.ts:28-29`, `origin/scape/inner-sea`
    - Actions: Add opt-in `--include-screens` packaging with explicit `'program'` warnings and opaque-origin sandbox enforcement, migrate `inner-sea` from `harness/screens/sea/` to `public/screens/sea/`, and move reusable plugins to Wave 3D declarative capabilities.
14. **Ship signed, locally overridable suite-status policy (`statements/suites.json`)**
    - Files: `packages/protocol/src/modules/identity/_domain/suites.ts`, `packages/protocol/src/modules/release/_domain/release.ts`, `tooling/cli/`, `apps/vault/`, `apps/site/`
    - Actions: Distribute a signed, dated suite-status document (`accepted`, `accepted-with-checkpoint`, `retired`) under the root software channel with a local reader override file so no central authority can lock out offline archival verification.
