# Formal verification of the XP Scapes protocol

The directory [`packages/protocol/formal/`](../packages/protocol/formal/) holds the Lean 4 formal verification suite for `@xpscapes/protocol`.
This suite uses pure Lean 4 core (`leanprover/lean4:v4.23.0`) with zero external dependencies and no Mathlib.
Every theorem compiles with zero `sorry` placeholders and zero custom axioms.

## Scope and trust boundary

The Lean 4 suite models the pure state machines and authorization rules of XP Scapes.
It proves safety invariants over all possible finite inputs, sequences, and adversary key sets.

The proofs assume standard cryptographic hardness outside the model:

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
| [`packages/protocol/formal/XpScapes/Checkpoint.lean`](../packages/protocol/formal/XpScapes/Checkpoint.lean) | Proves checkpoint monotonicity and fork-settlement safety. |
| [`packages/protocol/formal/XpScapes/KeyLog.lean`](../packages/protocol/formal/XpScapes/KeyLog.lean) | Proves key log genesis pinning, length bounds, revocation finality, and recovery isolation. |
| [`packages/protocol/formal/XpScapes/Policy.lean`](../packages/protocol/formal/XpScapes/Policy.lean) | Proves ownership threshold bounds, handover quorum safety, and `followPolicy` chain invariants. |
| [`packages/protocol/formal/XpScapes/Scope.lean`](../packages/protocol/formal/XpScapes/Scope.lean) | Proves `xpscapes-delegation@1` withholding safety, head signature pooling, and holder-relative ranking. |
| [`packages/protocol/formal/VerifyAxioms.lean`](../packages/protocol/formal/VerifyAxioms.lean) | Runs `#print axioms` on all 30 mechanized theorems. |
| [`packages/protocol/formal/verify.sh`](../packages/protocol/formal/verify.sh) | Runs the source scan, `lake build`, and the axiom audit in one command. |

## How to run verification

Install `elan` and the `leanprover/lean4:v4.23.0` toolchain.
Then run the full verification script from the repository root:

```bash
packages/protocol/formal/verify.sh
```

You can also run each step by hand inside `packages/protocol/formal/`:

1. Build all Lean modules and prove every theorem:

   ```bash
   cd packages/protocol/formal
   lake build
   ```

2. Print the axiom dependencies of every theorem:

   ```bash
   lake env lean VerifyAxioms.lean
   ```

3. Scan the theorem modules for forbidden tokens:

   ```bash
   grep -rn "sorry\|axiom " XpScapes/
   ```

A clean run meets three conditions:

- `lake build` exits with code `0`, zero errors, and zero warnings.
- `VerifyAxioms.lean` lists only Lean 4 core axioms (`propext`, `Classical.choice`, `Quot.sound`) and never `sorryAx`.
- The `grep` command prints no lines.

## Theorem-to-implementation map

### 1. Checkpoint monotonicity and fork settlement (`XpScapes/Checkpoint.lean`)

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

### 2. Key log L1/L2/L3 and recovery isolation (`XpScapes/KeyLog.lean`)

Models `KeyRole`, `KeyLogEntry`, `KeyLogState`, `MAX_KEYLOG_ENTRIES` (`128`), `initKeyLog`, `stepKeyLog`, and `validKeyLog`.

- **TypeScript:** [`packages/protocol/src/modules/identity/_domain/keylog.ts`](../packages/protocol/src/modules/identity/_domain/keylog.ts) (`MAX_LOG_ENTRIES`, `verifyLog`, `signerAt`, `mergeLogs`).
- **Rust:** [`packages/protocol/conformance/rust/src/release_policy.rs`](../packages/protocol/conformance/rust/src/release_policy.rs) (`MAX_LOG_ENTRIES`, `verify_log`, `signer_at`, `merge_logs`).
- **Contract:** [`docs/packages/protocol/policy-change.md`](packages/protocol/policy-change.md).

| Theorem | Safety invariant proved |
| --- | --- |
| `keylog_genesis_pins_person_id` | Valid rotations never change `personId`; it stays equal to `genesis.id`. |
| `keylog_length_bounded` | Every valid key log satisfies `state.count ≤ 128`. |
| `keylog_revoked_disjoint_active` | Revoked device keys are disjoint from active devices, stay revoked forever, and cannot validly sign a later entry (L1). |
| `keylog_revoked_never_reactivated` | Any valid continuation keeps every revoked key in `revokedDevices` and out of `activeDevices`. |
| `keylog_revoked_cannot_sign_later` | No key in `st.revokedDevices` can appear in `e.signers` of a valid rotation step. |
| `keylog_recovery_disjoint_devices` | Current and historical recovery keys stay disjoint from active and revoked device keys across every valid step (L3). |
| `keylog_device_compromise_cannot_forge_recovery` | A set of compromised device keys with zero recovery keys can never satisfy `stepKeyLog` (L3). |
| `keylog_role_unambiguous` | Every key in a valid state maps to one unambiguous `KeyRole` (`.device` or `.recovery`). |

### 3. Threshold ownership and handover safety (`XpScapes/Policy.lean`)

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

### 4. Scoped delegation `xpscapes-delegation@1` safety (`XpScapes/Scope.lean`)

Models `CheckpointSegment`, `ReaderScopeState`, `checkCheckpointRoot`, `HeadSignature`, `poolHeadSigners`, `RankedHead`, and `holderRank`.

- **Contract:** [`docs/packages/protocol/scope.md`](packages/protocol/scope.md) and [`docs/packages/protocol/policy-change.md`](packages/protocol/policy-change.md) ("One device key, one person").
- **TypeScript:** [`packages/protocol/src/modules/release/_domain/scope.ts`](../packages/protocol/src/modules/release/_domain/scope.ts), [`packages/protocol/src/modules/release/_domain/scope-records.ts`](../packages/protocol/src/modules/release/_domain/scope-records.ts), and [`packages/protocol/src/modules/release/_domain/shared.ts`](../packages/protocol/src/modules/release/_domain/shared.ts) (`sharedKeys`).
- **Rust:** [`packages/protocol/conformance/rust/src/scope.rs`](../packages/protocol/conformance/rust/src/scope.rs) and [`packages/protocol/conformance/rust/src/devices.rs`](../packages/protocol/conformance/rust/src/devices.rs) (`independent_with`).

| Theorem | Safety invariant proved |
| --- | --- |
| `scope_withholding_never_resets` | When `seg.rootVersion > reader.rootTop`, `checkCheckpointRoot` returns `.cannotVerify` and never `.dropped` or `.reset`. |
| `scope_head_pool_one_vote_per_person` | `poolHeadSigners` returns a duplicate-free list of authorized persons, each backed by a valid non-shared signature. |
| `scope_single_person_cannot_meet_two_threshold` | When every pooled signature belongs to one person, the counted approval length is at most `1` and stays strictly below any `threshold ≥ 2`. |
| `scope_shared_key_disqualified` | Any device key with valid signatures for two distinct persons satisfies `isSharedKey = true` and counts for neither person. |
| `scope_single_holder_ignores_foreign_scope` | A single-scope holder assigns equal `holderRank` to any two heads whose `ownScope` entries match, regardless of foreign scopes. |
| `scope_foreign_fresher_cannot_outrank_own_scope` | Adding arbitrarily fresh foreign-scope entries to `backupHead` never lets it outrank a strictly fresher `ownHead` on `ownScope`. |
