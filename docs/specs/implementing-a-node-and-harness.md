# Implementing an XP Scapes Node, Harness, and Verifier (Clean-Room Specification)

This document specifies every protocol, HTTP, storage, audio, GPU, and tooling contract required to build a clean-room **Verifier**, **XP Scapes Node (`xpscapes-node@1`)**, or **Harness / Player** in any language (Rust, Go, Swift, Python, C++, or TypeScript).

Read [Pal Lisp v2, `.scape` Container, and `csexp1` EBNF](pal-ebnf.md) alongside this document for exact byte grammars and identifier hash formulas.

---

## Part A: Conformance Verifier Specification

Reference implementations: [`packages/protocol/src/`](../../packages/protocol/src/) and the independent Rust conformance suite in [`packages/protocol/conformance/rust/`](../../packages/protocol/conformance/rust/README.md).

All verification functions MUST be pure (zero network I/O, zero implicit wall-clock dependencies; callers pass `now` where timestamps apply) and MUST enforce **verify-before-parse**: reject oversized inputs and verify cryptographic signatures over raw `csexp1` bytes against caller-held public keys *before* decoding record fields.

### A.1 SSHSIG Signature Verification (`sshsig.ts`)

1. Enforce the single canonical **one-form** signature test (`signatureForm`) FIRST before inspecting key, namespace, or message; reject every non-canonical spelling with the single error `"The signature is not in the form that ssh-keygen writes."`:
   - Exact OpenSSH `ssh-keygen -Y sign` armor byte-for-byte (`armorSignature(blob)` round-trip): `-----BEGIN SSH SIGNATURE-----\n`, standard RFC 4648 base64 (`=` padding, zero unused bits) wrapped at strictly `70` characters per line (last line `1..70`, no empty lines, LF only), `-----END SSH SIGNATURE-----\n` (single trailing LF, no surrounding text or second block).
   - Binary SSHSIG blob parses SSH wire strings (`uint32 BE` length + bytes) with zero trailing bytes: `magic` (`6` bytes) = ASCII `"SSHSIG"`, `version` (`uint32 BE`) = `1`, `publicKey`, `namespace`, `reserved`, `hashName`, `signature`.
   - Inside the signature blob, compare all names (`namespace`, `hashName`, signature type) as **raw byte strings** (never UTF-8 decode).
   - Signature payload format per type:
     - `ssh-ed25519`: exact `64`-byte signature with explicit `S < L` scalar check.
     - `sk-ssh-ed25519@openssh.com`: exact `64`-byte signature (`S < L`), `1`-byte `flags`, `uint32 BE` `counter`.
     - `sk-ecdsa-sha2-nistp256@openssh.com` (and `ecdsa-sha2-nistp256`): two minimal positive RFC 4251 SSH `mpint` values (`1 <= r <= n - 1`, low-S `1 <= s <= (n - 1) / 2`, zero trailing bytes), followed by `flags` and `counter` for `sk-`. Local signers normalize freshly captured signatures once via `canonicalSignature`; verifiers never repair incoming signatures.
     - `ssh-mldsa44-ed25519`: exact `2420 + 64 = 2484` bytes (`mldsa44_sig || ed25519_sig`) with explicit `S < L` on the Ed25519 half.
2. Policy checks before cryptography (raw byte comparisons):
   - `publicKey` MUST equal caller's expected `policy.key` byte-for-byte in constant time. Never trust the embedded key.
   - `namespace` MUST equal `UTF8(policy.namespace)` and be non-empty.
   - `reserved` MUST be empty (`0` bytes).
   - `hashName` MUST equal ASCII `"sha512"`.
3. Construct signed preimage:
   `data = "SSHSIG" || sshString(namespace) || sshString(reserved) || sshString("sha512") || sshString(SHA-512(message))`.
4. Parse `publicKey` through the single canonical key door (`readKeyBlob`); leading key-type bytes MUST match the signature type:
   - **`ssh-ed25519`:** canonical `32`-byte non-small-order Ed25519 pubkey, `64`-byte signature over `data`.
   - **`sk-ssh-ed25519@openssh.com` / `sk-ecdsa-sha2-nistp256@openssh.com`:**
     - For P-256, `curve` MUST equal `"nistp256"`, pubkey MUST be a **65-byte uncompressed on-curve SEC1 point** starting with `0x04` (`0x04 || X(32) || Y(32)`), and signature field decodes minimal positive low-S `(r, s)` into `32`-byte big-endian `r || s`.
     - Trailing pubkey string `application` MUST equal `policy.application` (`"ssh:xpscapes"` for all XP Scapes human acts).
     - Hardware signed bytes: `SHA-256(UTF8(application)) || flags || counter_be32 || SHA-256(data)`.
     - After signature math succeeds, enforce `flags & 0x01` (`PRESENT`, unless `policy.present === false`), `flags & 0x04` (`VERIFIED`, when `policy.verified === true`), and `counter > policy.counterAbove` (when set).
   - **`ssh-mldsa44-ed25519` (only — obsolete `@openssh.com` is refused):**
     - Pubkey payload MUST be `1312 + 32 = 1344` bytes (`mldsa44_pk || canonical_ed25519_pk`).
     - Signature payload MUST be `2420 + 64 = 2484` bytes (`mldsa44_sig || ed25519_sig`).
     - Composite preimage: `"CompositeAlgorithmSignatures2025" || "COMPSIG-MLDSA44-Ed25519-SHA512" || 0x00 || SHA-512(data)`.
     - Verify **both** Ed25519 over the composite preimage AND ML-DSA-44 (with context `"COMPSIG-MLDSA44-Ed25519-SHA512"`) over the composite preimage. If a runtime lacks ML-DSA-44 support, it MUST return `unsupported` / `cannot-verify` — NEVER `valid`.

#### Normative SSHSIG Namespaces

| Namespace | Record Kind | Human Flags (`UP` + `UV`) |
| --- | --- | --- |
| `xpscapes-keylog@1` | Key-log `inception` / `rotation`, and added-device possession on `guardian-rotation` | Required (`0x01 \| 0x04`) |
| `xpscapes-guardian-recover@1` | Key-log `guardian-rotation` guardian approval | Required (`0x01 \| 0x04`) |
| `xpscapes-release@1` | Scape `release` | Required |
| `xpscapes-policy-rotate@1` | New-owner `join` inside `policy-rotate` | Required |
| `xpscapes-checkpoint@1` | Witnessed `checkpoint` | Required |
| `xpscapes-repo-create@1` | Node `repo-create` proof | Required |
| `xpscapes-repo-branch@1` | Node `repo-branch` proof | Required |
| `xpscapes-vault-key@1` | Hybrid Vault public key card binding | Required |
| `xpscapes-vault-put@1` | Vault object `PUT` lease (`X-XP-Auth`) | Required |
| `xpscapes-node-operator@1` | Operator-to-`nodekey1:` binding | Required |
| `xpscapes-node-tombstone@1` | Operator content tombstone | Required |
| `xpscapes-host-grant@1` | Operator Friend Hosting Grant | Required |
| `xpscapes-venue@1` | Curated venue issue | Required |
| `xpscapes-met@1`, `xpscapes-withdraw@1`, `xpscapes-delegate@1`, `xpscapes-discovery@1` | People / social / agent delegation records | Required |

### A.2 Key Log Verification and L1 First-Seen Merge (`keylog.ts`)

Limits: `MAX_LOG_ENTRIES = 128`, `MAX_ANCHORS = 64`, `MAX_ENTRY_GUARDIANS = 16`, `MAX_ENTRY_SIGNATURES = 112`, `MAX_ENTRY_SIGNATURE_TEXT_TOTAL = 1 MiB`, `MAX_TRUSTED_LOGS = 4,096`, `MAX_OFFERED_LOGS = 4,096`.

1. **Sequential entry verification (`verifyLog`):**
   - For each entry at index `at = 0 .. N-1`: decode canonical `csexp1` `map@1` with the 8 base fields (`v`, `kind`, `seq`, `previous`, `devices`, `next`, `retain`, `suites`) plus optional `reveals`, `guardians`, `guardianSigners`, `nextThreshold`, `nextRequiredSuites`, `attestations`, and `anchors`. Enforce `v === 2`, `seq === at`, non-empty `devices` and `suites`, `next: []` allowed only when `guardians` is set on that entry, and strictly ascending UTF-8 order on all lists.
   - **`guardians`:** optional `{ threshold, members }` with `2..16` distinct `keylog1:` IDs sorted ascending by UTF-8 bytes and safe integer `2 <= threshold <= members.length`. After inception (`at > 0`), `members` MUST NOT include `entries[0].id`.
   - Every suite in `suites` MUST be in `SUITE_REGISTRY` and have at least one matching device key in `devices`.
   - Every device in `devices` MUST be a normalized `<type> <base64>` line with no comment, MUST NOT have been removed by an earlier entry, and its commitment `"sha384:" + hex(SHA-384(blob))` MUST NOT appear in `next`.
   - Compute `id = keylog1:<domainSha256("xpscapes:keylog1", bytes)>`.
   - **`at === 0`:** `kind === "inception"`, `previous === null`, `reveals === undefined`, `guardianSigners === undefined`, `retain.length === 0`, `anchors === undefined`. Required signers = all entries of `devices`. Person ID = `id`.
   - **`at > 0` (`kind === "rotation"`):** `previous === entries[at-1].id`, `guardianSigners === undefined`, `reveals` is a non-empty strictly ascending list of `1..16` keys whose commitments MUST be in `entries[at-1].next`, meeting `entries[at-1].nextThreshold ?? 1` and covering `entries[at-1].nextRequiredSuites ?? []`. No revealed key may ever be or have been a device key, and no key that rotated the log may become a device key. Required signers = `[...reveals, ...added devices]`.
   - **`at > 0` (`kind === "guardian-rotation"`):** `previous === entries[at-1].id`, `reveals === undefined`, `anchors === undefined`, and `entries[at-1].guardians` MUST exist. `guardianSigners` lists `2..16` `{ person, keylog }` items sorted ascending by `person`, meeting `entries[at-1].guardians.threshold`, with every `person` in `entries[at-1].guardians.members`. Look up each guardian's verified log in `options.guardianLogs` (missing log or pinned `keylog` entry -> `cannot-verify` with `missingGuardians`). Each guardian signs under `xpscapes-guardian-recover@1` (`UP + UV`) for every suite in their pinned `head.suites` (unknown suite -> `cannot-verify`; `allowsRecovery: false` -> `invalid`) plus at least one hardware key if their pinned `head.devices` holds a hardware device. Only guardian keys with `allowsRecovery: true` that never belonged to the recovering person's log (past device, current device, or past rotation key) can fill slots; holding an ineligible key on a guardian head does not invalidate the recovery, but a device key shared between two or more guardians in the same recovery receives zero credit for all of them. Each added device proves possession under `xpscapes-keylog@1` (`UP + UV`). Exact signature count MUST equal `added.length + expectedGuardianSigs`.
   - **Opt-in `localGuardianReader(lookup)`:** wraps `verifyLog` for local stores using raw `Signed[]` lookups only (no network fetch, no pre-trusted `LogState`), depth-one verification (no recursive guardians of guardians), and a 32-source local budget per reader instance. In `packages/scape-core` (`proof-trust.ts`, `proof.ts`), `readLocalTrust` applies `localGuardianReader` only to plain, rootless (`root === null`) trust bundles with explicit `forbidGuardians: false`, using only the signed histories already bundled in the original `trust.logs` (depth-one, zero network; offered logs cannot bootstrap their own merge, and publishers do not automatically assemble guardian histories into every bundle).
   - **`attestations`:** optional `1..16` items (`{ key, format: "ssh-sk-attest-v01", blobBase64, intermediatesBase64? }`) sorted ascending by `key`, each naming an added `attestedCapable` hardware device of this entry. When `verifyAttestation` is omitted, `verifyLog` fails closed with `cannot-verify`. When `verifyAttestation` returns `"valid"`, add `key` to `attestedDevices`; when `"unrecognized-root"` or `"cannot-verify"`, add `key` to `unrecognizedAttestations`; when `"invalid"`, reject the entry as `invalid`.
   - **`anchors`:** 1..64 `{ id: stmt1:, slot: slot1: }` objects sorted ascending by `id`; no `stmt1:` ID may be anchored in two different entries of the same log.
   - For `inception` and `rotation`, `signatures.length` MUST equal `signers.length` (and at most `MAX_ROTATION_SIGNATURES = 32` on rotations), and every required signer MUST have a valid `xpscapes-keylog@1` signature with `UP + UV`. Every entry checks `<= 112` signatures, `<= 32 KiB` per signature, `<= 1 MiB` total signature text, and zero duplicate signature texts before crypto verification.
2. **L1 first-seen merge (`mergeLogs`):**
   - Caller passes `trusted` (locally pinned logs) and verified `offered` logs.
   - An offered copy that diverges from `trusted` (`compareLogs === "conflict"`) MUST NOT overwrite `trusted` and MUST be reported in `forked` (`kept: true`).
   - If multiple offered copies extend `trusted` (`ahead`) and diverge from each other at index `at`, retain only their common verified prefix `0..at-1` and report `forked`.
   - If no `trusted` copy exists and offered copies diverge, store neither (`kept: false`) and report `forked`.
   - **Guardian fork freeze:** when any conflicting copy at divergence index `at` has `kind === "guardian-rotation"` or sets `guardians`, the fork reason reports a frozen key log (`Key log frozen for ...`). There is no in-log unfreeze: to recover from a freeze, create a new key log and move the owners' policy to it.
3. **Historical signer validity (`signerAt`):**
   - Find `head` in `log.entries`; if absent -> `cannot-verify`.
   - `device` MUST be in `entries[head].devices`; else `invalid`.
   - Scan `later = head + 1 .. len - 1` for the **first** entry where `device` is absent. If none -> `valid`. If found, valid ONLY if `entry.retain` contains `statement` OR `covers(retained)` returns `true` for some `retained` in `entry.retain`.

See [suites-and-attestation.md](../packages/protocol/suites-and-attestation.md) for the complete `guardian-rotation` contract, `forbidGuardians` policy floor (`hasGuardianHistory`), and `GUARDIAN_CONSENT_WARNING`.

### A.3 Ownership Policy and `followPolicy` Walk (`policy.ts`, `rotation.ts`)

Limits: `MAX_POLICY_OWNERS = 16`, `MAX_POLICY_SUITES = 4`, `MAX_ROTATION_BYTES = 65,536`, `MAX_RESOLVE_BYTES = 65,536`, `MAX_JOINS = 64`, `MAX_JOIN_TEXT = 32,768`, `MAX_VERSION = 65,536`, `MAX_DROP = 16`, `MAX_CHANGES = 64`, `MAX_FOLLOW = 16`, `MAX_RECORDS = 256`.

1. **Canonical policy (`PolicyContent`):**
   - `owners`: `1..16` distinct `keylog1:` IDs sorted ascending by UTF-8 bytes; `1 <= threshold <= owners.length`.
   - Genesis policy (`version 1`) MUST omit `version` and `chain`. Version `>= 2` MUST include both `version` and `chain` (genesis `policy1:` ID).
   - Optional `headSigners`: `{ owners, threshold }` (`1..16` distinct `keylog1:` IDs sorted ascending by UTF-8 bytes, `1 <= threshold <= owners.length`, disjoint from `owners`); omitted when absent so policies without `headSigners` keep their exact `policy1:` ID, included in `policyRecord` and `policyId` when present.
   - Default-omission canonicality: omit `requiredSuites` when empty (otherwise `1..4` distinct sorted `KEY_TYPES`), omit `requireAttested` when false (`true` only), omit `requireSourceTree` when false (`true` only), omit `forbidGuardians` when true (`false` only).
   - Monotonic security floors (`policyStep`): a rotation MUST change at least one field (including changing only `headSigners`) and MUST NEVER turn off `requireAttested`, turn off `requireSourceTree`, or re-enable guardians (`forbidGuardians: false`).
2. **Change (`policy-rotate`, 13 fields) and Resolve (`policy-resolve`, 9 fields):**
   - Every `policy-rotate` carries `carryDelegations` (`0..64` items of `{ project, branch, tip }` with role-prefixed `project`, valid release `branch`, `stmt1:` `tip`, strictly ascending by UTF-8 bytes of `(project, branch)`; `[]` when none; 12-field records are refused).
   - Every added owner in `next.owners \ before.owners` MUST provide valid `xpscapes-policy-rotate@1` join signatures over `joinBytes(change)` (`{ ...change, joins: [] }`) for every suite in `head.suites ∪ next.requiredSuites`, sorted ascending by `(person, key)`.
   - Existing owners in `before.owners` approve by anchoring `{ id, slot: slotOf(change) }` in their key log via their offline rotation key, where `slotOf` hashes `{ kind, project, branch, chain, version, after }`.
   - **Rule L2 (first-approval-wins per slot):** An owner's anchor of `id` in slot `S` counts only if no earlier anchor of another ID in slot `S` exists in their key log, unless excused by a valid, stable `policy-resolve` anchored at entry `m` (`other.at < m <= item.at`) that drops the earlier ID (checked one level deep with `plain` mode — zero recursion — and requiring every dropped change to be held with threshold approval from its `next` policy so new records cannot flip an excuse).
   - A `policy-resolve` requires threshold anchor approvals in its slot from `before.policy`, the `keep` change's `next` policy (when `keep !== null`), and every excluded valid change's `next` policy.
3. **`followPolicy` walk:**
   - Validate inputs (genesis policy ID, NFC `project`/`branch`, `<= 256` total records; keep only decoded records matching `(project, branch, chain)` of the first policy BEFORE counting the `<= 64` branch change+resolve limit; discard undecodable junk and foreign-chain records).
   - Iterate from step 1 (`version = 1`): collect valid resolves for `v = cur.version + 1` (detecting disagreeing resolves or contested resolves dropping a change that already has a valid child), apply user L3 `follow` picks if needed, filter non-dropped valid rotations whose cut satisfies `cut.from >= before.from` (and equal `effectiveAfter` if `cut.from === before.from`).
   - Multiple valid changes at version `v` yield `status: "conflict"` unless exactly one is named in `follow`.
   - After the loop, verify any caller `checkpoint.rotation` remains on `steps` (else return `cannot-verify` with `reset` target) and check `staleCheckpoint` (`checkpoint.sequence >= nextStep.cut.from`).

See [policy-change.md](../packages/protocol/policy-change.md) for the complete formal proof of Rules L1–L3.

### A.4 Release Verification, `tree1:` Source Digest, and Kept Chains (`release.ts`, `tree.ts`)

Limits: `MAX_RELEASE_BYTES = 65,536`, `MAX_RELEASE_SIGNATURES = 64`, `MAX_LATER = 65,536` (`chainAfter`), `MAX_PROOF = 2 MiB`, `MAX_TRUST_LOGS = 64`, `MAX_LATER_PROOFS = 1,024`, `MAX_LATER_TOTAL = 32 MiB`, `MAX_LATER_CHAINS = 16`.

1. **16-row `verifyRelease` pipeline:**
   - Check byte size (`<= 64 KiB`), signature count (`<= 64`), valid step policies, strict 4-key checkpoint form (`{ id, sequence, rotation, segment }` via shared `checkpointForm`, with `segment: null` for plain readers), and `walkForm(steps)` starting at version 1.
   - Portable trust files share one canonical JSON form `{ project, branch, policy, logs, changes, follow, root, heads, checkpoint? }` (`root: null` and `heads: []` for plain places; `root: { project, branch, chain }` and up to `16` heads for scoped places; up to `192` changes). Local CLI and Vault checkpoint files store 9 strict keys (including `segment`), guard moves with shared `checkpointMoves(stored, next)`, and derive disk folders with shared `folderName(id)` (safe lowercase ASCII whitelist with `encodeURIComponent` length `<= 100`, otherwise `sha256-<hex>`).
   - **Verify before parse:** verify `xpscapes-release@1` (`UP + UV`) signatures over raw `bytes` against every device in the key logs of owners across `steps`. If zero signatures verify, return `cannot-verify` (when an owner log/key is missing, an algorithm is unsupported, or a stranger signed a `policyVersion > top`) or `invalid`.
   - Decode canonical `Release` (`v: 1, kind: "release"`), compute freshness against `checkpoint`:
     - `unknown` (no checkpoint), `same` (`seq == cp.seq && id == cp.id`), `conflict` (`seq == cp.seq && id != cp.id`), `rollback` (`seq < cp.seq`), `jump` (`seq > cp.seq + 1`), `next` (`seq == cp.seq + 1 && previous == cp.id`), `resolved` (`seq == cp.seq + 1 && resolves` contains both `cp.id` and `previous`), or `fork`.
   - Verify caller `expected` pins (`project`, `branch`, `manifest`, `commit`, `sourceTree`) and `resolves` rule.
   - Enforce checkpoint step membership, `staleCheckpoint`, policy version monotonicity (`version >= checkpointStep.version` and `version <= top`), cut boundaries (`sequence < nextStep.cut.from`, `sequence >= T.cut.from`, exact `policyRotation === T.rotation` and `previous === T.cut.effectiveAfter` at `sequence === T.cut.from`, no `policyRotation` when `sequence > from`), rival rejection, and `release.policy === T.policy.id`.
   - If `T.policy.requireSourceTree === true`, `release.sourceTree` MUST be present.
   - Count distinct `T.policy.owners` in `release.signers` who signed **every** suite in `head.suites ∪ T.policy.requiredSuites` with valid `signerAt`. If below `threshold` and `later` bytes are supplied, run `chainAfter` (walking forward `next.previous === before && next.sequence === seq + 1 && same project/branch`) and re-count with `covers = (retained) => chain.has(retained)`.
   - If `T.policy.requireAttested === true`, return `cannot-verify` (attestation verification is reserved for a future revision).
   - Return `verified` along with step warnings and any unverified `candidates` warning/needs.
2. **`tree1:` source digest (`tree.ts` & [tree1.md](../packages/protocol/tree1.md)):**
   - Frozen Unicode 16.0 tables: [`packages/protocol/data/unicode-16.0.0.json`](../../packages/protocol/data/unicode-16.0.0.json) (SHA-256 of data keys: `6217dddc7f72454f172944d42e38fab50d00bc8b114ea60bf06b38de47ab79df`).
   - Hard limits (`TREE_LIMITS`): `entries <= 100,000`, `pathBytes <= 1,024`, `partBytes <= 255`, `blobBytes <= 1 GiB`, `allBlobBytes <= 4 GiB`, `recordBytes <= 16 MiB`, `attributesBytes <= 64 KiB`, `paxBytes <= 8 KiB`, `tarBytes <= 5 GiB`.
   - Validate in 4 phases: Phase 0 (Unicode 16.0 NFC support check `'\u{16D67}\u{16D67}'.normalize('NFC') === '\u{16D68}'`, non-empty, `<= 100k`), Phase 1 (modes strictly `100644` -> `f`, `100755` -> `x`, `120000` -> `l`; reject submodules `160000` and empty folders `40000`), Phase 2 (strict UTF-8, relative, no C0/C1 controls, no `\`, assigned Unicode 16.0, NFC, no empty/`.`/`..` parts, `<= 255B` part, no `.git`/`.gitmodules`/NTFS streams/8.3 short names, no Windows forbidden characters `< > : " | ? *`, trailing `.`/` `, or device names `CON`/`PRN`/`AUX`/`NUL`/`CONIN$`/`CONOUT$`/`COM1..9`/`LPT1..9` including superscript `¹²³`), Phase 3 (strictly ascending raw path bytes), Phase 4 (same-folder `foldKey` collision detection: NFD -> strip 16 HFS+ ignorables -> Unicode 16.0 C+F case fold + NTFS dotless-i -> Georgian Nuskhuri->Mkhedruli -> NFC).
   - Refuse `.gitattributes` files containing `filter`, `export-subst`, `export-ignore`, `text`, `eol`, `crlf`, `ident`, or `working-tree-encoding`.

### A.5 Checkpoints and RFC 6962 Merkle Inclusion (`checkpoint.ts`)

- Record: 8-field `csexp1` `map@1` `{ v: 1, kind: "checkpoint", subject, sequence, previous, size, root, claimed }`, signed in namespace `xpscapes-checkpoint@1`.
- Merkle tree over ordered record ID strings:
  - Leaf hash: `SHA-256(0x00 || UTF8(record_id))`
  - Interior node: `SHA-256(0x01 || left_32B || right_32B)`
  - Split rule (RFC 6962 §2.1): left subtree size `k` is the largest power of 2 strictly less than `n`. Empty tree (`n = 0`) root is `sha256:` + `SHA-256("")`.
- `verifyCheckpoint` requires valid signature from `author` plus `>= witnesses` distinct cosigners.

### A.6 Conformance Test Vector Catalog

Every clean-room verifier MUST pass the shared conformance vector suites under [`packages/protocol/test-vectors/`](../../packages/protocol/test-vectors/):

| Vector File | Coverage & Verified Case Counts |
| --- | --- |
| `sshsig-v1.json` | `10` vectors across Ed25519, FIDO2 `sk-ed25519`, FIDO2 `sk-ecdsa-nistp256` (`0x04` 65B point), hybrid `mldsa44-ed25519`, namespace mismatch, reserved bytes, flag (`UP`/`UV`) refusal, and counter checks (`checkedWith: OpenSSH_10.5p1`) |
| `guardian-rotation-v1.json` | `49` cases (`10` valid, `32` invalid, `4` `cannot-verify`, `3` `merge`) covering `xpscapes-guardian-recover@1`, roster bounds (`2..16`), pinned `{ person, keylog }` heads, full-suite + hardware floor, hold-vs-sign eligibility, zero-credit shared keys, `next: []`, `missingGuardians`, unsupported suites, and `mergeLogs` guardian fork freezes |
| `release-policy-v1.json` | `8` canonical policies (`policy1:`), `26` `policyProblem` rejections, `11` valid releases (`stmt1:`), `10` refused releases, `19` `policyVersions` checks, freshness matrix, reader checks, and UTF-8 `keyOrder` |
| `kept-chain-v1.json` | `5` chained releases, `10` device-removal kept-chain `verifyRelease` cases, and `4` `chainAfter` unit cases |
| `policy-rotation-v1.json` | `41` end-to-end `mergeLogs` + `followPolicy` + `checkRotation`/`checkResolve` cases (L1/L2/L3, excuses, contested resolves, rivals, stale checkpoints, cut races) |
| `tree1-v1.json` | `17` valid trees, `119` refused trees/listings (all 24 `TreeFaultCode` values, cross-OS fold collisions, Windows/Git names), and `92` `tar` archive vectors (pinned to Unicode 16.0 data SHA-256 `6217dddc...`) |

---

## Part B: Clean-Room XP Scapes Node Specification (`xpscapes-node@1`)

Reference implementation: [`apps/node/src/`](../../apps/node/src/) and [`apps/node/service.mjs`](../../apps/node/service.mjs).

### B.1 Node Identity, Defaults, Rate Limits, and Security Headers

- **Protocol tag:** `"xpscapes-node@1"`. Default listen address: `127.0.0.1:4180`.
- **Node keypair:** Persistent Ed25519 key PEM stored **outside** `dataDir`. `nodeKey = nodekey1:<domainSha256("xpscapes:nodekey1", spkiDer)>`.
- **Response headers (every response):**
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `Cross-Origin-Resource-Policy: cross-origin`
  - CORS (when enabled, default `*`): `Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS, HEAD`, `Access-Control-Allow-Headers: Content-Type, X-XP-Auth`.
- **Default operational caps (`config.ts`, `owners.ts`, `releases-service.ts`, `rate-limit.ts`):**

| Limit | Default Value | Config / Constant |
| --- | --- | --- |
| Max JSON request body | `16 MiB` (`16,777,216` B) | `DEFAULT_MAX_JSON_BYTES` |
| Max `.scape` package (`PUT /packages`) | `256 MiB` (`268,435,456` B) | `DEFAULT_MAX_PACKAGE_BYTES` |
| Max inline `packageBase64` (`POST /releases`) | `16 MiB` (`16,777,216` B) | `MAX_INLINE_PACKAGE_BYTES` |
| Max Vault object (`PUT /vault/:id`) | `64 MiB` (`67,108,864` B) | `DEFAULT_MAX_VAULT_BYTES` |
| Max Git push pack (`git-receive-pack`) | `256 MiB` (`268,435,456` B) | `DEFAULT_MAX_GIT_PUSH_BYTES` |
| Max owners file / preview trust file / proof | `2 MiB` (`2,097,152` B) | `MAX_OWNERS_FILE_BYTES`, `MAX_PROOF` |
| Upload ticket TTL (single-use) | `5 minutes` (`300,000` ms) | `UPLOAD_TICKET_TTL_MS` |
| Signed timestamp clock skew | `15 minutes` (`900,000` ms) | `DEFAULT_MAX_CLOCK_SKEW_MS` |
| Hardware FIDO2 requirement (`sk-*`) | `true` (`XPS_NODE_ALLOW_SOFTWARE_KEYS=1` disables) | `requireHardware` |
| Guardian advisory cooling-off hold | `48 hours` (range `48..72` h) | `guardianHoldHours` (`XPS_NODE_GUARDIAN_HOLD_HOURS`) |
| Per-IP write rate limit (`POST`/`PUT`) | `120 / min` (`16,384` LRU buckets, `0` disables) | `DEFAULT_RATE_LIMIT_PER_MINUTE` |
| Proxy IP trust modes (`trustProxy`) | `'none'` (TCP peer), `'forwarded'` (rightmost XFF), `'cloudflare'` (`CF-Connecting-IP`) | `XPS_NODE_TRUST_PROXY` |

### B.2 Complete HTTP API Surface

#### Discovery, Operator, Grants, and Tombstones

| Method & Path | Auth / Schema | Semantics & Status Codes |
| --- | --- | --- |
| `GET /api/v1/health` | Public | `200`: `{ ok, protocol: "xpscapes-node@1", origin, nodeKey, publicKeySpkiBase64, operator, capabilities[14], maxPackageBytes, maxGitPushBytes, maxVaultBytes, requireHardware, requireGrants, maxClockSkewMs }` |
| `GET /api/v1/metrics` | Public | `200`: uptime, object counts (`identities`, `repos`, `releases`, `expressions`, `vaultObjects`, `venues`), request stats |
| `GET /api/v1/catalog` | Public (`max-age=15`) | `200`: machine-readable node catalog of repos, latest releases, and expressions |
| `POST /api/v1/challenge` | Public (`<= 4 KiB` JSON) | `{ nonce }` (`^[A-Za-z0-9_-]{16,128}$`) -> `200` Ed25519 signature over `"xpscapes-node-challenge@1\0" \|\| csexp1` |
| `GET /api/v1/operator` | Public (`max-age=60`) | `200` operator statement or `404` |
| `POST /api/v1/operator` | `xpscapes-node-operator@1` | Max span `180d`, bound to `nodeKey` and optional `pinnedOperator` -> `201` |
| `GET /api/v1/tombstones` | Public (`max-age=30`) | `200`: `{ tombstones: [...] }` |
| `POST /api/v1/tombstones` | `xpscapes-node-tombstone@1` | Max `16 KiB` record; stores pin externally and immediately purges local `repo`, `vault`, or `venue` -> `201` (`{ ..., deleted }`) |
| `GET /api/v1/grants` | Public | `200`: `{ requireGrants, grants }` |
| `GET /api/v1/grants/:person` | Public | `200` grant view or `404` |
| `POST /api/v1/grants` | `xpscapes-host-grant@1` | Signed by node operator (`<= 64 KiB`, TTL `<= 365d`, quota `<= 1 TiB` / `256` repos; defaults `512 MiB` / `16` repos / `90d` TTL / `14d` read-only grace) -> `201` |

The 14 capabilities advertised by `GET /api/v1/health` are: `repos-meta`, `release-single`, `expressions-v2`, `expressions-multi-source`, `repo-create-proof`, `identity-vault-binding`, `node-identity-challenge`, `node-operator-statement`, `multi-branch-repos`, `host-grants`, `curated-venues`, `node-tombstones`, `policy-rotation`, and `source-tree`.

#### Git Smart HTTP, Signed Push Hooks, and Static Dumb-HTTP Mirror

- **`GET|POST /git/<name>.git/*`:** Mounts `git-http-backend` against bare repositories (`<name>.git`, lowercase `[a-z0-9][a-z0-9._-]*\.git`). Enforces tombstone refusal (`403`), guest quota lock on `git-receive-pack`, streaming body cap (`413`), and bare repo config:
  - `http.receivepack = true`, `transfer.unpackLimit = 1`, `receive.certNonceSeed = <random UUID>`, `receive.certNonceSlop = 30`, `gpg.format = ssh`, `gpg.ssh.allowedSignersFile = <bare>/xpscapes-signers`.
- **`pre-receive` hook contract:** MUST reject the push (exit `1`) unless:
  1. `GIT_PUSH_CERT_STATUS == "G"` and `GIT_PUSH_CERT_NONCE_STATUS == "OK"` and `GIT_PUSH_CERT_SIGNER` is non-empty (`git push --signed`).
  2. Every updated ref `<ref>` matches an exact line `<ref> <GIT_PUSH_CERT_SIGNER>` in `<bare>/xpscapes-owners`.
  3. When `XPS_MAX_REPO_BYTES` is set, expanded physical repo disk usage does not exceed the quota.
  4. **Fail-closed rotated owners:** `xpscapes-owners` is regenerated from TOP-step `followPolicy` owners per branch; any unresolved walk (`conflict`, `cannot-verify`, `invalid`) writes **zero** owners (`[]`) for that branch so removed genesis owners are never resurrected.
- **`post-receive` hook & `GET|HEAD /mirrors/<name>.git/*`:** Updates bare mirror copy + `git update-server-info`. The dumb-HTTP endpoint MUST strictly allow ONLY `HEAD`, `info/refs`, `objects/info/packs`, loose SHA-1/SHA-256 objects, and `.pack`/`.idx` files (regex `DUMB_HTTP_ALLOWED_RE`), returning `404` for `config`, `hooks/`, `xpscapes-owners`, `xpscapes-signers`, or any path traversal / symlink outside the mirror root.

#### Identity Key Log API

| Method & Path | Request / Rules | Status Codes |
| --- | --- | --- |
| `GET /api/v1/identities` | Lists stored verified identities | `200` |
| `GET /api/v1/identities/:person` | Returns stored identity by `keylog1:<64hex>`; includes `guardianHold: { url, pendingHead, finalAt, conflictAt }` when a pending recovery or guardian conflict exists (also included in `404` details when no identity is published yet) | `200`, `400`, `404` |
| `GET /api/v1/identities/:person/guardian-hold` | Returns `{ person, pending, conflict }` for a pending guardian recovery or recorded guardian conflict | `200`, `400`, `404` |
| `POST /api/v1/identities` | `{ log, vaultKeyBinding? }`; `1..128` entries (`<= 64 KiB` each, `<= 112` sigs each, sig `<= 32 KiB`, `<= 1 MiB` total sig text); verifies with `localGuardianReader` over locally stored identities; enforces `sk-*` when `requireHardware`; verifies optional `xpscapes-vault-key@1` binding | `201` (new), `200` (same / ahead update), `400` (invalid log, missing hardware, or `missingGuardians`), `409` (rollback, fork, or competing guardian recoveries), `423` (guardian recovery under advisory cooling-off hold) |

##### Node 48–72 h Advisory Cooling-Off Hold (`guardian-hold.ts`, `guardian-publication.ts`)

The node applies a **48 to 72 hour** advisory cooling-off hold (`DEFAULT_GUARDIAN_HOLD_HOURS = 48`, range `48..72`, configured via `guardianHoldHours` or `XPS_NODE_GUARDIAN_HOLD_HOURS`) before publishing any new `guardian-rotation` entry:

1. **Server-side publication advice only:** the hold is strictly a local node publication policy, never a core protocol or offline reader clock rule. Offline verifiers validate signed `guardian-rotation` histories immediately without consulting any wall clock.
2. **Pinned recovery deadline and HTTP `423`:** all identity publication paths (`POST /api/v1/identities`, federation sync, and operator evidence replacement) pass through `GuardianPublication.publish`. When a verified history adds one or more `guardian-rotation` entries (even if followed by ordinary rotations), the node pins a deadline `{ person, head, seq, submittedAt, finalAt, holdHours }` to each new recovery entry's exact ID, saves the signed prefix in the person's guardian notice without publishing it as the active identity, and returns HTTP `423` with `{ pendingGuardianRotation: { person, head, seq, submittedAt, finalAt, holdHours } }`. Re-submitting the same recovery keeps its original deadline; adding another `guardian-rotation` starts a new deadline bound to its own entry ID. Submitting the signed history again at or after `finalAt` publishes it (`200` or `201`) and clears `pending`.
3. **Public status inspection:** `GET /api/v1/identities/:person/guardian-hold` returns `{ person, pending, conflict }` (`404` when neither exists) so the owner, contacts, and monitors can inspect pending recoveries and forks before publication. `GET /api/v1/identities/:person` attaches a `guardianHold` summary pointer whenever a notice is active.
4. **Immediate owner preemption and public dual-history conflict:** if the owner submits a valid competing ordinary `rotation` that forks the pending recovery (`fork >= 0`, `recovery < fork`), the node publishes the owner's rotation **immediately**, clears `pending`, archives the pending branch as local operator evidence (`source: "guardian-hold"`), and publishes **both signed branches** in `conflict: { at, left, right }` on `GET /api/v1/identities/:person/guardian-hold`. Exposing both signed histories lets every reader detect the fork and freeze the key log under Rule L1.
5. **Competing guardian recoveries:** if two `guardian-rotation` paths fork each other (`recovery >= fork`), the node records both signed histories in `conflict` and operator evidence (`source: "guardian-conflict"`), marks `contestedAt`, and rejects with HTTP `409` unless an operator explicitly selects a branch after the hold expires.
6. **Bundled evidence gate (`verifyOffered`):** requests that bundle offered key logs (such as `/owners` or releases) accept a `guardian-rotation` only if the node has already published that exact recovery entry; otherwise verification fails with `cannot-verify` so bundled uploads cannot bypass the hold.

#### Repositories, Multi-Branch, and Owner Policy Rotation API

| Method & Path | Request / Rules | Status Codes |
| --- | --- | --- |
| `GET /api/v1/repos` | Lists non-tombstoned repositories | `200` |
| `POST /api/v1/repos` | Signed `xpscapes-repo-create@1` proof bound to node origin + clock skew; creates bare repo + mirror + access files | `201`, `400`, `403`, `409` (exists/locked) |
| `GET /api/v1/repos/:name` | Repo metadata + full release index | `200`, `404` |
| `GET /api/v1/repos/:name/meta` | Repo metadata enriched with active TOP-step `current: { policy, version, rotation, follow }` or `conflict` per branch | `200`, `404` |
| `GET /api/v1/repos/:name/branches` | Lists all branches and their latest release | `200`, `404` |
| `POST /api/v1/repos/:name/branches` | Signed `xpscapes-repo-branch@1` proof by active TOP-step root branch owner; refuses ambiguous branch/releaseBranch aliases | `201`, `400`, `403`, `404`, `409` |
| `GET /api/v1/repos/:name/owners[?branch=]` | Returns `{ repo, branch, changes, logs, forked, logsLeftOut? }` (`<= 2 MiB`, `no-store`); orders records per version as resolves -> dropped changes -> replacement changes so fresh mirrors reconstruct L2 excuses | `200`, `404`, `409`, `422` |
| `POST /api/v1/repos/:name/owners` | Exact 2-key JSON `{ record, logs }` (`<= 2 MiB`; `record <= 87,384` base64 chars; `<= 32` offered logs; `<= 64` stored records per branch). Verifies offered logs, L1-merges, runs `followPolicy`, checks release cut races, stores valid/conflict/retained evidence, refreshes Git access files | `200` (already stored), `201` (stored/valid/conflict/candidate), `400`, `403` (`invalid`), `404`, `409` (cut conflict with already-published release), `422` (`cannot-verify` with `need`, >2 MiB trust limit, or unapproved evidence) |

#### Releases, Upload Tickets, `sourceTree` Enforcement, and Shared Expressions

| Method & Path | Request / Rules | Status Codes |
| --- | --- | --- |
| `POST /api/v1/repos/:name/uploads` | `{ proof, later? }`; verifies fresh proof (`seq 0` or `next`/`resolved`) against active policy walk + requires `sourceTree`; issues single-use 5-min ticket `{ upload, manifest, manifestHex, expiresAt }` | `201`, `400`, `403`, `404`, `409` (freshness/operator conflict), `422` (`cannot-verify` / missing `sourceTree`) |
| `PUT /api/v1/repos/:name/packages/:manifestHex.scape?upload=<ticket>` | Streams raw `.scape` up to `min(maxPackageBytes, grantAllowance)`, runs `unpack(bytes, "sha256:" + manifestHex)`, atomically stages file | `201`, `400` (unpack/digest mismatch), `401` (missing `?upload`), `403` (expired/wrong ticket), `404`, `413` |
| `GET /api/v1/repos/:name/packages/:manifestHex.scape` | Serves published `.scape` by manifest digest (immutable cache) | `200`, `400`, `404` |
| `GET /api/v1/repos/:name/releases[?branch=&limit=50&cursor=<seq>]` | Paginated release list (`limit` `1..200`, `cursor >= 0`) | `200`, `400`, `404` |
| `GET /api/v1/repos/:name/releases/:idOrHex` | Single release entry by `stmt1:` ID or 64-hex suffix | `200`, `404` |
| `POST /api/v1/repos/:name/releases` | `{ proof, packageBase64?, later? }`. Full pipeline: (1) verify proof against walked policy + checkpoint (`200` on `same`, `409` on rollback/fork/jump/conflict); (2) verify commit hash algorithm matches bare Git repo and `git merge-base --is-ancestor <commit> refs/heads/<branch>` (`409`); (3) compute `tree1:` directly from bare Git objects (`readBareRepository`) and require `computed.tree === claim.sourceTree` (`422` missing, `409` mismatch/`TreeFault`, `503` git-old/timeout); (4) load inline (`<= 16 MiB`) or staged package and run `unpack(bytes, claim.manifest)`; (5) build preview trust (`<= 2 MiB`), extract `closure2:` expressions, atomically persist artifacts, delete staged file, commit index | `201`, `200` (idempotent `same`), `400`, `403`, `404`, `409`, `413`, `422`, `503` |
| `GET /api/v1/repos/:name/scapes/:releaseHex.scape` | Published `.scape` bytes (`application/octet-stream`, immutable) | `200`, `404` |
| `GET /api/v1/repos/:name/proofs/:releaseHex.proof.json` | Published proof JSON (immutable) | `200`, `404` |
| `GET /api/v1/repos/:name/trust/:releaseHex.trust.json` | Preview trust JSON (`public, max-age=60`) | `200`, `404` |
| `GET /api/v1/expressions[?repo=&entry=&summary=1&limit=&cursor=]` | Lists extracted `closure2:` shared expressions (`max-age=30`) | `200`, `400` |
| `GET /api/v1/expressions/:id[?summary=1]` | Fetches one `closure2:` shared expression (`max-age=30`) | `200`, `404` |

#### Curated Venues and Ciphertext-Only Vault Relay

| Method & Path | Auth / Rules | Status Codes |
| --- | --- | --- |
| `GET /api/v1/venues[?limit=&cursor=&includeExpired=1]` | Active venue directory (`no-store`; hides `scheduled` and tombstoned venues) | `200`, `400` |
| `GET /api/v1/venues/:venueId` | Latest active/expired venue issue (`no-store`) | `200`, `404` |
| `GET /api/v1/venues/:venueId/history[?limit=&cursor=]` | Paginated signed issue chain (`<= 2 MiB` response page) | `200`, `400`, `404`, `409`, `413` |
| `POST /api/v1/venues` | Signed `xpscapes-venue@1` data-only statement (`<= 64 KiB`, `<= 64` items, `<= 128` history, `<= 30d` span; zero executable code) | `201`, `400`, `403`, `409` |
| `GET /api/v1/vault/:id` | Raw opaque bytes for `cipher1:<64hex>` or `env1:<64hex>` (immutable) | `200`, `400`, `403` (tombstoned), `404` |
| `PUT /api/v1/vault/:id` | Requires `X-XP-Auth` header = base64 JSON `{ recordBytesBase64, signer }` (`<= 128 KiB` header, `<= 64 KiB` record) signed in `xpscapes-vault-put@1`, bound to node origin, listing `id` in `ids` (`1..128`), max 1h lease, hardware `sk-*` device if head has `sk-*`; enforces `SHA-256(body) === hex` (`<= 64 MiB`). Node NEVER inspects plaintext | `201` (stored), `200` (already existed), `400`, `401`, `403`, `413` |

### B.3 Mirror and Federation Sync Contract (`federation-service.ts`)

A mirroring node MUST treat every peer node as completely untrusted and re-verify every byte from scratch:

1. Fetch `GET /api/v1/repos/:name/meta` (`<= 2 MiB`). Refuse if `creationProof` is absent or malformed.
2. Fetch and verify every genesis policy owner's key log via `GET /api/v1/identities/:owner` (`<= 2 MiB` each) and register locally via L1-safe `identities.register`.
3. Verify the `xpscapes-repo-create@1` `creationProof` with `expectedOrigin: null` and `maxClockSkewMs: null` (preserving original multi-hop creation proofs) and verify EVERY field (`name`, `owner`, `branch`, `project`, `releaseBranch`, `policy.id`) matches `/meta`. Refuse conflicting local pins with `409`.
4. Sync the root branch's ownership history via `GET /api/v1/repos/:name/owners?branch=<root>` FIRST and resolve active TOP-step root owners.
5. For every additional branch in `meta.branches`, fetch any new owner key logs, verify its `xpscapes-repo-branch@1` proof against the active TOP-step root owners, apply locally, and sync its `/owners`.
6. Mirror bare Git commits from `<peer>/mirrors/<name>.git` with `http.followRedirects=false` for authorized refs only, then regenerate the local dumb-HTTP mirror.
7. For each branch, paginate `GET /api/v1/repos/:name/releases?limit=100&cursor=<seq>&branch=<releaseBranch>` (`<= 4 MiB` per page, strictly advancing cursor), prefetch pending `.proof.json` files (`<= 2 MiB` each, bounded concurrency e.g. `8`), fetch each `.scape` (`<= 256 MiB`), pass the remaining branch proofs as `later` (preserving kept-chain releases after device removals), and commit via the full local `releases.publish()` pipeline (including local bare-Git `tree1:` recomputation!).

---

## Part C: Clean-Room Harness / Player Specification

Reference implementations: [`packages/scape-core/`](../../packages/scape-core/), [`apps/player/`](../../apps/player/), [`tooling/cli/src/modules/mcp/`](../../tooling/cli/src/modules/mcp/).

### C.1 Content Loader, `XPSCAPES_SCAPE` Root Rule, and Local Live HTTP API

1. **Explicit Scape root rule (`content.ts`):**
   - `resolveScapeRoot(checkout, env)`: if `XPSCAPES_SCAPE` is non-empty after `.trim()`, resolve it against `checkout` (`XPSCAPES_SCAPE=.` selects a root-layout Scape checkout). Otherwise resolve `<checkout>/examples/first-light`.
2. **Content scanning & live folder:**
   - Walk `content/` recursively; refuse any symbolic link on `content/` or any descendant; accept only paths matching `isPackedPath("content/" + rel)`; fail if two files share the same stem across extensions.
   - Maintain `.scape-live/` (gitignored, plain folder, no symlinks) holding:
     - `session/` files for the 3 playback session words (`SESSION_NAMES = ['scene', 'look/palette', 'look/change']`), which override playback without altering tracked `.pal` files.
     - `history.ndjson`: append-only JSON-lines edit log (`v: 1`, `n`, UTC ISO-8601 ms `time`, `kind: "entry"|"media"|"release"`, `name`, `before`, `after`, `via: "live"|"tool"|"file"`, `by` label matching `/^[A-Za-z0-9][A-Za-z0-9 ._@:+-]{0,63}$/`, `MAX_LINE = 1 MiB`, `MAX_TEXT = 64 KiB`).
3. **Local live HTTP middleware (`/live/*` in `live-server.ts`):**
   - Enforce `localRequest` on every route: `Host` MUST match local bound host+port, `Sec-Fetch-Site` MUST be absent, `"same-origin"`, or `"none"`, and if `Origin` is present it MUST equal the server's exact origin (`403` otherwise).
   - Endpoints: `GET /live/all` (full `Snapshot`), `GET /live/events` (SSE initial `event: snapshot` + incremental JSON changes + `20 s` `: ping`), `GET /live/workspace`, `GET /live/address`, `GET /live/file/<rel>` (`X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `Accept-Ranges: bytes` 206 support), `PUT /live/entry/<name>` (with optional `If-None-Match: *` -> `412`), `PATCH /live/entry/<name>` (optimistic CAS `{ before, after, expected }` -> `409` on mismatch), `DELETE /live/entry/<name>`, `PUT /live/session/<name>`, `GET /live/history[?limit=&before=]`, `GET /live/history/text/<64hex>`, `PUT /live/undo/<n>`, `GET|PUT /live/dmx/config`, `PUT /live/dmx/frames`, `PUT /live/dmx/blackout`.

### C.2 Pure Evaluator and Control Extraction (`eval.ts`, `inspect.ts`, `forms.ts`)

- Evaluate numeric forms purely with `MAX_DEPTH = 24`, `MAX_STEPS = 100,000`, and per-evaluation entry memoization. On a broken `.pal` edit, keep the last valid AST active in playback and record the error message in `faults` (never crash playback).
- `inspect(texts, signals, assets)` returns `{ version: 1, entries }` with per-entry `reads`, `context`, `signals`, `usedBy`, `missing`, `fault`, and extracted `controls` (`id = "<entry>#<block>:<key>"`, source `span: { start, end }`, `min`, `max`, `step`, `unit`, `timing`, `current`). Sliders mutate source text strictly via AST spans (`sourceOf(text).change(...)`), preserving comments and formatting.

### C.3 WebGPU / Graphics Shader Uniform and Bind-Group Contract

Reference implementations: [`lib.wgsl`](../../packages/plugins/visuals/lib.wgsl), [`driver.ts`](../../apps/player/src/modules/visual/driver.ts), [`renderer.ts`](../../apps/player/src/modules/visual/renderer.ts), [`post.wgsl`](../../apps/player/src/modules/visual/post.wgsl).

#### Uniform Buffer `struct U` (`UNIFORM_FLOATS = 132`, `528` bytes = `33 × vec4f`)

| Float Offset | Field (`struct U`) | Components `(x, y, z, w)` |
| --- | --- | --- |
| `0..3` | `res_time` | `(canvasWidth, canvasHeight, sceneTime, realSeconds)` |
| `4..7` | `beat` | `(beatPhase 0..1, barPhase 0..1, playing 0\|1, bars)` |
| `8..11` | `hits` | `(kick, clap, hat, cymbala)` — decay `τ = (0.18, 0.22, 0.07, 0.40)` s |
| `12..15` | `tones` | `(bass, lyre, bassnote 0..1, lyrenote 0..1)` — decay `τ = (0.22, 0.50)` s |
| `16..19` | `levels` | `(level/rms, low, mid, high)` (`0..1`) |
| `20..23` | `trail` | `(look/trail, look/melt, look/trail-zoom, look/trail-turn)` |
| `24..27` | `look` | `(look/intensity, look/colour, look/warp, look/flash)` |
| `28..31` | `fx` | `(strobe 0\|1, blackout 0..1, rise 0..1, drop 0..1)` |
| `32..47` | `col0..col3` | 4 smoothed linear-RGB RGBA palette colors (`PALETTE_FADE_SECONDS = 0.8`) |
| `48..79` (`SLOTS_AT`) | `k: array<vec4f, 8>` | Up to `MAX_SLOTS = 32` CPU-evaluated entry/word slots |
| `80..127` (`IMAGES_AT`) | `img: array<vec4f, 12>` | Per texture `0..11`: `(aspect = w/h, frameCount, 0, 0)` |
| `128..131` (`CHANGE_AT`) | `change` | `(change^2, kind [0=fade, 1=melt, 2=zoom, 3=swirl], 0, 0)` (`CHANGE_SECONDS = 2.6`) |

#### Bind Group 0 Layout (15 Bindings)

| Binding | WGSL Identifier | Resource Type |
| --- | --- | --- |
| `0` | `u` | `var<uniform> U` (`528` bytes, fragment stage) |
| `1` | `imageSampler` | Linear filtering `sampler` |
| `2..13` | `tex0` .. `tex11` | `texture_2d_array<f32>` (`MAX_IMAGES = 12`; unused slots bound to `1×1` clear `rgba8unorm-srgb`) |
| `14` | `lastFrame` | `texture_2d<f32>` (ping-pong previous `rgba8unorm` offscreen frame) |

#### Rendering Pipeline Contract

1. Assemble WGSL module as `lib.wgsl + "\n" + compiledPictureWgsl + "\n" + post.wgsl`, exporting fullscreen triangle vertex `vs` and fragment `fs` calling `root(p)`.
2. Normalized coordinate space: `p = (frag.xy - 0.5 * res) / res.y * 2.0; p.y = -p.y;` (`y = +1` top, `y = -1` bottom, origin `(0, 0)` screen center).
3. Render into ping-pong offscreen `rgba8unorm` targets (`MAX_WIDTH = 2560`), cross-fading incoming compiled pipelines via GPU `constant` / `one-minus-constant` smoothstep blend while preserving existing `slots` and `images` indices so scene edits never flash black. Copy active offscreen target to the canvas swapchain.

### C.4 Audio Clock, Transport, Multi-Window Bus, and Live Audio VJ Mode

Reference implementations: [`transport.ts`](../../apps/player/src/modules/audio/_domain/transport.ts), [`engine.ts`](../../apps/player/src/modules/audio/engine.ts), [`analysis.ts`](../../apps/player/src/modules/audio/_domain/analysis.ts), [`bpm.ts`](../../apps/player/src/modules/audio/_domain/bpm.ts), [`input.ts`](../../apps/player/src/modules/audio/input.ts), [`bus.ts`](../../apps/player/src/lib/bus.ts).

1. **Sequencer clock & transport:**
   - Grid: `STEPS_PER_BEAT = 4`, `BEATS_PER_BAR = 4`, `STEPS_PER_BAR = 16`.
   - States: `stopped` (`step = 0`), `playing`, `paused`.
   - Primary clock runs in an `AudioWorkletNode` (`rave-clock`, routed to a zero-gain sink so WebKit keeps pulling frames) with a `250 ms` watchdog (`WORKLET_WATCHDOG_MS`) that fails over cleanly to `timerClock` (`LOOK_AHEAD_SECONDS = 0.1`, `CLOCK_INTERVAL_MS = 25`).
   - Swing delays odd 16th-note steps by `swing * stepSeconds * 0.5`.
2. **Multi-window sync bus (`BroadcastChannel('rave')`):**
   - Uses wall-clock milliseconds (`Date.now()`, never `performance.now()` which drifts across OS sleep) with per-window `look/delay` compensation.
   - Message union: `hello`, `fx`, `transport`, `step`, `hit`, `play`, `rise`, `drop`, `levels`, and `<1 ms` transient `entry` updates for rapid MIDI CC sweeps.
3. **Live Audio VJ Mode (`AudioInput`, `AudioAnalyzer`, `BeatClock`):**
   - Audio graph MUST terminate in a `0.0` gain sink (`MediaStreamSource -> inputGain (0.25..4.0) -> AnalyserNode (fftSize = 2048, smoothingTimeConstant = 0.0) -> zeroGain (0) -> destination`) with `echoCancellation`, `noiseSuppression`, and `autoGainControl` disabled and `channelCount: { ideal: 2 }`. External audio MUST NEVER be routed audibly to speakers.
   - Sample-rate-independent FFT bands: `low`/`bass` `30–180 Hz`, `mid` `180–2500 Hz`, `high` `2500–14000 Hz`; onset sub-bands: `kick` `35–150 Hz` (`250 ms` refractory), `clap` `400–2500 Hz` (`180 ms` refractory), `hat` `5000–14000 Hz` (`90 ms` refractory); `8 s` adaptive gain normalization and asymmetric smoothing (`14 ms` attack).
   - `BeatClock` supports `tap` (median of last 4–8 taps, `2,000 ms` reset, `60..200 BPM`), `auto` (`8 s` 60 Hz low-band flux autocorrelation over `90..180 BPM` with `118..152 BPM` club prior, parabolic interpolation, hysteresis, and `±4%` PLL phase pull on kicks), and `lock`.

### C.5 Capability Profile Matching (`capabilities.ts`)

Every harness declares its implemented capabilities via `playerProfile(profile, extra)`:

| Profile | Provided Capabilities |
| --- | --- |
| `'full'` | All 21 `voice/<name>@1`, `voice/synth@1`, `voice/sample@1`, `media/sound@1`, all 38 `layer/<name>@1`, `media/image@1`, `media/model@1`, `media/video@1` |
| `'audio-only'` | All 21 `voice/<name>@1`, `voice/synth@1`, `voice/sample@1`, `media/sound@1` |
| `'headless'` / `'hardware'` | Empty set plus caller-declared `extra` |

On loading `scape.pal`, run `compatibility(contract, provided)`:

- `missing = contract.requires \ provided`: if non-empty, the harness MUST refuse to play and report the missing capability IDs.
- `optional = (contract.used \ provided) \ contract.requires`: if non-empty, the harness MAY play with degraded output and MUST surface the unsupported optional capabilities.

### C.6 MCP Tool Surface (`tooling/cli/src/modules/mcp/`)

`xpscapes mcp [folder] [--label <text>]` exposes a local stdio JSON-RPC 2.0 MCP server (newline-delimited JSON on stdin/stdout, max message `1 MiB`, human logs strictly on stderr; accepts both MCP `initialize` handshake and MCP `2026-07-28` per-request metadata):

| Tool | Required Args | Optional Args | Contract |
| --- | --- | --- | --- |
| `scape_read` | — | — | Returns title, language, all entry texts, media names, session words, and per-entry parse faults |
| `scape_entry_read` | `name` | — | Returns the text of one entry (`NAME` regex) |
| `scape_entry_write` | `name`, `text` (`1..65536`, `\S`) | `create` (bool) | Writes whole entry; refuses existing when `create: true`; returns parse fault or `null` |
| `scape_entry_edit` | `name`, `before`, `after` | `expected` (`{ [name]: text }`) | Optimistic CAS replace; refuses with current text on conflict |
| `scape_entry_delete` | `name` | — | Removes entry file and records deletion in history |
| `scape_session_set` | `name` (`scene\|look/palette\|look/change`), `value` (`NAME\|null`) | — | Sets or clears a live playback session word |
| `scape_history` | — | `limit` (`1..500`, def `50`), `before` | Lists oldest-first edit history records (without full texts) |
| `scape_history_text` | `hash` (`sha256:<64hex>`) | — | Returns historical entry text by content hash |
| `scape_undo` | `record` (`int >= 1`) | — | Appends a new edit restoring the entry's text from before `record` (undo of undo = redo) |

Security boundary: the MCP server acquires a folder lock (5 s timeout), records `via: "tool"` and `by: label`, refuses to overwrite files that history cannot hold (non-UTF-8 or `> 64 KiB`), NEVER reads `~/.xpscapes` private identity files, and CANNOT sign or approve releases.
