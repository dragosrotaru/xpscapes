/-!
# Scoped Delegation (`xpscapes-delegation@1`) Safety Theorems

Formalizes the core safety invariants of XP Scapes scoped delegation (`xpscapes-delegation@1`):
- Documentation: `docs/packages/protocol/scope.md` and `docs/packages/protocol/policy-change.md`
  ("One device key, one person").
- TypeScript: `packages/protocol/src/modules/release/_domain/scope-check.ts`,
  `packages/protocol/src/modules/release/_domain/scope-heads.ts`,
  `packages/protocol/src/modules/release/_domain/scope-walk.ts`, and
  `packages/protocol/src/modules/release/_domain/shared.ts` (`sharedKeys`).
- Rust: `packages/protocol/conformance/rust/src/scope.rs` and
  `packages/protocol/conformance/rust/src/devices.rs` (`independent_with`).

This module proves properties of the formal protocol specification model in pure Lean 4 core
(zero external dependencies, no Mathlib, completely machine-checked):
1. Checkpoint grant check (`checkCheckpointRoot`): exact six-branch decision order matching
   `checkpointRows` in `scope-check.ts`, proving that withholding newer root changes or key logs
   never resets a checkpoint and that only the dropped-record branch emits a reset.
2. Head signature pooling (`poolHeadSigners`, `isSharedKey`): one vote per distinct authorized
   person, missing-keylog signers participate in shared-key disqualification while never counting
   toward approval thresholds, and any key shared across an active signer and a missing-keylog
   signer contributes zero votes.
3. Holder-relative head ranking and two-round pruning (`holderRank`, `keepHeads`): faithful
   `unmet > current > stale` priority, foreign-scope irrelevance, anti-eviction of an `unmet`
   head against arbitrarily long-lived `current` or `stale` heads under the 2-per-set cap, and
   exact cardinality bounds of at most 2 heads per counted-signer set and 16 heads per root.
-/

namespace XpScapes.Scope

/-- Canonical statement identifier (`stmt1:<64 hex>`). -/
abbrev StatementId := String

/-- Canonical person identifier (`keylog1:<64 hex>`). -/
abbrev PersonId := String

/-- Canonical device key line. -/
abbrev KeyId := String

/-- Canonical scope identifier pairing project and branch (e.g. `software:cli/main`). -/
abbrev ScopeId := String

/-! ## Generic List Helpers -/

private theorem nodup_length_le_of_subset {α : Type} [DecidableEq α]
    (l1 l2 : List α) (hNodup : l1.Nodup) (hSub : ∀ x ∈ l1, x ∈ l2) :
    l1.length ≤ l2.length := by
  induction l1 generalizing l2 with
  | nil => simp
  | cons x rest ih =>
    rw [List.nodup_cons] at hNodup
    have hxIn : x ∈ l2 := hSub x (List.mem_cons_self ..)
    have hRestSub : ∀ y ∈ rest, y ∈ l2.erase x := by
      intro y hy
      have hyIn : y ∈ l2 := hSub y (List.mem_cons_of_mem x hy)
      have hNe : y ≠ x := fun hEq => hNodup.1 (hEq ▸ hy)
      exact (List.mem_erase_of_ne hNe).mpr hyIn
    have hEraseLen : (l2.erase x).length = l2.length - 1 := List.length_erase_of_mem hxIn
    have hPos : 0 < l2.length := List.length_pos_of_mem hxIn
    have ihLen := ih (l2.erase x) hNodup.2 hRestSub
    simp only [List.length_cons]
    omega

private theorem filter_take_length_le {α : Type} (p : α → Bool) (n : Nat) (l : List α) :
    ((l.take n).filter p).length ≤ (l.filter p).length := by
  induction l generalizing n with
  | nil => simp
  | cons x xs ih =>
    cases n with
    | zero => simp
    | succ k =>
      simp only [List.take_succ_cons, List.filter_cons]
      cases p x with
      | false => exact ih k
      | true =>
        exact Nat.succ_le_succ (ih k)

private theorem list_split_of_mem {α : Type} {x : α} {l : List α} (hx : x ∈ l) :
    ∃ before after, l = before ++ x :: after := by
  induction l with
  | nil => cases hx
  | cons y ys ih =>
    rw [List.mem_cons] at hx
    cases hx with
    | inl hEq =>
      subst hEq
      exact ⟨[], ys, rfl⟩
    | inr hTail =>
      rcases ih hTail with ⟨before, after, hEq⟩
      exact ⟨y :: before, after, by simp [hEq]⟩

/-! ## Part 1: Six-Branch Checkpoint Grant Check (`scope-check.ts`) -/

/-- Reason a checkpoint grant check returns `cannotVerify` (always with no reset). -/
inductive CheckpointNeedKind where
  /-- Held scope record has `rootVersion > reader.rootTop`; reader needs newer root changes. -/
  | rootChange
  /-- Held scope record at `rootVersion ≤ reader.rootTop` is short of threshold, and missing
      owner key logs can still complete approval. -/
  | keyLogs
  /-- Reader holds no bytes for the checkpoint grant ID; reader needs the record. -/
  | record
  deriving DecidableEq, Repr

/-- Exact decision of checking a checkpoint's grant ID against the reader's scope walk. -/
inductive CheckpointRootOutcome where
  /-- Branch (a): grant opened a segment on the reader's chain (open or later closed by a revoke). -/
  | proceed
  /-- Branches (b0), (b), (d): reader cannot verify the grant yet; never resets the checkpoint. -/
  | cannotVerify (need : CheckpointNeedKind)
  /-- Branch (c): held scope record of this root and scope not on the chain and neither above
      `rootTop` nor completable by missing key logs; emits a checkpoint reset (`D-DROPPED`). -/
  | dropped
  /-- Branch (e): reader holds bytes for the grant ID that are not a valid scope record of this
      root and scope; checkpoint is invalid (`D-RELEASE`), never resets the checkpoint. -/
  | invalid
  deriving DecidableEq, Repr

/-- True iff the checkpoint-grant check outcome emits a checkpoint reset. -/
def CheckpointRootOutcome.emitsReset : CheckpointRootOutcome → Bool
  | .dropped => true
  | .proceed => false
  | .cannotVerify _ => false
  | .invalid => false

/-- A held exact-form scope record (`scope-grant` or `scope-revoke`) of this root and scope,
    together with its approval count at `rootVersion` (used when `rootVersion ≤ reader.rootTop`). -/
structure HeldScopeRecord where
  id : StatementId
  rootVersion : Nat
  approvals : Nat
  missingOwners : Nat
  threshold : Nat
  deriving DecidableEq, Repr

/-- Reader's scope-walk view used by the checkpoint grant check (`checkpointRows` in `scope-check.ts`). -/
structure ReaderScopeState where
  /-- Top root policy version of the reader's root walk (`walk.rootSteps.length`). -/
  rootTop : Nat
  /-- Opener grant IDs of all segments on the reader's chain (both open and closed segments). -/
  segmentOpeners : List StatementId
  /-- Held exact-form scope records of this root and scope (`walk.records`). -/
  scopeRecords : List HeldScopeRecord
  /-- All statement IDs for which the reader holds raw bytes (`r.holds`). -/
  heldBytes : List StatementId
  deriving DecidableEq, Repr

/--
Check a stored checkpoint's grant ID against the reader's scope walk in the exact six-branch
decision order of `checkpointRows` (`scope-check.ts`):
- `(a)` Grant opened a segment on the reader's chain (even if closed by a later revoke) -> `.proceed`.
- `(b0)` Held scope record of this root and scope with `rootVersion > reader.rootTop` -> `.cannotVerify .rootChange`.
- `(b)` Held scope record at `rootVersion ≤ reader.rootTop`, short of threshold, where
  `approvals + missingOwners ≥ threshold` -> `.cannotVerify .keyLogs`.
- `(c)` Any other held scope record of this root and scope (omitted/unapproved grant, revoke,
  or renewal not on the chain) -> `.dropped` (the unique branch that emits a reset).
- `(d)` Not held at all -> `.cannotVerify .record`.
- `(e)` Held bytes that are not a valid scope record of this root and scope -> `.invalid`.
-/
def checkCheckpointRoot (grantId : StatementId) (reader : ReaderScopeState) :
    CheckpointRootOutcome :=
  if grantId ∈ reader.segmentOpeners then
    .proceed
  else
    match reader.scopeRecords.find? (fun rec => decide (rec.id = grantId)) with
    | some rec =>
      if rec.rootVersion > reader.rootTop then
        .cannotVerify .rootChange
      else if rec.approvals < rec.threshold && rec.approvals + rec.missingOwners ≥ rec.threshold then
        .cannotVerify .keyLogs
      else
        .dropped
    | none =>
      if !(grantId ∈ reader.heldBytes) then
        .cannotVerify .record
      else
        .invalid

/-- Branch (a): any grant that opened a segment on the reader's chain (whether open or closed
    by a later revoke) always yields `.proceed`, never `.dropped`, and never emits a reset. -/
theorem scope_checkpoint_segment_proceeds
    (grantId : StatementId) (reader : ReaderScopeState)
    (hOnChain : grantId ∈ reader.segmentOpeners) :
    checkCheckpointRoot grantId reader = .proceed ∧
    checkCheckpointRoot grantId reader ≠ .dropped ∧
    (checkCheckpointRoot grantId reader).emitsReset = false := by
  unfold checkCheckpointRoot
  simp [hOnChain, CheckpointRootOutcome.emitsReset]

/-- Branch (b0): any held scope record with `rootVersion > reader.rootTop` (not on the chain)
    always yields `.cannotVerify .rootChange`, never `.dropped`, and never emits a reset. -/
theorem scope_withholding_never_resets
    (grantId : StatementId) (reader : ReaderScopeState) (rec : HeldScopeRecord)
    (hNotOnChain : grantId ∉ reader.segmentOpeners)
    (hRec : reader.scopeRecords.find? (fun r => decide (r.id = grantId)) = some rec)
    (hAhead : rec.rootVersion > reader.rootTop) :
    checkCheckpointRoot grantId reader = .cannotVerify .rootChange ∧
    checkCheckpointRoot grantId reader ≠ .dropped ∧
    (checkCheckpointRoot grantId reader).emitsReset = false := by
  unfold checkCheckpointRoot
  simp [hNotOnChain, hRec, hAhead, CheckpointRootOutcome.emitsReset]

/-- Branch (b): a held scope record at `rootVersion ≤ reader.rootTop` that is short of threshold
    but can still reach threshold with missing owner key logs always yields `.cannotVerify .keyLogs`,
    never `.dropped`, and never emits a reset. -/
theorem scope_checkpoint_partial_view_cannot_verify
    (grantId : StatementId) (reader : ReaderScopeState) (rec : HeldScopeRecord)
    (hNotOnChain : grantId ∉ reader.segmentOpeners)
    (hRec : reader.scopeRecords.find? (fun r => decide (r.id = grantId)) = some rec)
    (hLeTop : rec.rootVersion ≤ reader.rootTop)
    (hShort : rec.approvals < rec.threshold)
    (hReachable : rec.approvals + rec.missingOwners ≥ rec.threshold) :
    checkCheckpointRoot grantId reader = .cannotVerify .keyLogs ∧
    checkCheckpointRoot grantId reader ≠ .dropped ∧
    (checkCheckpointRoot grantId reader).emitsReset = false := by
  unfold checkCheckpointRoot
  have hNotAhead : ¬ (rec.rootVersion > reader.rootTop) := by omega
  simp [hNotOnChain, hRec, hNotAhead, hShort, hReachable, CheckpointRootOutcome.emitsReset]

/-- Branch (d): a checkpoint grant ID for which the reader holds no bytes always yields
    `.cannotVerify .record`, never `.dropped`, and never emits a reset. -/
theorem scope_checkpoint_missing_record_cannot_verify
    (grantId : StatementId) (reader : ReaderScopeState)
    (hNotOnChain : grantId ∉ reader.segmentOpeners)
    (hNoRec : reader.scopeRecords.find? (fun r => decide (r.id = grantId)) = none)
    (hNotHeld : grantId ∉ reader.heldBytes) :
    checkCheckpointRoot grantId reader = .cannotVerify .record ∧
    checkCheckpointRoot grantId reader ≠ .dropped ∧
    (checkCheckpointRoot grantId reader).emitsReset = false := by
  unfold checkCheckpointRoot
  simp [hNotOnChain, hNoRec, hNotHeld, CheckpointRootOutcome.emitsReset]

/-- Branch (e): held bytes that are not a valid scope record of this root and scope always yield
    `.invalid`, never `.dropped` or `.proceed`, and never emit a reset. -/
theorem scope_checkpoint_non_scope_bytes_invalid
    (grantId : StatementId) (reader : ReaderScopeState)
    (hNotOnChain : grantId ∉ reader.segmentOpeners)
    (hNoRec : reader.scopeRecords.find? (fun r => decide (r.id = grantId)) = none)
    (hHeld : grantId ∈ reader.heldBytes) :
    checkCheckpointRoot grantId reader = .invalid ∧
    checkCheckpointRoot grantId reader ≠ .dropped ∧
    checkCheckpointRoot grantId reader ≠ .proceed ∧
    (checkCheckpointRoot grantId reader).emitsReset = false := by
  unfold checkCheckpointRoot
  simp [hNotOnChain, hNoRec, hHeld, CheckpointRootOutcome.emitsReset]

/-- Exact characterization of reset emission: only branch (c) (`.dropped`) ever emits a reset;
    branches (a), (b0), (b), (d), and (e) never emit a reset. -/
theorem scope_checkpoint_only_dropped_emits_reset
    (grantId : StatementId) (reader : ReaderScopeState) :
    ((checkCheckpointRoot grantId reader).emitsReset = true ↔
      checkCheckpointRoot grantId reader = .dropped) ∧
    ((checkCheckpointRoot grantId reader).emitsReset = true ↔
      grantId ∉ reader.segmentOpeners ∧
      ∃ rec,
        reader.scopeRecords.find? (fun r => decide (r.id = grantId)) = some rec ∧
        rec.rootVersion ≤ reader.rootTop ∧
        (rec.approvals ≥ rec.threshold ∨ rec.approvals + rec.missingOwners < rec.threshold)) := by
  have hIffDropped :
      (checkCheckpointRoot grantId reader).emitsReset = true ↔
      checkCheckpointRoot grantId reader = .dropped := by
    cases checkCheckpointRoot grantId reader <;> simp [CheckpointRootOutcome.emitsReset]
  refine ⟨hIffDropped, ?_⟩
  rw [hIffDropped]
  unfold checkCheckpointRoot
  by_cases hOn : grantId ∈ reader.segmentOpeners
  · simp [hOn]
  · simp only [hOn, ↓reduceIte, not_false_eq_true, true_and]
    cases hFind : reader.scopeRecords.find? (fun r => decide (r.id = grantId)) with
    | none =>
      by_cases hHeld : grantId ∈ reader.heldBytes <;> simp [hHeld]
    | some rec =>
      simp only [Option.some.injEq, exists_eq_left']
      by_cases hAhead : rec.rootVersion > reader.rootTop
      · have hNotLe : ¬ (rec.rootVersion ≤ reader.rootTop) := by omega
        simp [hAhead, hNotLe]
      · have hLe : rec.rootVersion ≤ reader.rootTop := by omega
        simp only [hAhead, ↓reduceIte, hLe, true_and]
        by_cases hPart : rec.approvals < rec.threshold ∧ rec.approvals + rec.missingOwners ≥ rec.threshold
        · have hBool : (decide (rec.approvals < rec.threshold) &&
              decide (rec.approvals + rec.missingOwners ≥ rec.threshold)) = true := by
            simp [hPart.1, hPart.2]
          have hNotOr : ¬ (rec.approvals ≥ rec.threshold ∨ rec.approvals + rec.missingOwners < rec.threshold) := by
            omega
          simp [hBool, hNotOr]
        · have hBool : (decide (rec.approvals < rec.threshold) &&
              decide (rec.approvals + rec.missingOwners ≥ rec.threshold)) = false := by
            cases h1 : decide (rec.approvals < rec.threshold)
            · rfl
            · cases h2 : decide (rec.approvals + rec.missingOwners ≥ rec.threshold)
              · rfl
              · exact absurd ⟨of_decide_eq_true h1, of_decide_eq_true h2⟩ hPart
          have hOr : rec.approvals ≥ rec.threshold ∨ rec.approvals + rec.missingOwners < rec.threshold := by
            omega
          simp [hBool, hOr]

/-! ## Part 2: Duplicate-Head Signature Pooling & Missing-Keylog Shared-Key Disqualification -/

/-- Key-log status of a head signature item at the holder (`countedSigners` in `scope-heads.ts`). -/
inductive SignerKeyStatus where
  /-- Holder holds the signer's key log and `key` is an active device of its newest entry. -/
  | activeInLog
  /-- Holder holds the signer's key log, but `key` is not an active device of its newest entry. -/
  | inactiveInLog
  /-- Holder lacks the signer's key log (cryptographic signature checked under `key` alone). -/
  | missingLog
  deriving DecidableEq, Repr

/-- One signature item over a canonical `scope-head` byte string (`HeadFile.signatures`). -/
structure HeadSignature where
  person : PersonId
  key : KeyId
  /-- True iff the SSHSIG signature verifies under `key` alone (`goodItem` in `scope-heads.ts`). -/
  sigValid : Bool
  /-- Key-log status of `(person, key)` at the holder. -/
  keyStatus : SignerKeyStatus
  deriving DecidableEq, Repr

/-- True iff `s` participates in the shared-key check (`sure` or `doubt` in `countedSigners`):
    cryptographically valid signature by an authorized head signer whose key is either active
    in a held key log or belongs to a signer whose key log the holder lacks. -/
def participatesInPool (authorized : List PersonId) (s : HeadSignature) : Bool :=
  s.sigValid && decide (s.person ∈ authorized) &&
    match s.keyStatus with
    | .activeInLog => true
    | .missingLog => true
    | .inactiveInLog => false

/-- True iff `s` is eligible to count toward the head approval threshold before shared-key removal
    (`sure` in `countedSigners`). Requires a held key log with an active device key. -/
def eligibleToCount (authorized : List PersonId) (s : HeadSignature) : Bool :=
  s.sigValid && decide (s.person ∈ authorized) && decide (s.keyStatus = .activeInLog)

/--
One device key, one person (`sharedKeys` in `shared.ts`, `countedSigners` in `scope-heads.ts`):
true iff `k` has participating valid signatures (`activeInLog` or `missingLog`) attributed to
two distinct authorized head signers.
-/
def isSharedKey (authorized : List PersonId) (sigs : List HeadSignature) (k : KeyId) : Bool :=
  sigs.any (fun s1 =>
    participatesInPool authorized s1 && decide (s1.key = k) &&
    sigs.any (fun s2 =>
      participatesInPool authorized s2 && decide (s2.key = k) && decide (s2.person ≠ s1.person)))

/-- Insert `x` into a deduplicated, ascending UTF-8/code-point list of person IDs. -/
def insertUniqueSorted (x : PersonId) : List PersonId → List PersonId
  | [] => [x]
  | y :: ys =>
    if x = y then
      y :: ys
    else if x < y then
      x :: y :: ys
    else
      y :: insertUniqueSorted x ys

/-- Deduplicate and canonically sort a list of person IDs (matching `counted` in `scope-heads.ts`). -/
def dedupSortPersons : List PersonId → List PersonId
  | [] => []
  | p :: rest => insertUniqueSorted p (dedupSortPersons rest)

private theorem mem_insertUniqueSorted (x : PersonId) (ys : List PersonId) (z : PersonId) :
    z ∈ insertUniqueSorted x ys ↔ z = x ∨ z ∈ ys := by
  induction ys with
  | nil => simp [insertUniqueSorted]
  | cons y rest ih =>
    simp only [insertUniqueSorted]
    by_cases hEq : x = y
    · subst hEq
      simp
    · simp only [hEq, ↓reduceIte]
      by_cases hLt : x < y
      · simp [hLt]
      · simp only [hLt, ↓reduceIte, List.mem_cons, ih]
        constructor
        · intro h
          rcases h with rfl | rfl | hR
          · exact Or.inr (Or.inl rfl)
          · exact Or.inl rfl
          · exact Or.inr (Or.inr hR)
        · intro h
          rcases h with rfl | rfl | hR
          · exact Or.inr (Or.inl rfl)
          · exact Or.inl rfl
          · exact Or.inr (Or.inr hR)

private theorem mem_dedupSortPersons (l : List PersonId) (x : PersonId) :
    x ∈ dedupSortPersons l ↔ x ∈ l := by
  induction l with
  | nil => simp [dedupSortPersons]
  | cons p rest ih =>
    simp [dedupSortPersons, mem_insertUniqueSorted, ih]

private theorem insertUniqueSorted_eq_of_mem (x : PersonId) (ys : List PersonId)
    (hSorted : ys.Pairwise (· < ·)) (hMem : x ∈ ys) :
    insertUniqueSorted x ys = ys := by
  induction ys with
  | nil => cases hMem
  | cons y rest ih =>
    rw [List.pairwise_cons] at hSorted
    simp only [insertUniqueSorted]
    rw [List.mem_cons] at hMem
    cases hMem with
    | inl hEq =>
      simp [hEq]
    | inr hInRest =>
      have hyLtX : y < x := hSorted.1 x hInRest
      have hNe : x ≠ y := fun h => String.lt_irrefl y (h ▸ hyLtX)
      have hNotLt : ¬ (x < y) := String.lt_asymm hyLtX
      simp [hNe, hNotLt, ih hSorted.2 hInRest]

private theorem pairwise_insertUniqueSorted (x : PersonId) (ys : List PersonId)
    (hSorted : ys.Pairwise (· < ·)) :
    (insertUniqueSorted x ys).Pairwise (· < ·) := by
  induction ys with
  | nil => simp [insertUniqueSorted]
  | cons y rest ih =>
    rw [List.pairwise_cons] at hSorted
    simp only [insertUniqueSorted]
    by_cases hEq : x = y
    · simp only [hEq, ↓reduceIte]
      exact List.pairwise_cons.mpr hSorted
    · simp only [hEq, ↓reduceIte]
      by_cases hLt : x < y
      · simp only [hLt, ↓reduceIte]
        refine List.pairwise_cons.mpr ⟨?_, List.pairwise_cons.mpr hSorted⟩
        intro z hz
        rw [List.mem_cons] at hz
        cases hz with
        | inl hEqZ => subst hEqZ; exact hLt
        | inr hInRest => exact String.lt_trans hLt (hSorted.1 z hInRest)
      · simp only [hLt, ↓reduceIte]
        have hyLeX : y ≤ x := String.not_lt.mp hLt
        have hyLtX : y < x := by
          cases String.le_total x y with
          | inl hxLeY => exact absurd (String.le_antisymm hxLeY hyLeX) hEq
          | inr _ =>
            by_cases hyl : y < x
            · exact hyl
            · exact absurd (String.le_antisymm (String.not_lt.mp hyl) hyLeX) hEq
        refine List.pairwise_cons.mpr ⟨?_, ih hSorted.2⟩
        intro z hz
        rw [mem_insertUniqueSorted] at hz
        cases hz with
        | inl hEqZ => subst hEqZ; exact hyLtX
        | inr hInRest => exact hSorted.1 z hInRest

private theorem pairwise_dedupSortPersons (l : List PersonId) :
    (dedupSortPersons l).Pairwise (· < ·) := by
  induction l with
  | nil => simp [dedupSortPersons]
  | cons p rest ih => exact pairwise_insertUniqueSorted p (dedupSortPersons rest) ih

private theorem nodup_dedupSortPersons (l : List PersonId) : (dedupSortPersons l).Nodup := by
  unfold List.Nodup
  exact (pairwise_dedupSortPersons l).imp
    (fun {a b : PersonId} (hLt : a < b) (hEq : a = b) => String.lt_irrefl a (hEq ▸ hLt))

private theorem dedupSortPersons_length_le_one_of_const
    (l : List PersonId) (p : PersonId) (hAll : ∀ x ∈ l, x = p) :
    (dedupSortPersons l).length ≤ 1 := by
  have hSub : ∀ x ∈ dedupSortPersons l, x ∈ [p] := by
    intro x hx
    rw [mem_dedupSortPersons] at hx
    simp [hAll x hx]
  exact nodup_length_le_of_subset (dedupSortPersons l) [p] (nodup_dedupSortPersons l) hSub

/--
Pool signature items across one or more duplicate-bytes head copies (`copies.flatten`),
filtering to valid active-keylog signatures by authorized head signers whose device keys are
not shared across distinct persons (including missing-keylog signers), and returning the
canonically sorted duplicate-free list of counted person IDs.
-/
def poolHeadSigners (authorized : List PersonId) (sigs : List HeadSignature) : List PersonId :=
  dedupSortPersons
    ((sigs.filter (fun s =>
      eligibleToCount authorized s && !isSharedKey authorized sigs s.key)).map (fun s => s.person))

/-- Missing-keylog authorized head signers with valid signatures (`missing` in `countedSigners`). -/
def poolMissingSigners (authorized : List PersonId) (sigs : List HeadSignature) : List PersonId :=
  dedupSortPersons
    ((sigs.filter (fun s =>
      s.sigValid && decide (s.person ∈ authorized) && decide (s.keyStatus = .missingLog))).map
      (fun s => s.person))

/-- Number of counted approvals in a pooled head signature list. -/
def poolApprovalCount (authorized : List PersonId) (sigs : List HeadSignature) : Nat :=
  (poolHeadSigners authorized sigs).length

/-- Pool counted signers across multiple duplicate-bytes head copies. -/
def poolHeadCopies (authorized : List PersonId) (copies : List (List HeadSignature)) :
    List PersonId :=
  poolHeadSigners authorized copies.flatten

/-- `isSharedKey` is monotone under extending the signature list. -/
private theorem isSharedKey_append_left
    (authorized : List PersonId) (sigs extra : List HeadSignature) (k : KeyId)
    (hShared : isSharedKey authorized sigs k = true) :
    isSharedKey authorized (sigs ++ extra) k = true := by
  unfold isSharedKey at hShared ⊢
  rw [List.any_eq_true] at hShared ⊢
  rcases hShared with ⟨s1, hs1, h1⟩
  simp only [Bool.and_eq_true, decide_eq_true_eq] at h1
  rw [List.any_eq_true] at h1
  rcases h1.2 with ⟨s2, hs2, h2⟩
  refine ⟨s1, List.mem_append_left extra hs1, ?_⟩
  simp only [Bool.and_eq_true, decide_eq_true_eq]
  refine ⟨h1.1, ?_⟩
  rw [List.any_eq_true]
  exact ⟨s2, List.mem_append_left extra hs2, h2⟩

/-- Every counted person in `poolHeadSigners` is unique (`Nodup`), authorized, and backed by a
    cryptographically valid, active-in-log, non-shared signature. -/
theorem scope_head_pool_one_vote_per_person
    (authorized : List PersonId) (sigs : List HeadSignature) :
    (poolHeadSigners authorized sigs).Nodup ∧
    (∀ p ∈ poolHeadSigners authorized sigs,
      p ∈ authorized ∧
      ∃ s ∈ sigs,
        s.person = p ∧
        s.sigValid = true ∧
        s.keyStatus = .activeInLog ∧
        isSharedKey authorized sigs s.key = false) := by
  unfold poolHeadSigners
  refine ⟨nodup_dedupSortPersons _, ?_⟩
  intro p hp
  rw [mem_dedupSortPersons, List.mem_map] at hp
  rcases hp with ⟨s, hsFilt, hsPerson⟩
  rw [List.mem_filter] at hsFilt
  rcases hsFilt with ⟨hsIn, hsCond⟩
  simp only [eligibleToCount, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hsCond
  subst hsPerson
  exact ⟨hsCond.1.1.2, s, hsIn, rfl, hsCond.1.1.1, hsCond.1.2, hsCond.2⟩

/-- If every signature in the pool belongs to one person `p`, the counted approval count is at
    most `1`, so it can never satisfy `threshold ≥ 2` regardless of how many device keys or
    duplicate head copies are pooled. -/
theorem scope_single_person_cannot_meet_two_threshold
    (authorized : List PersonId) (sigs : List HeadSignature)
    (p : PersonId) (threshold : Nat)
    (hSingle : ∀ s ∈ sigs, s.person = p)
    (hThresh : threshold ≥ 2) :
    poolApprovalCount authorized sigs < threshold := by
  unfold poolApprovalCount poolHeadSigners
  have hAllP :
      ∀ x ∈ (sigs.filter (fun s =>
        eligibleToCount authorized s && !isSharedKey authorized sigs s.key)).map (fun s => s.person),
        x = p := by
    intro x hx
    rw [List.mem_map] at hx
    rcases hx with ⟨s, hsFilt, rfl⟩
    rw [List.mem_filter] at hsFilt
    exact hSingle s hsFilt.1
  have hLeOne := dedupSortPersons_length_le_one_of_const _ p hAllP
  omega

/-- Any device key with participating valid signatures (`activeInLog` or `missingLog`) for two
    distinct authorized persons is disqualified by `isSharedKey`. -/
theorem scope_shared_key_disqualified
    (authorized : List PersonId) (sigs : List HeadSignature) (s1 s2 : HeadSignature)
    (h1 : s1 ∈ sigs) (h2 : s2 ∈ sigs)
    (hp1 : participatesInPool authorized s1 = true)
    (hp2 : participatesInPool authorized s2 = true)
    (hSameKey : s1.key = s2.key) (hDiffPerson : s1.person ≠ s2.person) :
    isSharedKey authorized sigs s1.key = true := by
  unfold isSharedKey
  rw [List.any_eq_true]
  refine ⟨s1, h1, ?_⟩
  simp only [hp1, decide_true, Bool.and_true, Bool.true_and]
  rw [List.any_eq_true]
  exact ⟨s2, h2, by simp [hp2, hSameKey, Ne.symm hDiffPerson]⟩

/-- A signer whose key log the holder lacks (all their signatures have `keyStatus = .missingLog`)
    never appears in `poolHeadSigners`. -/
theorem scope_missing_keylog_signer_excluded
    (authorized : List PersonId) (sigs : List HeadSignature) (p : PersonId)
    (hMissing : ∀ s ∈ sigs, s.person = p → s.keyStatus = .missingLog) :
    p ∉ poolHeadSigners authorized sigs := by
  intro hp
  have ⟨_, s, hsIn, hsPerson, _, hsActive, _⟩ :=
    (scope_head_pool_one_vote_per_person authorized sigs).2 p hp
  have hsMiss := hMissing s hsIn hsPerson
  rw [hsMiss] at hsActive
  cases hsActive

/-- Appending any list of missing-keylog signatures can never add a counted person and never
    increases `poolApprovalCount` (missing-keylog signers never count toward threshold). -/
theorem scope_missing_keylog_never_increases_count
    (authorized : List PersonId) (sigs extra : List HeadSignature)
    (hExtraMissing : ∀ s ∈ extra, s.keyStatus = .missingLog) :
    (∀ p ∈ poolHeadSigners authorized (sigs ++ extra), p ∈ poolHeadSigners authorized sigs) ∧
    poolApprovalCount authorized (sigs ++ extra) ≤ poolApprovalCount authorized sigs := by
  have hSub : ∀ p ∈ poolHeadSigners authorized (sigs ++ extra), p ∈ poolHeadSigners authorized sigs := by
    intro p hp
    have ⟨hAuth, s, hsInApp, hsPerson, hsValid, hsActive, hsNotShared⟩ :=
      (scope_head_pool_one_vote_per_person authorized (sigs ++ extra)).2 p hp
    have hsInSigs : s ∈ sigs := by
      rw [List.mem_append] at hsInApp
      cases hsInApp with
      | inl hL => exact hL
      | inr hR =>
        have hMiss := hExtraMissing s hR
        rw [hMiss] at hsActive
        cases hsActive
    have hsNotSharedBase : isSharedKey authorized sigs s.key = false := by
      cases hSh : isSharedKey authorized sigs s.key with
      | false => rfl
      | true =>
        have hShApp := isSharedKey_append_left authorized sigs extra s.key hSh
        rw [hShApp] at hsNotShared
        cases hsNotShared
    unfold poolHeadSigners
    rw [mem_dedupSortPersons, List.mem_map]
    refine ⟨s, ?_, hsPerson⟩
    rw [List.mem_filter]
    refine ⟨hsInSigs, ?_⟩
    simp [eligibleToCount, hsValid, hsPerson, hAuth, hsActive, hsNotSharedBase]
  refine ⟨hSub, ?_⟩
  unfold poolApprovalCount
  exact nodup_length_le_of_subset _ _
    (scope_head_pool_one_vote_per_person authorized (sigs ++ extra)).1 hSub

/-- A shared key used by an active-keylog authorized signer `s1` AND a missing-keylog authorized
    signer `s2` (for distinct persons) is disqualified for everyone and contributes zero votes:
    neither signer counts through that key, and a pool using only that key yields 0 approvals. -/
theorem scope_shared_key_active_and_missing_disqualified
    (authorized : List PersonId) (sigs : List HeadSignature) (s1 s2 : HeadSignature)
    (h1 : s1 ∈ sigs) (h2 : s2 ∈ sigs)
    (hv1 : s1.sigValid = true) (ha1 : s1.person ∈ authorized) (hk1 : s1.keyStatus = .activeInLog)
    (hv2 : s2.sigValid = true) (ha2 : s2.person ∈ authorized) (hk2 : s2.keyStatus = .missingLog)
    (hSameKey : s1.key = s2.key) (hDiffPerson : s1.person ≠ s2.person) :
    isSharedKey authorized sigs s1.key = true ∧
    (∀ p, (∀ s ∈ sigs, s.person = p → s.key = s1.key) → p ∉ poolHeadSigners authorized sigs) ∧
    ((∀ s ∈ sigs, s.key = s1.key) → poolApprovalCount authorized sigs = 0) := by
  have hp1 : participatesInPool authorized s1 = true := by
    simp [participatesInPool, hv1, ha1, hk1]
  have hp2 : participatesInPool authorized s2 = true := by
    simp [participatesInPool, hv2, ha2, hk2]
  have hShared : isSharedKey authorized sigs s1.key = true :=
    scope_shared_key_disqualified authorized sigs s1 s2 h1 h2 hp1 hp2 hSameKey hDiffPerson
  have hNoPerson :
      ∀ p, (∀ s ∈ sigs, s.person = p → s.key = s1.key) → p ∉ poolHeadSigners authorized sigs := by
    intro p hOnlyKey hp
    have ⟨_, s, hsIn, hsPerson, _, _, hsNotShared⟩ :=
      (scope_head_pool_one_vote_per_person authorized sigs).2 p hp
    have hKeyEq := hOnlyKey s hsIn hsPerson
    rw [hKeyEq, hShared] at hsNotShared
    cases hsNotShared
  refine ⟨hShared, hNoPerson, ?_⟩
  intro hAllKey
  unfold poolApprovalCount
  cases hPool : poolHeadSigners authorized sigs with
  | nil => rfl
  | cons p ps =>
    have hp : p ∈ poolHeadSigners authorized sigs := by rw [hPool]; exact List.mem_cons_self ..
    exact absurd hp (hNoPerson p (fun s hs _ => hAllKey s hs))

/-! ## Part 3: Faithful `UNMET > CURRENT > STALE` Head Ranking & Two-Round Pruning (`scope-heads.ts`) -/

/-- Maximum heads kept per counted-signer set (`SCOPE_LIMITS.headsPerSet`). -/
def HEADS_PER_SET : Nat := 2

/-- Maximum heads kept per root (`SCOPE_LIMITS.headsPerRoot`). -/
def HEADS_PER_ROOT : Nat := 16

/-- Priority rank of a head at a holder: `unmet` (2) > `current` (1) > `stale` (0). -/
inductive HeadRank where
  | stale
  | current
  | unmet
  deriving DecidableEq, Repr

/-- Numeric priority matching `HEAD_UNMET = 2`, `HEAD_CURRENT = 1`, `HEAD_STALE = 0`. -/
def HeadRank.priority : HeadRank → Nat
  | .stale => 0
  | .current => 1
  | .unmet => 2

/-- One scope item inside a `scope-head` (`HeadScope` in `scope-records.ts`). -/
structure HeadScopeItem where
  scope : ScopeId
  tip : StatementId
  delegateTop : Option StatementId
  deriving DecidableEq, Repr

/-- Raw delegate policy walk for one segment opener (`HolderScope.delegates` in `scope-heads.ts`). -/
structure RawDelegateWalk where
  opener : StatementId
  valid : Bool
  /-- Rotation IDs of each step in chronological order (`none` for version 1, `some id` for rotations). -/
  steps : List (Option StatementId)
  deriving DecidableEq, Repr

/-- What a holder knows about one scope that it follows (`HolderScope` in `scope-heads.ts`). -/
structure HolderScope where
  scope : ScopeId
  walkValid : Bool
  chain : List StatementId
  openers : List StatementId
  revokes : List StatementId := []
  delegates : List RawDelegateWalk
  deriving DecidableEq, Repr

/-- Walks held by a holder (a reader follows one scope; a node follows all listed scopes). -/
structure HolderView where
  /-- Rotation IDs of each step of the holder's root policy walk (`none` for version 1). -/
  rootSteps : List (Option StatementId)
  /-- Walks of every scope that this holder follows. -/
  scopes : List HolderScope
  deriving DecidableEq, Repr

/-- Counted head candidate ready for ranking and pruning (`keepHeads` in `scope-heads.ts`). -/
structure ScopeHead where
  id : StatementId
  rootTop : Option StatementId
  scopes : List HeadScopeItem
  /-- Expiry timestamp in UTC milliseconds (`Date.parse(head.expires)`). -/
  expires : Nat
  /-- Canonical sorted list of counted signer person IDs (`counted`). -/
  counted : List PersonId
  deriving DecidableEq, Repr

/-- True iff the holder follows scope `sc`. -/
def isFollowed (holder : HolderView) (sc : ScopeId) : Bool :=
  holder.scopes.any (fun s => decide (s.scope = sc))

/-- First 0-based index of `x` in `xs`, or `none` if absent. -/
def findIndexOpt {α : Type} [DecidableEq α] (xs : List α) (x : α) : Option Nat :=
  go 0 xs
where
  go (idx : Nat) : List α → Option Nat
    | [] => none
    | y :: ys => if y = x then some idx else go (idx + 1) ys

/--
Rank contribution of one listed scope item when `head.rootTop` equals the holder's root top:
- `none` when the holder does not follow `item.scope` (plays no part),
- `some .unmet` when the followed scope walk is invalid, `item.tip` is not on the chain, `item.tip`
  is a revoke whose `item.delegateTop` is not `none`, the raw delegate walk of the segment of a
  grant `item.tip` is missing or invalid, or `item.delegateTop` is not a step of that raw walk,
- `some .current` when `item.tip` is the chain tip AND either it is a revoke with
  `item.delegateTop = none` or `item.delegateTop` is the raw delegate top,
- `some .stale` when both are reachable on the walks and at least one is strictly behind the top.
-/
def rankScopeItem (holder : HolderView) (item : HeadScopeItem) : Option HeadRank :=
  match holder.scopes.find? (fun s => decide (s.scope = item.scope)) with
  | none => none
  | some known =>
    if !known.walkValid then
      some .unmet
    else
      match findIndexOpt known.chain item.tip with
      | none => some .unmet
      | some tipIdx =>
        if decide (item.tip ∈ known.revokes) then
          if item.delegateTop.isSome then
            some .unmet
          else if decide (tipIdx + 1 = known.chain.length) then
            some .current
          else
            some .stale
        else
          let prefixChain := known.chain.take (tipIdx + 1)
          match prefixChain.reverse.find? (fun id => decide (id ∈ known.openers)) with
          | none => some .unmet
          | some openerId =>
            match known.delegates.find? (fun d => decide (d.opener = openerId)) with
            | none => some .unmet
            | some delegate =>
              if !delegate.valid then
                some .unmet
              else if !(item.delegateTop ∈ delegate.steps) then
                some .unmet
              else
                let atChainTip := decide (tipIdx + 1 = known.chain.length)
                let atDelegateTop := decide (delegate.steps.getLast? = some item.delegateTop)
                if atChainTip && atDelegateTop then
                  some .current
                else
                  some .stale

/-- Combine per-scope rank contributions when `head.rootTop` equals the holder's root top:
    any `some .unmet` dominates; else any `some .stale` yields `.stale`; else `.current`
    (including when the head lists only unfollowed scopes). -/
def combineScopeRanks : List (Option HeadRank) → HeadRank
  | [] => .current
  | none :: rest => combineScopeRanks rest
  | some .unmet :: _ => .unmet
  | some .current :: rest => combineScopeRanks rest
  | some .stale :: rest =>
    match combineScopeRanks rest with
    | .unmet => .unmet
    | _ => .stale

/--
Exact holder-relative head rank (`headRank` in `scope-heads.ts`):
1. `rootTop` not on `holder.rootSteps` -> `.unmet`;
2. `rootTop` strictly below top of `holder.rootSteps` -> `.stale`;
3. `rootTop` equals top of `holder.rootSteps` -> combined rank over followed listed scopes.
-/
def holderRank (holder : HolderView) (head : ScopeHead) : HeadRank :=
  match findIndexOpt holder.rootSteps head.rootTop with
  | none => .unmet
  | some atIdx =>
    if atIdx + 1 < holder.rootSteps.length then
      .stale
    else
      combineScopeRanks (head.scopes.map (rankScopeItem holder))

/-- Strict service-order comparator (`order(a, b) < 0` in `scope-heads.ts`):
    `(rank priority UNMET > CURRENT > STALE, later expires, smaller id)`. -/
def headBefore (holder : HolderView) (a b : ScopeHead) : Bool :=
  if (holderRank holder a).priority ≠ (holderRank holder b).priority then
    decide ((holderRank holder b).priority < (holderRank holder a).priority)
  else if a.expires ≠ b.expires then
    decide (b.expires < a.expires)
  else
    decide (a.id < b.id)

/-- Weak service-order comparator: `a` comes before or ties with `b`. -/
def headLe (holder : HolderView) (a b : ScopeHead) : Bool :=
  !(headBefore holder b a)

/-- Insert `x` into a sorted list according to strict order `lt`. -/
def insertBy {α : Type} (lt : α → α → Bool) (x : α) : List α → List α
  | [] => [x]
  | y :: ys => if lt x y then x :: y :: ys else y :: insertBy lt x ys

/-- Insertion sort according to strict order `lt`. -/
def sortBy {α : Type} (lt : α → α → Bool) : List α → List α
  | [] => []
  | x :: xs => insertBy lt x (sortBy lt xs)

/-- Filter out heads with empty `counted` set and keep only the first occurrence of each `id`. -/
def filterValidUniqueHeads (heads : List ScopeHead) : List ScopeHead :=
  go [] heads
where
  go (seen : List StatementId) : List ScopeHead → List ScopeHead
    | [] => []
    | h :: rest =>
      if h.counted.isEmpty || decide (h.id ∈ seen) then
        go seen rest
      else
        h :: go (h.id :: seen) rest

/-- Insert head `h` into the group list keyed by `h.counted`. -/
def addToSetGroup (h : ScopeHead) :
    List (List PersonId × List ScopeHead) → List (List PersonId × List ScopeHead)
  | [] => [(h.counted, [h])]
  | (k, hs) :: rest =>
    if k = h.counted then
      (k, hs ++ [h]) :: rest
    else
      (k, hs) :: addToSetGroup h rest

/-- Group heads by their counted-signer set (`sets` in `keepHeads`). -/
def groupByCounted (heads : List ScopeHead) : List (List PersonId × List ScopeHead) :=
  heads.foldl (fun acc h => addToSetGroup h acc) []

/-- Inside one counted-signer set, sort by `headBefore holder` and keep at most `HEADS_PER_SET` (2). -/
def pruneSet (holder : HolderView) (hs : List ScopeHead) : List ScopeHead :=
  (sortBy (headBefore holder) hs).take HEADS_PER_SET

/-- Order pruned signer-set groups by their first head (`order(a[0], b[0])` in `scope-heads.ts`). -/
def groupBefore (holder : HolderView) (a b : List ScopeHead) : Bool :=
  match a, b with
  | x :: _, y :: _ => headBefore holder x y
  | _ :: _, [] => true
  | [], _ => false

/--
Two-round head pruning (`keepHeads` in `scope-heads.ts`):
1. Drop heads with empty `counted` set and duplicate IDs.
2. Group by `counted` signer set; keep the top 2 per set under `headBefore holder`.
3. Order sets by their first head under `headBefore holder`.
4. Round 1 takes the 1st head of each set; round 2 takes the 2nd head of each set; cap at 16.
-/
def keepHeads (holder : HolderView) (heads : List ScopeHead) : List ScopeHead :=
  let unique := filterValidUniqueHeads heads
  let groups := (groupByCounted unique).map (fun (_, hs) => pruneSet holder hs)
  let ordered := sortBy (groupBefore holder) groups
  let round0 := ordered.filterMap (fun g => g[0]?)
  let round1 := ordered.filterMap (fun g => g[1]?)
  (round0 ++ round1).take HEADS_PER_ROOT

/-! ### Part 3 Helper Lemmas -/

private theorem rankScopeItem_eq_none_of_not_followed
    (holder : HolderView) (item : HeadScopeItem)
    (hNot : isFollowed holder item.scope = false) :
    rankScopeItem holder item = none := by
  have hFind : holder.scopes.find? (fun s => decide (s.scope = item.scope)) = none := by
    rw [List.find?_eq_none]
    intro s hs
    simp only [isFollowed, List.any_eq_false] at hNot
    exact hNot s hs
  simp [rankScopeItem, hFind]

private theorem combineScopeRanks_filter_followed
    (holder : HolderView) (items : List HeadScopeItem) :
    combineScopeRanks (items.map (rankScopeItem holder)) =
    combineScopeRanks ((items.filter (fun i => isFollowed holder i.scope)).map (rankScopeItem holder)) := by
  induction items with
  | nil => rfl
  | cons item rest ih =>
    simp only [List.map_cons, List.filter_cons]
    cases hFol : isFollowed holder item.scope with
    | false =>
      have hNone := rankScopeItem_eq_none_of_not_followed holder item hFol
      simp [hNone, combineScopeRanks, ih]
    | true =>
      simp only [↓reduceIte, List.map_cons]
      cases hR : rankScopeItem holder item with
      | none => simp [combineScopeRanks, ih]
      | some rk =>
        cases rk <;> simp [combineScopeRanks, ih]

private theorem headBefore_asymm (holder : HolderView) (a b : ScopeHead)
    (h : headBefore holder a b = true) :
    headBefore holder b a = false := by
  unfold headBefore at h ⊢
  by_cases hr : (holderRank holder a).priority = (holderRank holder b).priority
  · have hnr : ¬ ((holderRank holder a).priority ≠ (holderRank holder b).priority) := by omega
    have hnr' : ¬ ((holderRank holder b).priority ≠ (holderRank holder a).priority) := by omega
    simp only [hnr, hnr', ↓reduceIte] at h ⊢
    by_cases he : a.expires = b.expires
    · have hne : ¬ (a.expires ≠ b.expires) := by omega
      have hne' : ¬ (b.expires ≠ a.expires) := by omega
      simp only [hne, hne', ↓reduceIte, decide_eq_true_eq, decide_eq_false_iff_not] at h ⊢
      exact String.lt_asymm h
    · have hne' : b.expires ≠ a.expires := Ne.symm he
      simp only [he, hne', ne_eq, not_false_eq_true, ↓reduceIte,
        decide_eq_true_eq, decide_eq_false_iff_not] at h ⊢
      omega
  · have hr' : (holderRank holder b).priority ≠ (holderRank holder a).priority := Ne.symm hr
    simp only [hr, hr', ne_eq, not_false_eq_true, ↓reduceIte,
      decide_eq_true_eq, decide_eq_false_iff_not] at h ⊢
    omega

private theorem headLe_of_headBefore (holder : HolderView) (a b : ScopeHead)
    (h : headBefore holder a b = true) :
    headLe holder a b = true := by
  simp [headLe, headBefore_asymm holder a b h]

private theorem headLe_iff (holder : HolderView) (a b : ScopeHead) :
    headLe holder a b = true ↔
      (holderRank holder b).priority < (holderRank holder a).priority ∨
      ((holderRank holder b).priority = (holderRank holder a).priority ∧ b.expires < a.expires) ∨
      ((holderRank holder b).priority = (holderRank holder a).priority ∧
        b.expires = a.expires ∧ a.id ≤ b.id) := by
  simp only [headLe, Bool.not_eq_true']
  unfold headBefore
  by_cases hr : (holderRank holder b).priority ≠ (holderRank holder a).priority
  · rw [if_pos hr]
    simp only [decide_eq_false_iff_not]
    constructor
    · intro h; exact Or.inl (by omega)
    · intro h
      rcases h with h | ⟨heq, _⟩ | ⟨heq, _, _⟩ <;> omega
  · have hrEq : (holderRank holder b).priority = (holderRank holder a).priority := by omega
    rw [if_neg hr]
    by_cases he : b.expires ≠ a.expires
    · rw [if_pos he]
      simp only [decide_eq_false_iff_not]
      constructor
      · intro h; exact Or.inr (Or.inl ⟨hrEq, by omega⟩)
      · intro h
        rcases h with h | ⟨_, h⟩ | ⟨_, heq, _⟩ <;> omega
    · have heEq : b.expires = a.expires := by omega
      rw [if_neg he]
      simp only [decide_eq_false_iff_not]
      constructor
      · intro h; exact Or.inr (Or.inr ⟨hrEq, heEq, String.not_lt.mp h⟩)
      · intro h
        rcases h with h | ⟨_, h⟩ | ⟨_, _, hi⟩
        · omega
        · omega
        · exact String.not_lt.mpr hi

private theorem headLe_trans (holder : HolderView) (a b c : ScopeHead)
    (hab : headLe holder a b = true) (hbc : headLe holder b c = true) :
    headLe holder a c = true := by
  rw [headLe_iff] at hab hbc ⊢
  rcases hab with h1 | ⟨h1r, h1e⟩ | ⟨h1r, h1e, h1i⟩
  · rcases hbc with h2 | ⟨h2r, _⟩ | ⟨h2r, _, _⟩
    · exact Or.inl (by omega)
    · exact Or.inl (by omega)
    · exact Or.inl (by omega)
  · rcases hbc with h2 | ⟨h2r, h2e⟩ | ⟨h2r, h2e, _⟩
    · exact Or.inl (by omega)
    · exact Or.inr (Or.inl ⟨by omega, by omega⟩)
    · exact Or.inr (Or.inl ⟨by omega, by omega⟩)
  · rcases hbc with h2 | ⟨h2r, h2e⟩ | ⟨h2r, h2e, h2i⟩
    · exact Or.inl (by omega)
    · exact Or.inr (Or.inl ⟨by omega, by omega⟩)
    · exact Or.inr (Or.inr ⟨by omega, by omega, String.le_trans h1i h2i⟩)

private theorem mem_insertBy {α : Type} (lt : α → α → Bool) (x : α) (xs : List α) (z : α) :
    z ∈ insertBy lt x xs ↔ z = x ∨ z ∈ xs := by
  induction xs with
  | nil => simp [insertBy]
  | cons y ys ih =>
    simp only [insertBy]
    cases lt x y with
    | true => simp
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte, List.mem_cons, ih]
      constructor
      · intro h
        rcases h with rfl | rfl | hY
        · exact Or.inr (Or.inl rfl)
        · exact Or.inl rfl
        · exact Or.inr (Or.inr hY)
      · intro h
        rcases h with rfl | rfl | hY
        · exact Or.inr (Or.inl rfl)
        · exact Or.inl rfl
        · exact Or.inr (Or.inr hY)

private theorem mem_sortBy {α : Type} (lt : α → α → Bool) (xs : List α) (z : α) :
    z ∈ sortBy lt xs ↔ z ∈ xs := by
  induction xs with
  | nil => simp [sortBy]
  | cons x rest ih => simp [sortBy, mem_insertBy, ih]

private theorem nodup_map_insertBy {α β : Type} (lt : α → α → Bool) (f : α → β)
    (x : α) (xs : List α)
    (hNotIn : f x ∉ xs.map f) (hNodup : (xs.map f).Nodup) :
    ((insertBy lt x xs).map f).Nodup := by
  induction xs with
  | nil => simp [insertBy]
  | cons y ys ih =>
    simp only [List.map_cons, List.nodup_cons, List.mem_cons, not_or] at hNotIn hNodup
    simp only [insertBy]
    cases lt x y with
    | true =>
      simp only [↓reduceIte, List.map_cons, List.nodup_cons, List.mem_cons, not_or]
      exact ⟨⟨hNotIn.1, hNotIn.2⟩, hNodup.1, hNodup.2⟩
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte, List.map_cons, List.nodup_cons]
      refine ⟨?_, ih hNotIn.2 hNodup.2⟩
      intro hMem
      rw [List.mem_map] at hMem
      rcases hMem with ⟨z, hzIn, hzEq⟩
      rw [mem_insertBy] at hzIn
      cases hzIn with
      | inl hEq =>
        subst hEq
        exact hNotIn.1 hzEq
      | inr hInYs =>
        exact hNodup.1 (List.mem_map.mpr ⟨z, hInYs, hzEq⟩)

private theorem nodup_map_sortBy {α β : Type} (lt : α → α → Bool) (f : α → β)
    (xs : List α) (hNodup : (xs.map f).Nodup) :
    ((sortBy lt xs).map f).Nodup := by
  induction xs with
  | nil => simp [sortBy]
  | cons x rest ih =>
    simp only [List.map_cons, List.nodup_cons] at hNodup
    simp only [sortBy]
    apply nodup_map_insertBy
    · intro hMem
      rw [List.mem_map] at hMem
      rcases hMem with ⟨z, hzIn, hzEq⟩
      rw [mem_sortBy] at hzIn
      exact hNodup.1 (List.mem_map.mpr ⟨z, hzIn, hzEq⟩)
    · exact ih hNodup.2

private theorem pairwise_insertBy_headLe (holder : HolderView) (x : ScopeHead) (xs : List ScopeHead)
    (hSorted : xs.Pairwise (fun a b => headLe holder a b = true)) :
    (insertBy (headBefore holder) x xs).Pairwise (fun a b => headLe holder a b = true) := by
  induction xs with
  | nil => simp [insertBy]
  | cons y ys ih =>
    rw [List.pairwise_cons] at hSorted
    simp only [insertBy]
    cases hLt : headBefore holder x y with
    | true =>
      simp only [↓reduceIte]
      have hLeXY : headLe holder x y = true := headLe_of_headBefore holder x y hLt
      refine List.pairwise_cons.mpr ⟨?_, List.pairwise_cons.mpr hSorted⟩
      intro z hz
      rw [List.mem_cons] at hz
      cases hz with
      | inl hEq => subst hEq; exact hLeXY
      | inr hInYs => exact headLe_trans holder x y z hLeXY (hSorted.1 z hInYs)
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      have hLeYX : headLe holder y x = true := by simp [headLe, hLt]
      refine List.pairwise_cons.mpr ⟨?_, ih hSorted.2⟩
      intro z hz
      rw [mem_insertBy] at hz
      cases hz with
      | inl hEq => subst hEq; exact hLeYX
      | inr hInYs => exact hSorted.1 z hInYs

private theorem pairwise_sortBy_headLe (holder : HolderView) (xs : List ScopeHead) :
    (sortBy (headBefore holder) xs).Pairwise (fun a b => headLe holder a b = true) := by
  induction xs with
  | nil => simp [sortBy]
  | cons x rest ih => exact pairwise_insertBy_headLe holder x (sortBy (headBefore holder) rest) ih

private theorem filter_length_insertBy {α : Type} (lt : α → α → Bool) (p : α → Bool)
    (x : α) (xs : List α) :
    ((insertBy lt x xs).filter p).length = (if p x then 1 else 0) + (xs.filter p).length := by
  induction xs with
  | nil =>
    cases h : p x <;> simp [insertBy, h]
  | cons y ys ih =>
    simp only [insertBy]
    cases lt x y with
    | true =>
      cases h : p x <;> simp [h] <;> omega
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte, List.filter_cons]
      cases p y <;> simp [ih] <;> omega

private theorem filter_length_sortBy {α : Type} (lt : α → α → Bool) (p : α → Bool) (xs : List α) :
    ((sortBy lt xs).filter p).length = (xs.filter p).length := by
  induction xs with
  | nil => simp [sortBy]
  | cons x rest ih =>
    simp only [sortBy, filter_length_insertBy, ih, List.filter_cons]
    cases p x <;> simp <;> omega

private theorem insertBy_map {α β : Type} (lt1 : α → α → Bool) (lt2 : β → β → Bool)
    (f : α → β) (hOrd : ∀ a b, lt2 (f a) (f b) = lt1 a b) (x : α) (xs : List α) :
    insertBy lt2 (f x) (xs.map f) = (insertBy lt1 x xs).map f := by
  induction xs with
  | nil => simp [insertBy]
  | cons y ys ih =>
    simp only [List.map_cons, insertBy, hOrd x y]
    cases lt1 x y <;> simp [ih]

private theorem sortBy_map {α β : Type} (lt1 : α → α → Bool) (lt2 : β → β → Bool)
    (f : α → β) (hOrd : ∀ a b, lt2 (f a) (f b) = lt1 a b) (xs : List α) :
    sortBy lt2 (xs.map f) = (sortBy lt1 xs).map f := by
  induction xs with
  | nil => simp [sortBy]
  | cons x rest ih =>
    simp only [List.map_cons, sortBy, ih]
    exact insertBy_map lt1 lt2 f hOrd x (sortBy lt1 rest)

private theorem filterValidUniqueHeads_go_map
    (f : ScopeHead → ScopeHead)
    (hId : ∀ h, (f h).id = h.id)
    (hCounted : ∀ h, (f h).counted = h.counted)
    (seen : List StatementId) (heads : List ScopeHead) :
    filterValidUniqueHeads.go seen (heads.map f) =
      (filterValidUniqueHeads.go seen heads).map f := by
  induction heads generalizing seen with
  | nil => simp [filterValidUniqueHeads.go]
  | cons h rest ih =>
    simp only [List.map_cons, filterValidUniqueHeads.go, hCounted h, hId h]
    cases h.counted.isEmpty || decide (h.id ∈ seen) with
    | true => exact ih seen
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte, List.map_cons]
      rw [ih (h.id :: seen)]

private theorem addToSetGroup_map
    (f : ScopeHead → ScopeHead)
    (hCounted : ∀ h, (f h).counted = h.counted)
    (h : ScopeHead) (acc : List (List PersonId × List ScopeHead)) :
    addToSetGroup (f h) (acc.map (fun p => (p.1, p.2.map f))) =
      (addToSetGroup h acc).map (fun p => (p.1, p.2.map f)) := by
  induction acc with
  | nil => simp [addToSetGroup, hCounted h]
  | cons entry rest ih =>
    rcases entry with ⟨k, hs⟩
    simp only [List.map_cons, addToSetGroup, hCounted h]
    by_cases hEq : k = h.counted
    · simp [hEq]
    · simp [hEq, ih]

private theorem groupByCounted_foldl_map
    (f : ScopeHead → ScopeHead)
    (hCounted : ∀ h, (f h).counted = h.counted)
    (acc : List (List PersonId × List ScopeHead)) (heads : List ScopeHead) :
    (heads.map f).foldl (fun a h => addToSetGroup h a) (acc.map (fun p => (p.1, p.2.map f))) =
      (heads.foldl (fun a h => addToSetGroup h a) acc).map (fun p => (p.1, p.2.map f)) := by
  induction heads generalizing acc with
  | nil => simp
  | cons h rest ih =>
    simp only [List.map_cons, List.foldl_cons, addToSetGroup_map f hCounted h acc]
    exact ih (addToSetGroup h acc)

private theorem filterMap_getElem_map {α β : Type} (f : α → β) (idx : Nat) (gs : List (List α)) :
    (gs.map (List.map f)).filterMap (fun g => g[idx]?) =
      (gs.filterMap (fun g => g[idx]?)).map f := by
  induction gs with
  | nil => simp
  | cons g rest ih =>
    simp only [List.map_cons, List.filterMap_cons, List.getElem?_map, ih]
    cases g[idx]? with
    | none => simp
    | some x => simp

/-- Group invariant maintained by `groupByCounted`: group keys are pairwise distinct and every
    head inside a group has `h.counted` equal to its group key. -/
private structure GroupInv (groups : List (List PersonId × List ScopeHead)) : Prop where
  keysNodup : (groups.map Prod.fst).Nodup
  allMatch : ∀ k hs, (k, hs) ∈ groups → ∀ h ∈ hs, h.counted = k

private theorem addToSetGroup_preserves_inv (h : ScopeHead)
    (groups : List (List PersonId × List ScopeHead)) (hInv : GroupInv groups) :
    GroupInv (addToSetGroup h groups) := by
  induction groups with
  | nil =>
    refine ⟨by simp [addToSetGroup], ?_⟩
    intro k hs hMem x hx
    simp [addToSetGroup] at hMem
    rcases hMem with ⟨rfl, rfl⟩
    simp at hx
    subst hx
    rfl
  | cons entry rest ih =>
    rcases entry with ⟨k, hs⟩
    have hKeys : k ∉ rest.map Prod.fst ∧ (rest.map Prod.fst).Nodup := by
      simpa [List.map_cons, List.nodup_cons] using hInv.keysNodup
    have hRestInv : GroupInv rest := {
      keysNodup := hKeys.2
      allMatch := fun k' hs' hMem => hInv.allMatch k' hs' (List.mem_cons_of_mem _ hMem)
    }
    simp only [addToSetGroup]
    by_cases hEq : k = h.counted
    · subst hEq
      simp only [↓reduceIte]
      refine ⟨by simpa [List.map_cons, List.nodup_cons] using hKeys, ?_⟩
      intro k' hs' hMem x hx
      rw [List.mem_cons] at hMem
      cases hMem with
      | inl hHead =>
        cases hHead
        rw [List.mem_append] at hx
        cases hx with
        | inl hOld => exact hInv.allMatch h.counted hs (List.mem_cons_self ..) x hOld
        | inr hNew =>
          simp at hNew
          subst hNew
          rfl
      | inr hTail => exact hRestInv.allMatch k' hs' hTail x hx
    · simp only [hEq, ↓reduceIte]
      have hIh := ih hRestInv
      have hKeysPreserve :
          ∀ z, z ∈ (addToSetGroup h rest).map Prod.fst → z = h.counted ∨ z ∈ rest.map Prod.fst := by
        clear hIh ih hRestInv hInv hKeys
        induction rest with
        | nil =>
          intro z hz
          simp [addToSetGroup] at hz
          exact Or.inl hz
        | cons e2 r2 ih2 =>
          rcases e2 with ⟨k2, hs2⟩
          intro z hz
          simp only [addToSetGroup] at hz
          by_cases hEq2 : k2 = h.counted
          · simp only [hEq2, ↓reduceIte, List.map_cons, List.mem_cons] at hz
            cases hz with
            | inl hZ => exact Or.inl hZ
            | inr hR => exact Or.inr (List.mem_cons_of_mem k2 hR)
          · simp only [hEq2, ↓reduceIte, List.map_cons, List.mem_cons] at hz
            cases hz with
            | inl hZ =>
              subst hZ
              exact Or.inr (List.mem_cons_self ..)
            | inr hR =>
              cases ih2 z hR with
              | inl hC => exact Or.inl hC
              | inr hM => exact Or.inr (List.mem_cons_of_mem k2 hM)
      refine ⟨?_, ?_⟩
      · simp only [List.map_cons, List.nodup_cons]
        refine ⟨?_, hIh.keysNodup⟩
        intro hkIn
        cases hKeysPreserve k hkIn with
        | inl hC => exact hEq hC
        | inr hM => exact hKeys.1 hM
      · intro k' hs' hMem x hx
        rw [List.mem_cons] at hMem
        cases hMem with
        | inl hHead =>
          cases hHead
          exact hInv.allMatch k hs (List.mem_cons_self ..) x hx
        | inr hTail => exact hIh.allMatch k' hs' hTail x hx

private theorem groupByCounted_inv (heads : List ScopeHead) :
    GroupInv (groupByCounted heads) := by
  unfold groupByCounted
  have hFold : ∀ (acc : List (List PersonId × List ScopeHead)) (hs : List ScopeHead),
      GroupInv acc → GroupInv (hs.foldl (fun a h => addToSetGroup h a) acc) := by
    intro acc hs
    induction hs generalizing acc with
    | nil => intro h; exact h
    | cons h rest ih =>
      intro hAcc
      exact ih (addToSetGroup h acc) (addToSetGroup_preserves_inv h acc hAcc)
  exact hFold [] heads ⟨by simp, by intro _ _ hm; cases hm⟩

private theorem filter_matching_groups_le_one
    (holder : HolderView) (groups : List (List PersonId × List ScopeHead))
    (hInv : GroupInv groups) (s : List PersonId) :
    ((groups.map (fun p => pruneSet holder p.2)).filter
      (fun g => g.any (fun h => decide (h.counted = s)))).length ≤ 1 := by
  induction groups with
  | nil => simp
  | cons entry rest ih =>
    rcases entry with ⟨k, hs⟩
    have hKeys : k ∉ rest.map Prod.fst ∧ (rest.map Prod.fst).Nodup := by
      simpa [List.map_cons, List.nodup_cons] using hInv.keysNodup
    have hRestInv : GroupInv rest := {
      keysNodup := hKeys.2
      allMatch := fun k' hs' hm => hInv.allMatch k' hs' (List.mem_cons_of_mem _ hm)
    }
    have hNoMatchOfNe : ∀ k' hs', (k', hs') ∈ (k, hs) :: rest → k' ≠ s →
        (pruneSet holder hs').any (fun h => decide (h.counted = s)) = false := by
      intro k' hs' hMem hNe
      rw [List.any_eq_false]
      intro h hh
      have hhSort : h ∈ sortBy (headBefore holder) hs' := List.mem_of_mem_take hh
      rw [mem_sortBy] at hhSort
      have hCnt := hInv.allMatch k' hs' hMem h hhSort
      simp [hCnt, hNe]
    simp only [List.map_cons, List.filter_cons]
    by_cases hEq : k = s
    · subst hEq
      have hRestZero :
          ((rest.map (fun p => pruneSet holder p.2)).filter
            (fun g => g.any (fun h => decide (h.counted = k)))).length = 0 := by
        rw [List.length_eq_zero_iff, List.filter_eq_nil_iff]
        intro g hg
        rw [List.mem_map] at hg
        rcases hg with ⟨⟨k', hs'⟩, hMemRest, rfl⟩
        have hNe : k' ≠ k := fun h => hKeys.1 (h ▸ List.mem_map.mpr ⟨(k', hs'), hMemRest, rfl⟩)
        have hFalse := hNoMatchOfNe k' hs' (List.mem_cons_of_mem _ hMemRest) hNe
        simp [hFalse]
      cases (pruneSet holder hs).any (fun h => decide (h.counted = k)) <;>
        simp [hRestZero]
    · have hFalse := hNoMatchOfNe k hs (List.mem_cons_self ..) hEq
      simp [hFalse, ih hRestInv]

private theorem filter_round_le_matching_groups
    (gs : List (List ScopeHead)) (idx : Nat) (s : List PersonId) :
    ((gs.filterMap (fun g => g[idx]?)).filter (fun h => decide (h.counted = s))).length ≤
      (gs.filter (fun g => g.any (fun h => decide (h.counted = s)))).length := by
  induction gs with
  | nil => simp
  | cons g rest ih =>
    simp only [List.filterMap_cons, List.filter_cons]
    cases hAt : g[idx]? with
    | none =>
      cases g.any (fun h => decide (h.counted = s)) <;> simp <;> omega
    | some h =>
      simp only [List.filter_cons]
      by_cases hEq : h.counted = s
      · have hAny : g.any (fun x => decide (x.counted = s)) = true := by
          rw [List.any_eq_true]
          exact ⟨h, List.mem_of_getElem? hAt, by simp [hEq]⟩
        simp only [hEq, decide_true, ↓reduceIte, hAny, List.length_cons]
        exact Nat.succ_le_succ ih
      · simp only [hEq, decide_false, Bool.false_eq_true, ↓reduceIte]
        cases g.any (fun x => decide (x.counted = s)) <;> simp <;> omega

/-! ### Part 3 Theorems -/

/-- **Foreign-scope irrelevance (rank)**: adding, removing, or modifying items for scopes that
    `holder` does not follow never changes `holderRank`. -/
theorem scope_holder_ignores_foreign_scopes
    (holder : HolderView) (h1 h2 : ScopeHead)
    (hSameRoot : h1.rootTop = h2.rootTop)
    (hSameFollowed :
      h1.scopes.filter (fun i => isFollowed holder i.scope) =
      h2.scopes.filter (fun i => isFollowed holder i.scope)) :
    holderRank holder h1 = holderRank holder h2 := by
  unfold holderRank
  rw [hSameRoot]
  cases findIndexOpt holder.rootSteps h2.rootTop with
  | none => rfl
  | some atIdx =>
    by_cases hBelow : atIdx + 1 < holder.rootSteps.length
    · simp [hBelow]
    · simp only [hBelow, ↓reduceIte]
      rw [combineScopeRanks_filter_followed holder h1.scopes,
        combineScopeRanks_filter_followed holder h2.scopes, hSameFollowed]

/-- **Foreign-scope irrelevance (pruning)**: modifying only unfollowed-scope items across a list
    of heads leaves `keepHeads` unchanged (exact same kept heads in exact same service order). -/
theorem scope_foreign_scopes_preserve_keepHeads
    (holder : HolderView) (heads : List ScopeHead) (f : ScopeHead → ScopeHead)
    (hId : ∀ h, (f h).id = h.id)
    (hRoot : ∀ h, (f h).rootTop = h.rootTop)
    (hExp : ∀ h, (f h).expires = h.expires)
    (hCounted : ∀ h, (f h).counted = h.counted)
    (hFollowed : ∀ h,
      (f h).scopes.filter (fun i => isFollowed holder i.scope) =
      h.scopes.filter (fun i => isFollowed holder i.scope)) :
    keepHeads holder (heads.map f) = (keepHeads holder heads).map f := by
  have hRank : ∀ h, holderRank holder (f h) = holderRank holder h := fun h =>
    scope_holder_ignores_foreign_scopes holder (f h) h (hRoot h) (hFollowed h)
  have hOrd : ∀ a b, headBefore holder (f a) (f b) = headBefore holder a b := by
    intro a b
    simp [headBefore, hRank, hExp, hId]
  have hPrune : ∀ hs, pruneSet holder (hs.map f) = (pruneSet holder hs).map f := by
    intro hs
    simp [pruneSet, sortBy_map (headBefore holder) (headBefore holder) f hOrd hs, List.map_take]
  have hGroupOrd : ∀ a b,
      groupBefore holder (a.map f) (b.map f) = groupBefore holder a b := by
    intro a b
    cases a with
    | nil => cases b <;> rfl
    | cons x xs =>
      cases b with
      | nil => rfl
      | cons y ys => simp [groupBefore, hOrd x y]
  unfold keepHeads filterValidUniqueHeads groupByCounted
  dsimp only
  rw [filterValidUniqueHeads_go_map f hId hCounted [] heads]
  have hGrp := groupByCounted_foldl_map f hCounted [] (filterValidUniqueHeads.go [] heads)
  simp only [List.map_nil] at hGrp
  rw [hGrp, List.map_map]
  have hMapPrune :
      ((filterValidUniqueHeads.go [] heads).foldl (fun acc h => addToSetGroup h acc) []).map
        ((fun p : List PersonId × List ScopeHead => pruneSet holder p.2) ∘
          fun p => (p.1, p.2.map f)) =
      (((filterValidUniqueHeads.go [] heads).foldl (fun acc h => addToSetGroup h acc) []).map
        (fun p => pruneSet holder p.2)).map (List.map f) := by
    rw [List.map_map]
    apply List.map_congr_left
    intro p _
    exact hPrune p.2
  rw [hMapPrune]
  rw [sortBy_map (groupBefore holder) (groupBefore holder) (List.map f) hGroupOrd]
  rw [filterMap_getElem_map f 0, filterMap_getElem_map f 1, ← List.map_append, List.map_take]

/-- **Unmet beats current and stale regardless of expiry**: any `unmet` head strictly outranks
    every `current` and `stale` head, even when the older head has an arbitrarily later `expires`. -/
theorem scope_unmet_outranks_current_and_stale
    (holder : HolderView) (u other : ScopeHead)
    (hUnmet : holderRank holder u = .unmet)
    (hOther : holderRank holder other = .current ∨ holderRank holder other = .stale) :
    headBefore holder u other = true ∧ headBefore holder other u = false := by
  have hLt : (holderRank holder other).priority < (holderRank holder u).priority := by
    cases hOther with
    | inl hCur => simp [hUnmet, hCur, HeadRank.priority]
    | inr hStale => simp [hUnmet, hStale, HeadRank.priority]
  have hNe : (holderRank holder u).priority ≠ (holderRank holder other).priority := by omega
  have hBefore : headBefore holder u other = true := by
    simp [headBefore, hNe, hLt]
  exact ⟨hBefore, headBefore_asymm holder u other hBefore⟩

/-- **Anti-eviction under the 2-per-set cap**: inside a counted-signer set with distinct head IDs,
    an `unmet` head `u` is guaranteed to survive `pruneSet` (top-2 kept) whenever at most one other
    head in the set is `unmet`, regardless of how many `current`/`stale` heads exist or how far in
    the future their `expires` timestamps lie. When all other heads are `current` or `stale`, `u`
    is kept strictly first. -/
theorem scope_unmet_not_evicted_by_old_heads
    (holder : HolderView) (set : List ScopeHead) (u : ScopeHead)
    (hDistinct : (set.map (·.id)).Nodup)
    (huIn : u ∈ set)
    (huUnmet : holderRank holder u = .unmet) :
    ((set.filter (fun x => decide (x.id ≠ u.id ∧ holderRank holder x = .unmet))).length ≤ 1 →
      u ∈ pruneSet holder set) ∧
    ((∀ x ∈ set, x ≠ u → holderRank holder x ≠ .unmet) →
      (pruneSet holder set).head? = some u ∧ u ∈ pruneSet holder set) := by
  let sorted := sortBy (headBefore holder) set
  have huSorted : u ∈ sorted := (mem_sortBy (headBefore holder) set u).mpr huIn
  rcases list_split_of_mem huSorted with ⟨before, after, hSplit⟩
  have hPair : sorted.Pairwise (fun a b => headLe holder a b = true) :=
    pairwise_sortBy_headLe holder set
  rw [hSplit, List.pairwise_append] at hPair
  have hNodupSorted : (sorted.map (·.id)).Nodup :=
    nodup_map_sortBy (headBefore holder) (·.id) set hDistinct
  rw [hSplit, List.map_append, List.map_cons] at hNodupSorted
  have hBeforeUnmet : ∀ x ∈ before, x.id ≠ u.id ∧ holderRank holder x = .unmet := by
    intro x hx
    have hLe : headLe holder x u = true := hPair.2.2 x hx u (List.mem_cons_self ..)
    have hRank : holderRank holder x = .unmet := by
      cases hRx : holderRank holder x with
      | unmet => rfl
      | current =>
        have hBad := (scope_unmet_outranks_current_and_stale holder u x huUnmet (Or.inl hRx)).1
        simp [headLe, hBad] at hLe
      | stale =>
        have hBad := (scope_unmet_outranks_current_and_stale holder u x huUnmet (Or.inr hRx)).1
        simp [headLe, hBad] at hLe
    have hNeId : x.id ≠ u.id := by
      intro hEq
      have hDisj := (List.nodup_append.mp hNodupSorted).2.2
      have hXIn : x.id ∈ before.map (·.id) := List.mem_map.mpr ⟨x, hx, rfl⟩
      have hUIn : u.id ∈ u.id :: after.map (·.id) := List.mem_cons_self ..
      exact hDisj x.id hXIn u.id hUIn hEq
    exact ⟨hNeId, hRank⟩
  have hBeforeNodup : (before.map (·.id)).Nodup := (List.nodup_append.mp hNodupSorted).1
  have hBeforeSub :
      ∀ id ∈ before.map (·.id),
        id ∈ (set.filter (fun x => decide (x.id ≠ u.id ∧ holderRank holder x = .unmet))).map (·.id) := by
    intro id hid
    rw [List.mem_map] at hid
    rcases hid with ⟨x, hxBefore, rfl⟩
    have hxSorted : x ∈ sorted := by rw [hSplit]; exact List.mem_append_left _ hxBefore
    have hxSet : x ∈ set := (mem_sortBy (headBefore holder) set x).mp hxSorted
    have ⟨hNeId, hRank⟩ := hBeforeUnmet x hxBefore
    exact List.mem_map.mpr ⟨x, List.mem_filter.mpr ⟨hxSet, by simp [hNeId, hRank]⟩, rfl⟩
  have hBeforeLen :
      before.length ≤
        (set.filter (fun x => decide (x.id ≠ u.id ∧ holderRank holder x = .unmet))).length := by
    have hLen := nodup_length_le_of_subset _ _ hBeforeNodup hBeforeSub
    simpa [List.length_map] using hLen
  refine ⟨?_, ?_⟩
  · intro hAtMostOne
    have hLeOne : before.length ≤ 1 := Nat.le_trans hBeforeLen hAtMostOne
    show u ∈ sorted.take HEADS_PER_SET
    rw [hSplit]
    cases before with
    | nil => simp [HEADS_PER_SET]
    | cons w ws =>
      cases ws with
      | nil => simp [HEADS_PER_SET]
      | cons _ _ => simp at hLeOne
  · intro hAllOthersNotUnmet
    have hEmpty : before = [] := by
      cases hB : before with
      | nil => rfl
      | cons w ws =>
        have hwIn : w ∈ before := by rw [hB]; exact List.mem_cons_self ..
        have ⟨hNeId, hRank⟩ := hBeforeUnmet w hwIn
        have hwSorted : w ∈ sorted := by rw [hSplit]; exact List.mem_append_left _ hwIn
        have hwSet : w ∈ set := (mem_sortBy (headBefore holder) set w).mp hwSorted
        have hwNeU : w ≠ u := fun h => hNeId (by rw [h])
        exact absurd hRank (hAllOthersNotUnmet w hwSet hwNeU)
    show (sorted.take HEADS_PER_SET).head? = some u ∧ u ∈ sorted.take HEADS_PER_SET
    rw [hSplit, hEmpty]
    simp [HEADS_PER_SET]

/-- **Concrete 2-old-heads anti-eviction corollary**: inside one signer set, two old `current` or
    `stale` heads (`old1`, `old2`), even with arbitrarily later `expires` (e.g. 29 days vs 14 days),
    can never evict an `unmet` head `u` from `keepHeads`; `u` is kept first. -/
theorem scope_two_old_heads_cannot_evict_unmet
    (holder : HolderView) (old1 old2 u : ScopeHead)
    (hNonEmpty : u.counted ≠ [])
    (hSameSet1 : old1.counted = u.counted) (hSameSet2 : old2.counted = u.counted)
    (hDistinct : ([old1, old2, u].map (·.id)).Nodup)
    (huUnmet : holderRank holder u = .unmet)
    (hOld1 : holderRank holder old1 = .current ∨ holderRank holder old1 = .stale)
    (hOld2 : holderRank holder old2 = .current ∨ holderRank holder old2 = .stale) :
    (keepHeads holder [old1, old2, u]).head? = some u ∧
    u ∈ keepHeads holder [old1, old2, u] := by
  have hId12 : old1.id ≠ old2.id := by
    simp only [List.map_cons, List.nodup_cons, List.mem_cons] at hDistinct
    intro h; exact hDistinct.1 (Or.inl h)
  have hId1u : old1.id ≠ u.id := by
    simp only [List.map_cons, List.nodup_cons, List.mem_cons] at hDistinct
    intro h; exact hDistinct.1 (Or.inr (Or.inl h))
  have hId2u : old2.id ≠ u.id := by
    simp only [List.map_cons, List.nodup_cons, List.mem_cons] at hDistinct
    intro h; exact hDistinct.2.1 (Or.inl h)
  have hNotEmpty : u.counted.isEmpty = false := by
    cases hC : u.counted with
    | nil => exact absurd hC hNonEmpty
    | cons _ _ => rfl
  have hUnique : filterValidUniqueHeads [old1, old2, u] = [old1, old2, u] := by
    simp [filterValidUniqueHeads, filterValidUniqueHeads.go,
      hSameSet1, hSameSet2, hNotEmpty, Ne.symm hId12, Ne.symm hId1u, Ne.symm hId2u]
  have hGrouped : groupByCounted [old1, old2, u] = [(u.counted, [old1, old2, u])] := by
    simp [groupByCounted, addToSetGroup, hSameSet1, hSameSet2]
  have hKeepEq : keepHeads holder [old1, old2, u] = pruneSet holder [old1, old2, u] := by
    unfold keepHeads
    dsimp only
    rw [hUnique, hGrouped]
    simp only [List.map_cons, List.map_nil, sortBy, insertBy]
    have hLen : (pruneSet holder [old1, old2, u]).length ≤ 2 :=
      List.length_take_le HEADS_PER_SET _
    cases hP : pruneSet holder [old1, old2, u] with
    | nil => simp [HEADS_PER_ROOT]
    | cons a rest =>
      cases rest with
      | nil => simp [HEADS_PER_ROOT]
      | cons b rest2 =>
        cases rest2 with
        | nil => simp [HEADS_PER_ROOT]
        | cons _ _ =>
          rw [hP] at hLen
          simp at hLen
  rw [hKeepEq]
  have hPrune := (scope_unmet_not_evicted_by_old_heads holder [old1, old2, u] u
    hDistinct (by simp) huUnmet).2
  apply hPrune
  intro x hx hNe
  simp only [List.mem_cons, List.not_mem_nil, or_false] at hx
  rcases hx with rfl | rfl | rfl
  · cases hOld1 with
    | inl h => rw [h]; decide
    | inr h => rw [h]; decide
  · cases hOld2 with
    | inl h => rw [h]; decide
    | inr h => rw [h]; decide
  · exact absurd rfl hNe

/-- **Cardinality bound (per signer set)**: `keepHeads` keeps at most `HEADS_PER_SET` (2) heads
    for any counted-signer set `s`. -/
theorem scope_keepHeads_per_set_bounded
    (holder : HolderView) (heads : List ScopeHead) (s : List PersonId) :
    ((keepHeads holder heads).filter (fun h => decide (h.counted = s))).length ≤ HEADS_PER_SET := by
  unfold keepHeads
  dsimp only
  let unique := filterValidUniqueHeads heads
  let rawGroups := groupByCounted unique
  let pruned := rawGroups.map (fun p => pruneSet holder p.2)
  let ordered := sortBy (groupBefore holder) pruned
  have hInv : GroupInv rawGroups := groupByCounted_inv unique
  have hPrunedLe :
      (pruned.filter (fun g => g.any (fun h => decide (h.counted = s)))).length ≤ 1 :=
    filter_matching_groups_le_one holder rawGroups hInv s
  have hOrderedLe :
      (ordered.filter (fun g => g.any (fun h => decide (h.counted = s)))).length ≤ 1 := by
    show ((sortBy (groupBefore holder) pruned).filter
      (fun g => g.any (fun h => decide (h.counted = s)))).length ≤ 1
    rw [filter_length_sortBy]
    exact hPrunedLe
  have hR0 := Nat.le_trans (filter_round_le_matching_groups ordered 0 s) hOrderedLe
  have hR1 := Nat.le_trans (filter_round_le_matching_groups ordered 1 s) hOrderedLe
  have hTake := filter_take_length_le (fun h : ScopeHead => decide (h.counted = s)) HEADS_PER_ROOT
    (ordered.filterMap (fun g => g[0]?) ++ ordered.filterMap (fun g => g[1]?))
  rw [List.filter_append, List.length_append] at hTake
  have hPerSet : HEADS_PER_SET = 2 := rfl
  show (((ordered.filterMap (fun g => g[0]?) ++ ordered.filterMap (fun g => g[1]?)).take
    HEADS_PER_ROOT).filter (fun h : ScopeHead => decide (h.counted = s))).length ≤ HEADS_PER_SET
  omega

/-- **Cardinality bound (per root)**: `keepHeads` keeps at most `HEADS_PER_ROOT` (16) heads
    in total for a root. -/
theorem scope_keepHeads_per_root_bounded
    (holder : HolderView) (heads : List ScopeHead) :
    (keepHeads holder heads).length ≤ HEADS_PER_ROOT := by
  unfold keepHeads
  exact List.length_take_le HEADS_PER_ROOT _

end XpScapes.Scope
