# Formal verification of the XP Scapes protocol

The directory [`packages/protocol/formal/`](../packages/protocol/formal/) holds the Lean 4 formal verification suite for `@xpscapes/protocol`.
This suite uses pure Lean 4 core (`leanprover/lean4:v4.23.0`) with zero external dependencies and no Mathlib.
Every theorem compiles with zero `sorry` placeholders and zero custom axioms.

## Scope and trust boundary

The Lean 4 suite proves properties of the formal specification model.
The model consists of mathematical definitions written directly in Lean.
It does not prove compiler refinement from Lean to the TypeScript or Rust implementations.
As a result, the proofs establish that the protocol design invariants are sound over all finite inputs, sequences, and adversary key sets.

Independent layers test the shipped implementations against the same rules:

- Shared JSON test vectors (including [`scope-walk-v1.json`](../packages/protocol/test-vectors/scope-walk-v1.json)) define exact inputs and expected outputs.
- The TypeScript core test suite and the independent Rust conformance verifier run every vector.
- The Lean executable cross-check ([`extract-vectors.mjs`](../packages/protocol/formal/extract-vectors.mjs) and [`CheckVectors.lean`](../packages/protocol/formal/CheckVectors.lean)) feeds every case of `scope-walk-v1.json` into the Lean definitions in `XpScapes.Scope` and checks exact agreement with the vector outputs.

The proofs assume standard cryptographic hardness and deterministic decoding outside the model:

- SHA-256 and SHA-384 are collision-resistant.
- Verified SSHSIG signatures (`Ed25519`, `P-256`, `ML-DSA`) cannot be forged without the matching private key.
- Canonical `csexp1` decoding parses each record to one deterministic value.

The TypeScript core, the Rust conformance verifier, and the test vectors check parsing, canonical bytes, and cryptographic signatures.

## Package layout

| Path | Role |
| --- | --- |
| [`packages/protocol/formal/lean-toolchain`](../packages/protocol/formal/lean-toolchain) | Pins Lean to `leanprover/lean4:v4.23.0`. |
| [`packages/protocol/formal/lakefile.toml`](../packages/protocol/formal/lakefile.toml) | Defines the `XpScapes` Lake library with zero external packages. |
| [`packages/protocol/formal/lake-manifest.json`](../packages/protocol/formal/lake-manifest.json) | Records the empty package list (`"packages": []`) for offline builds. |
| [`packages/protocol/formal/XpScapes.lean`](../packages/protocol/formal/XpScapes.lean) | Imports all four theorem modules. |
| [`packages/protocol/formal/XpScapes/Checkpoint.lean`](../packages/protocol/formal/XpScapes/Checkpoint.lean) | Proves checkpoint monotonicity and fork-settlement safety (8 theorems). |
| [`packages/protocol/formal/XpScapes/KeyLog.lean`](../packages/protocol/formal/XpScapes/KeyLog.lean) | Proves key log genesis pinning, length bounds, revocation finality, and recovery isolation (8 theorems). |
| [`packages/protocol/formal/XpScapes/Policy.lean`](../packages/protocol/formal/XpScapes/Policy.lean) | Proves ownership threshold bounds, handover quorum safety, and `followPolicy` chain invariants (8 theorems). |
| [`packages/protocol/formal/XpScapes/Scope.lean`](../packages/protocol/formal/XpScapes/Scope.lean) | Proves `xpscapes-delegation@1` six-branch checkpoint safety, head signature pooling with missing-keylog shared-key disqualification, and holder-relative head ranking and pruning (19 theorems). |
| [`packages/protocol/formal/VerifyAxioms.lean`](../packages/protocol/formal/VerifyAxioms.lean) | Runs `#print axioms` on all 43 mechanized theorems. |
| [`packages/protocol/formal/extract-vectors.mjs`](../packages/protocol/formal/extract-vectors.mjs) | Decodes `scope-walk-v1.json` and runs only out-of-model parsing, hashing, signature checks, and walks. |
| [`packages/protocol/formal/CheckVectors.lean`](../packages/protocol/formal/CheckVectors.lean) | Executes `XpScapes.Scope` definitions on every case of `scope-walk-v1.json` and checks exact agreement. |
| [`packages/protocol/formal/verify.sh`](../packages/protocol/formal/verify.sh) | Runs the source scan, `lake build`, the axiom audit, and the vector cross-check in one command. |

## How to run verification

Install `elan`, the `leanprover/lean4:v4.23.0` toolchain, and Node.js 24 or later.
Run the full verification script from the repository root:

```bash
packages/protocol/formal/verify.sh
```

You can also run each step by hand inside `packages/protocol/formal/`:

1. Scan the Lean source files for forbidden tokens:

   ```bash
   grep -rnE '(^|[^[:alnum:]_])(sorry|axiom)([^[:alnum:]_]|$)' XpScapes/ XpScapes.lean CheckVectors.lean
   ```

2. Build all Lean modules and prove every theorem:

   ```bash
   cd packages/protocol/formal
   lake build
   ```

3. Print the axiom dependencies of every theorem:

   ```bash
   lake env lean VerifyAxioms.lean
   ```

4. Cross-check `XpScapes.Scope` against `packages/protocol/test-vectors/scope-walk-v1.json`:

   ```bash
   node extract-vectors.mjs | lake env lean --run CheckVectors.lean
   ```

A clean run meets four conditions:

- The `grep` command prints no lines.
- `lake build` exits with code `0`, zero errors, and zero warnings.
- `VerifyAxioms.lean` lists only Lean 4 core axioms (`propext`, `Classical.choice`, `Quot.sound`) and never `sorryAx`.
- `CheckVectors.lean` exits with code `0` and reports agreement on every case in `scope-walk-v1.json`.

## Theorem-to-implementation map

### Checkpoint monotonicity and fork settlement (`XpScapes/Checkpoint.lean`)

Models `Checkpoint`, `Release`, `acceptRelease`, and `acceptReleases`.

- **TypeScript:** [`packages/protocol/src/modules/release/_domain/release.ts`](../packages/protocol/src/modules/release/_domain/release.ts) (`verifyRelease` freshness classification and conflict guard) and [`packages/protocol/src/modules/release/_domain/scope.ts`](../packages/protocol/src/modules/release/_domain/scope.ts) (`checkpointMoves`).
- **Rust:** [`packages/protocol/conformance/rust/src/release_policy.rs`](../packages/protocol/conformance/rust/src/release_policy.rs) (`evaluate_freshness`, `checkpoint_moves`).

| Theorem | Safety invariant proved |
| --- | --- |
| `checkpoint_reaccept_idempotent` | Accepting the same `(id, sequence)` returns `.ok cp` without modifying the checkpoint. |
| `checkpoint_sequence_monotone` | Every accepted transition keeps `cp.sequence ≤ next.sequence`, and requires `cp.sequence < next.sequence` when `next.id ≠ cp.id`. |
| `checkpoint_no_rollback` | Any release with `rel.sequence < cp.sequence` returns `.error (.rollback ...)`. |
| `checkpoint_no_gap` | Any release with `rel.sequence > cp.sequence + 1` returns `.error (.gap ...)`. |
| `checkpoint_fork_rejected_same_seq` | Any release with `rel.sequence = cp.sequence` and `rel.id ≠ cp.id` returns `.error (.sameSeqFork ...)`. |
| `checkpoint_fork_settlement_binds_old_id` | Any accepted release at `cp.sequence + 1` either chains `rel.prev = some cp.id` or names both `cp.id` and `prevId` in `rel.resolves` with `rel.resolves.length ≥ 2`. |
| `checkpoint_chain_monotone` | Any valid release list keeps `start.sequence ≤ finish.sequence`. |
| `checkpoint_chain_bounded_advance` | Any valid release list keeps `finish.sequence ≤ start.sequence + rels.length`. |

### Key log revocation finality and recovery isolation (`XpScapes/KeyLog.lean`)

Models `KeyRole`, `KeyLogEntry`, `KeyLogState`, `MAX_KEYLOG_ENTRIES` (`128`), `initKeyLog`, `stepKeyLog`, and `validKeyLog`.

- **TypeScript:** [`packages/protocol/src/modules/identity/_domain/keylog.ts`](../packages/protocol/src/modules/identity/_domain/keylog.ts) (`MAX_LOG_ENTRIES`, `verifyLog`, `signerAt`, `mergeLogs`).
- **Rust:** [`packages/protocol/conformance/rust/src/release_policy.rs`](../packages/protocol/conformance/rust/src/release_policy.rs) (`MAX_LOG_ENTRIES`, `verify_log`, `signer_at`, `merge_logs`).
- **Contract:** [`docs/packages/protocol/policy-change.md`](packages/protocol/policy-change.md).

| Theorem | Safety invariant proved |
| --- | --- |
| `keylog_genesis_pins_person_id` | Valid rotations never change `personId`; it stays equal to `genesis.id`. |
| `keylog_length_bounded` | Every valid key log satisfies `state.count ≤ 128`. |
| `keylog_revoked_disjoint_active` | Revoked device keys are disjoint from active devices, stay revoked forever, and cannot validly sign a later entry. |
| `keylog_revoked_never_reactivated` | Any valid continuation keeps every revoked key in `revokedDevices` and out of `activeDevices`. |
| `keylog_revoked_cannot_sign_later` | No key in `st.revokedDevices` can appear in `e.signers` of a valid rotation step. |
| `keylog_recovery_disjoint_devices` | Current and historical recovery keys stay disjoint from active and revoked device keys across every valid step. |
| `keylog_device_compromise_cannot_forge_recovery` | A set of compromised device keys with zero recovery keys can never satisfy `stepKeyLog`. |
| `keylog_role_unambiguous` | Every key in a valid state maps to one unambiguous `KeyRole` (`.device` or `.recovery`). |

### Threshold ownership and handover safety (`XpScapes/Policy.lean`)

Models `OwnerPolicy`, `HandoverStep`, `MAX_POLICY_OWNERS` (`16`), `validPolicy`, `stepPolicy`, and `followPolicyChain`.

- **TypeScript:** [`packages/protocol/src/modules/release/_domain/policy.ts`](../packages/protocol/src/modules/release/_domain/policy.ts) (`policyProblem`, `policyStep`) and [`packages/protocol/src/modules/release/_domain/rotation.ts`](../packages/protocol/src/modules/release/_domain/rotation.ts) (`checkRotation`, `followPolicy`).
- **Rust:** [`packages/protocol/conformance/rust/src/release_policy.rs`](../packages/protocol/conformance/rust/src/release_policy.rs) (`policy_problem`, `policy_step`) and [`packages/protocol/conformance/rust/src/rotation.rs`](../packages/protocol/conformance/rust/src/rotation.rs) (`check_rotation`, `follow_policy`).
- **Contract:** [`docs/packages/protocol/policy-change.md`](packages/protocol/policy-change.md).

| Theorem | Safety invariant proved |
| --- | --- |
| `policy_threshold_bounds` | Every valid policy satisfies `1 ≤ p.threshold ≤ p.owners.length`. |
| `policy_owners_nodup_and_bounded` | Every valid policy has pairwise-distinct owners and `1 ≤ p.owners.length ≤ 16`. |
| `policy_handover_requires_old_quorum` | A minority of old owners (`< old.threshold`) combined with 100% of disjoint proposed new owners can never pass `stepPolicy`. |
| `policy_chain_preserves_first` | Every policy in a valid `followPolicyChain` keeps `firstId = first.id`. |
| `policy_chain_version_monotone` | Every adjacent pair and ordered pair `(i < j)` in a valid walk strictly increases `version`. |
| `policy_step_version_monotone` | Every single accepted `stepPolicy` transition satisfies `old.version < next.version`. |
| `policy_chain_prev_binding` | Every non-initial step in a valid walk binds `walk[i + 1].prev = some walk[i].id`. |
| `policy_step_prev_binding` | Every single accepted `stepPolicy` transition binds `next.prev = some old.id`. |

### Scoped delegation `xpscapes-delegation@1` safety (`XpScapes/Scope.lean`)

Models three parts of scoped delegation directly from the protocol specification:

- **Checkpoint grant check:** `ReaderScopeState`, `HeldScopeRecord`, `CheckpointRootOutcome`, `checkCheckpointRoot`, and `emitsReset`, matching the exact six-branch order of `checkpointRows` in `scope-check.ts`.
- **Head signature pooling:** `SignerKeyStatus`, `HeadSignature`, `participatesInPool`, `eligibleToCount`, `isSharedKey`, `poolHeadSigners`, `poolMissingSigners`, and `poolApprovalCount`, matching `countedSigners` in `scope-heads.ts`.
- **Holder-relative head ranking and two-round pruning:** `HeadRank` (`unmet > current > stale`), `HolderView`, `ScopeHead`, `holderRank`, `headBefore`, `pruneSet`, and `keepHeads` (2 per signer set, 16 per root), matching `headRank` and `keepHeads` in `scope-heads.ts`.

- **Contract:** [`docs/packages/protocol/scope.md`](packages/protocol/scope.md) and [`docs/packages/protocol/policy-change.md`](packages/protocol/policy-change.md) ("One device key, one person").
- **TypeScript:** [`packages/protocol/src/modules/release/_domain/scope-check.ts`](../packages/protocol/src/modules/release/_domain/scope-check.ts), [`packages/protocol/src/modules/release/_domain/scope-heads.ts`](../packages/protocol/src/modules/release/_domain/scope-heads.ts), [`packages/protocol/src/modules/release/_domain/scope-walk.ts`](../packages/protocol/src/modules/release/_domain/scope-walk.ts), and [`packages/protocol/src/modules/release/_domain/shared.ts`](../packages/protocol/src/modules/release/_domain/shared.ts) (`sharedKeys`).
- **Rust:** [`packages/protocol/conformance/rust/src/scope.rs`](../packages/protocol/conformance/rust/src/scope.rs) and [`packages/protocol/conformance/rust/src/devices.rs`](../packages/protocol/conformance/rust/src/devices.rs) (`independent_with`).
- **Executable vector cross-check:** [`packages/protocol/test-vectors/scope-walk-v1.json`](../packages/protocol/test-vectors/scope-walk-v1.json) checked by [`CheckVectors.lean`](../packages/protocol/formal/CheckVectors.lean).

| Theorem | Safety invariant proved |
| --- | --- |
| `scope_checkpoint_segment_proceeds` | Any checkpoint grant that opened a segment on the reader's chain (open or later closed by a revoke) yields `.proceed` and never emits a reset. |
| `scope_withholding_never_resets` | Any held scope record with `rootVersion > reader.rootTop` yields `.cannotVerify .rootChange` (`D-NONE`), never `.dropped`, and never emits a reset. |
| `scope_checkpoint_partial_view_cannot_verify` | Any held scope record at `rootVersion ≤ reader.rootTop` that is short of threshold with `approvals + missingOwners ≥ threshold` yields `.cannotVerify .keyLogs` (`D-NONE`) and never emits a reset. |
| `scope_checkpoint_missing_record_cannot_verify` | Any unheld checkpoint grant ID yields `.cannotVerify .record` (`D-NONE`) and never emits a reset. |
| `scope_checkpoint_non_scope_bytes_invalid` | Held bytes that are not a valid scope record of this root and scope yield `.invalid` (`D-RELEASE`), never `.dropped` or `.proceed`, and never emit a reset. |
| `scope_checkpoint_only_dropped_emits_reset` | Only the dropped-record branch (`.dropped`, `D-DROPPED`) emits a reset; the other five branches never emit a reset. |
| `scope_head_pool_one_vote_per_person` | `poolHeadSigners` returns a duplicate-free list of authorized persons, each backed by a valid, active-in-log, non-shared signature. |
| `scope_single_person_cannot_meet_two_threshold` | When every pooled signature belongs to one person, `poolApprovalCount` is at most `1` and stays strictly below any `threshold ≥ 2`. |
| `scope_shared_key_disqualified` | Any device key with participating valid signatures (`activeInLog` or `missingLog`) for two distinct authorized persons satisfies `isSharedKey = true`. |
| `scope_missing_keylog_signer_excluded` | Any signer whose key log the holder lacks never appears in `poolHeadSigners`. |
| `scope_missing_keylog_never_increases_count` | Appending missing-keylog signatures can never add a counted signer and never increases `poolApprovalCount`. |
| `scope_shared_key_active_and_missing_disqualified` | A key shared between an active-keylog signer and a missing-keylog signer satisfies `isSharedKey = true` and contributes zero votes (neither signer counts through that key). |
| `scope_holder_ignores_foreign_scopes` | Adding, removing, or modifying items for scopes the holder does not follow never changes `holderRank`. |
| `scope_foreign_scopes_preserve_keepHeads` | Modifying only unfollowed-scope items across a list of heads leaves `keepHeads` unchanged in membership and service order. |
| `scope_unmet_outranks_current_and_stale` | Any `unmet` head strictly outranks every `current` and `stale` head under `headBefore`, regardless of `expires`. |
| `scope_unmet_not_evicted_by_old_heads` | Inside one signer set with distinct IDs, an `unmet` head always survives `pruneSet` (top 2) when at most one other head is `unmet`, and ranks strictly first when all other heads are `current` or `stale`. |
| `scope_two_old_heads_cannot_evict_unmet` | Inside one signer set, two old `current` or `stale` heads with arbitrarily later `expires` can never evict an `unmet` head from `keepHeads`; the `unmet` head stays first. |
| `scope_keepHeads_per_set_bounded` | `keepHeads` keeps at most `2` heads for any counted-signer set. |
| `scope_keepHeads_per_root_bounded` | `keepHeads` keeps at most `16` heads in total for a root. |
