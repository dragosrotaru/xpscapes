/-!
# `followPolicy` Threshold Ownership & Handover Safety

Formalizes XP Scapes ownership policies and multi-owner handover walks:
- TypeScript: `packages/protocol/src/modules/release/_domain/policy.ts` (`policyProblem`,
  `MAX_POLICY_OWNERS = 16`) and `packages/protocol/src/modules/release/_domain/rotation.ts`
  (`checkRotation`, `followPolicy`).
- Rust: `packages/protocol/conformance/rust/src/release_policy.rs` (`policy_problem`) and
  `packages/protocol/conformance/rust/src/rotation.rs` (`check_rotation`, `follow_policy`).

Key invariants completely machine-checked in pure Lean 4 core:
1. `policy_threshold_bounds`: every valid policy satisfies `1 ≤ p.threshold ≤ p.owners.length`.
2. `policy_handover_requires_old_quorum`: a minority of old owners plus 100% of proposed new
   owners (disjoint from old owners) can NEVER pass `stepPolicy` to hijack a project.
3. `policy_chain_preserves_first`: every policy along a valid `followPolicyChain` preserves
   the genesis anchor `firstId`.
4. `policy_chain_version_monotone`: every valid handover strictly increments `version`
   (`old.version < next.version`), ruling out version rollback or replay.
5. `policy_chain_prev_binding`: every non-initial step binds `next.prev = some prev.id`.
-/

namespace XpScapes.Policy

/-- Canonical policy identifier (`policy1:<64 hex>`). -/
abbrev PolicyId := String

/-- Canonical person identifier (`keylog1:<64 hex>`). -/
abbrev PersonId := String

/-- Maximum number of owners in a policy (`MAX_POLICY_OWNERS` in `policy.ts`). -/
def MAX_POLICY_OWNERS : Nat := 16

/-- Ownership policy at a step of a `followPolicy` walk. -/
structure OwnerPolicy where
  id : PolicyId
  /-- Anchor to the genesis (`first`) policy ID (`chainOf` in `rotation.ts`). -/
  firstId : PolicyId
  owners : List PersonId
  threshold : Nat
  version : Nat
  prev : Option PolicyId
  deriving DecidableEq, Repr

/-- Proposed ownership handover (`policy-rotate`) with old-owner approvals and new-owner joins. -/
structure HandoverStep where
  next : OwnerPolicy
  /-- Keys/persons who approved/anchored the handover. -/
  approvals : List PersonId
  /-- New owners who signed join proofs (`joins` in `rotation.ts`). -/
  joins : List PersonId
  deriving DecidableEq, Repr

/-- Deterministic rejection reasons matching `policyProblem` and `checkRotation`. -/
inductive PolicyError where
  | invalidGenesis
  | invalidOldPolicy
  | invalidNextPolicy
  | chainAnchorMismatch
  | versionNotIncremented
  | prevPolicyMismatch
  | missingNewOwnerJoin
  | insufficientOldQuorum (counted : Nat) (required : Nat)
  deriving DecidableEq, Repr

/-- Decidable check that all owner IDs in a list are pairwise distinct. -/
def allDistinct : List PersonId → Bool
  | [] => true
  | x :: rest => !decide (x ∈ rest) && allDistinct rest

theorem allDistinct_iff_nodup (l : List PersonId) : allDistinct l = true ↔ l.Nodup := by
  induction l with
  | nil => simp [allDistinct]
  | cons x rest ih =>
    simp [allDistinct, ih]

/--
Structural validity of an ownership policy (`policyProblem` in `policy.ts`):
- `1 ≤ owners.length ≤ MAX_POLICY_OWNERS` (16), all owners pairwise distinct (`Nodup`),
- `1 ≤ threshold ≤ owners.length`,
- `1 ≤ version`.
-/
def validPolicy (p : OwnerPolicy) : Bool :=
  !p.owners.isEmpty &&
  decide (p.owners.length ≤ MAX_POLICY_OWNERS) &&
  allDistinct p.owners &&
  decide (1 ≤ p.threshold) &&
  decide (p.threshold ≤ p.owners.length) &&
  decide (1 ≤ p.version)

/-- Validity of a genesis (`first`) policy: valid policy with `version = 1`, `prev = none`,
    and `firstId = id`. -/
def validGenesisPolicy (first : OwnerPolicy) : Bool :=
  validPolicy first &&
  decide (first.version = 1) &&
  decide (first.prev = none) &&
  decide (first.firstId = first.id)

/--
Count how many distinct owners of `old` appear in `approvals`.
Matches `approvals()` in `rotation.ts`, which iterates over `old.owners` (which is `Nodup`),
so neither duplicate approvals nor non-owners (such as newly proposed owners) can inflate the count.
-/
def countOldApprovals (old : OwnerPolicy) (approvals : List PersonId) : Nat :=
  (old.owners.filter (fun o => decide (o ∈ approvals))).length

/--
Check and apply one ownership handover (`checkRotation` in `rotation.ts`):
- Both `old` and `handover.next` pass `validPolicy`.
- `handover.next.firstId = old.firstId` (genesis anchor preserved).
- `handover.next.version = old.version + 1` (strictly monotonic version).
- `handover.next.prev = some old.id` (explicit cryptographic link to previous policy).
- Every newly added owner `o ∈ next.owners \ old.owners` is present in `handover.joins`.
- At least `old.threshold` distinct owners of `old` approved the handover.
-/
def stepPolicy (old : OwnerPolicy) (handover : HandoverStep) :
    Except PolicyError OwnerPolicy :=
  if !validPolicy old then
    .error .invalidOldPolicy
  else if !validPolicy handover.next then
    .error .invalidNextPolicy
  else if handover.next.firstId ≠ old.firstId then
    .error .chainAnchorMismatch
  else if handover.next.version ≠ old.version + 1 then
    .error .versionNotIncremented
  else if handover.next.prev ≠ some old.id then
    .error .prevPolicyMismatch
  else if !(handover.next.owners.filter (fun o => !decide (o ∈ old.owners))).all
      (fun o => decide (o ∈ handover.joins)) then
    .error .missingNewOwnerJoin
  else if countOldApprovals old handover.approvals < old.threshold then
    .error (.insufficientOldQuorum (countOldApprovals old handover.approvals) old.threshold)
  else
    .ok handover.next

/-- Internal walk helper appending each verified policy step in chronological order. -/
def followPolicyWalk : OwnerPolicy → List HandoverStep → Except PolicyError (List OwnerPolicy)
  | cur, [] => .ok [cur]
  | cur, step :: rest =>
    match stepPolicy cur step with
    | .error err => .error err
    | .ok next =>
      match followPolicyWalk next rest with
      | .error err => .error err
      | .ok tail => .ok (cur :: tail)

/--
Walk a sequence of ownership handovers from the genesis policy `first` (`followPolicy` in
`rotation.ts`), returning the full chronological list of accepted policies `[first, p2, ..., pn]`.
-/
def followPolicyChain (first : OwnerPolicy) (steps : List HandoverStep) :
    Except PolicyError (List OwnerPolicy) :=
  if !validGenesisPolicy first then
    .error .invalidGenesis
  else
    followPolicyWalk first steps

/-- Filter-length monotonicity: if `p x = true → q x = true` for all `x ∈ l`, then
    `(l.filter p).length ≤ (l.filter q).length`. -/
private theorem filter_length_le_of_imp {α : Type} (l : List α) (p q : α → Bool)
    (hImp : ∀ x, x ∈ l → p x = true → q x = true) :
    (l.filter p).length ≤ (l.filter q).length := by
  induction l with
  | nil => simp
  | cons x xs ih =>
    have ih' := ih (fun y hy hp => hImp y (List.mem_cons_of_mem x hy) hp)
    simp only [List.filter_cons]
    cases hp : p x with
    | false =>
      cases hq : q x with
      | false => exact ih'
      | true => simp; omega
    | true =>
      have hq : q x = true := hImp x (List.mem_cons_self ..) hp
      simp [hq]
      omega

/-- **Theorem 1 (`policy_threshold_bounds`)**: every valid policy satisfies
    `1 ≤ p.threshold ∧ p.threshold ≤ p.owners.length` (and has `p.owners.Nodup`). -/
theorem policy_threshold_bounds (p : OwnerPolicy) (hValid : validPolicy p = true) :
    1 ≤ p.threshold ∧ p.threshold ≤ p.owners.length := by
  simp only [validPolicy, Bool.and_eq_true, decide_eq_true_eq] at hValid
  exact ⟨hValid.1.1.2, hValid.1.2⟩

/-- Every valid policy has pairwise-distinct owners (`Nodup`) and at most `MAX_POLICY_OWNERS`. -/
theorem policy_owners_nodup_and_bounded (p : OwnerPolicy) (hValid : validPolicy p = true) :
    p.owners.Nodup ∧ 1 ≤ p.owners.length ∧ p.owners.length ≤ MAX_POLICY_OWNERS := by
  simp only [validPolicy, Bool.and_eq_true, Bool.not_eq_true', List.isEmpty_eq_false_iff,
    decide_eq_true_eq] at hValid
  have hNodup := (allDistinct_iff_nodup p.owners).mp hValid.1.1.1.2
  have hMax := hValid.1.1.1.1.2
  have hNonEmpty : 1 ≤ p.owners.length := by
    cases hOw : p.owners with
    | nil => exact absurd hOw hValid.1.1.1.1.1
    | cons _ _ => simp
  exact ⟨hNodup, hNonEmpty, hMax⟩

/-- **Theorem 2 (`policy_handover_requires_old_quorum`)**: if an adversary controls a subset `A`
    of `old.owners` with `(old.owners.filter (fun o => decide (o ∈ A))).length < old.threshold`,
    then NO handover signed exclusively by keys in `A ∪ newOnly` (where `newOnly` is disjoint
    from `old.owners`) can ever pass `stepPolicy`.

    In particular, a minority of old owners plus 100% of proposed new owners CANNOT hijack a project. -/
theorem policy_handover_requires_old_quorum
    (old : OwnerPolicy) (handover : HandoverStep)
    (A newOnly : List PersonId)
    (hMinority : (old.owners.filter (fun o => decide (o ∈ A))).length < old.threshold)
    (hDisjoint : ∀ k, k ∈ newOnly → k ∉ old.owners)
    (hControlled : ∀ k, k ∈ handover.approvals → k ∈ A ∨ k ∈ newOnly) :
    ∀ next, stepPolicy old handover ≠ .ok next := by
  intro next hStep
  have hBound : countOldApprovals old handover.approvals ≤
      (old.owners.filter (fun o => decide (o ∈ A))).length := by
    unfold countOldApprovals
    apply filter_length_le_of_imp
    intro o ho hInApp
    rw [decide_eq_true_eq] at hInApp ⊢
    cases hControlled o hInApp with
    | inl hInA => exact hInA
    | inr hInNew => exact absurd ho (hDisjoint o hInNew)
  have hLt : countOldApprovals old handover.approvals < old.threshold :=
    Nat.lt_of_le_of_lt hBound hMinority
  unfold stepPolicy at hStep
  split at hStep
  · cases hStep
  · split at hStep
    · cases hStep
    · split at hStep
      · cases hStep
      · split at hStep
        · cases hStep
        · split at hStep
          · cases hStep
          · split at hStep
            · cases hStep
            · cases hStep

/-- Single-step link properties extracted from `stepPolicy`. -/
private theorem stepPolicy_props {old next : OwnerPolicy} {h : HandoverStep}
    (hStep : stepPolicy old h = .ok next) :
    next.firstId = old.firstId ∧
    next.version = old.version + 1 ∧
    next.prev = some old.id ∧
    validPolicy next = true := by
  unfold stepPolicy at hStep
  split at hStep
  · cases hStep
  · split at hStep
    · cases hStep
    · split at hStep
      · cases hStep
      · split at hStep
        · cases hStep
        · split at hStep
          · cases hStep
          · split at hStep
            · cases hStep
            · split at hStep
              · cases hStep
              · rename_i _ hValidNext hAnchor hVer hPrev _ _
                injection hStep with hEq
                subst hEq
                have hv : validPolicy h.next = true := by
                  cases hb : validPolicy h.next <;> simp [hb] at hValidNext ⊢
                exact ⟨by simpa using hAnchor, by simpa using hVer, by simpa using hPrev, hv⟩

private theorem followPolicyWalk_preserves_firstId
    (cur : OwnerPolicy) (steps : List HandoverStep) (walk : List OwnerPolicy)
    (hWalk : followPolicyWalk cur steps = .ok walk) :
    ∀ p ∈ walk, p.firstId = cur.firstId := by
  induction steps generalizing cur walk with
  | nil =>
    simp [followPolicyWalk] at hWalk
    subst hWalk
    intro p hp
    simp at hp
    subst hp
    rfl
  | cons step rest ih =>
    simp only [followPolicyWalk] at hWalk
    cases hStep : stepPolicy cur step with
    | error err => simp [hStep] at hWalk
    | ok next =>
      simp only [hStep] at hWalk
      cases hTail : followPolicyWalk next rest with
      | error err => simp [hTail] at hWalk
      | ok tail =>
        simp [hTail] at hWalk
        subst hWalk
        have hFirstEq := (stepPolicy_props hStep).1
        intro p hp
        rw [List.mem_cons] at hp
        cases hp with
        | inl hEq => subst hEq; rfl
        | inr hInTail =>
          rw [ih next tail hTail p hInTail, hFirstEq]

/-- **Theorem 3 (`policy_chain_preserves_first`)**: by induction over any valid
    `followPolicyChain`, every policy in the resulting walk preserves the genesis anchor
    `first.id`. -/
theorem policy_chain_preserves_first
    (first : OwnerPolicy) (steps : List HandoverStep) (walk : List OwnerPolicy)
    (hChain : followPolicyChain first steps = .ok walk) :
    ∀ p ∈ walk, p.firstId = first.id := by
  unfold followPolicyChain at hChain
  split at hChain
  · cases hChain
  · rename_i hGen
    have hGenTrue : validGenesisPolicy first = true := by
      cases hb : validGenesisPolicy first <;> simp [hb] at hGen ⊢
    simp only [validGenesisPolicy, Bool.and_eq_true, decide_eq_true_eq] at hGenTrue
    have hAnchor : first.firstId = first.id := hGenTrue.2
    intro p hp
    rw [followPolicyWalk_preserves_firstId first steps walk hChain p hp, hAnchor]

/-- Helper: head of a walk returned by `followPolicyWalk` is `cur`. -/
private theorem followPolicyWalk_head
    (cur : OwnerPolicy) (steps : List HandoverStep) (walk : List OwnerPolicy)
    (hWalk : followPolicyWalk cur steps = .ok walk) :
    ∃ tail, walk = cur :: tail := by
  cases steps with
  | nil =>
    simp [followPolicyWalk] at hWalk
    exact ⟨[], hWalk.symm⟩
  | cons step rest =>
    simp only [followPolicyWalk] at hWalk
    cases hStep : stepPolicy cur step with
    | error err => simp [hStep] at hWalk
    | ok next =>
      simp only [hStep] at hWalk
      cases hTail : followPolicyWalk next rest with
      | error err => simp [hTail] at hWalk
      | ok tail =>
        simp [hTail] at hWalk
        exact ⟨tail, hWalk.symm⟩

/-- Helper: adjacent elements in `followPolicyWalk` satisfy `next.version = prev.version + 1`
    and `next.prev = some prev.id`. -/
private theorem followPolicyWalk_adjacent
    (cur : OwnerPolicy) (steps : List HandoverStep) (walk : List OwnerPolicy)
    (hWalk : followPolicyWalk cur steps = .ok walk) :
    ∀ (i : Nat) (hi : i + 1 < walk.length),
      walk[i + 1].version = walk[i].version + 1 ∧
      walk[i + 1].prev = some walk[i].id := by
  induction steps generalizing cur walk with
  | nil =>
    simp [followPolicyWalk] at hWalk
    subst hWalk
    intro i hi
    simp at hi
  | cons step rest ih =>
    simp only [followPolicyWalk] at hWalk
    cases hStep : stepPolicy cur step with
    | error err => simp [hStep] at hWalk
    | ok next =>
      simp only [hStep] at hWalk
      cases hTail : followPolicyWalk next rest with
      | error err => simp [hTail] at hWalk
      | ok tail =>
        simp [hTail] at hWalk
        subst hWalk
        have ⟨_, hVer, hPrev, _⟩ := stepPolicy_props hStep
        have ⟨restTail, hTailEq⟩ := followPolicyWalk_head next rest tail hTail
        intro i hi
        cases i with
        | zero =>
          subst hTailEq
          exact ⟨hVer, hPrev⟩
        | succ j =>
          have hj : j + 1 < tail.length := by
            simp only [List.length_cons] at hi
            omega
          exact ih next tail hTail j hj

/-- **Theorem 4 (`policy_chain_version_monotone`)**: every valid handover strictly increments
    `version` (`old.version < next.version`), and across any valid `followPolicyChain`,
    adjacent steps strictly increment `version`, ruling out version rollback or replay. -/
theorem policy_chain_version_monotone
    (first : OwnerPolicy) (steps : List HandoverStep) (walk : List OwnerPolicy)
    (hChain : followPolicyChain first steps = .ok walk) :
    (∀ (i : Nat) (hi : i + 1 < walk.length), walk[i].version < walk[i + 1].version) ∧
    (∀ (i j : Nat) (hi : i < walk.length) (hj : j < walk.length),
      i < j → walk[i].version < walk[j].version) := by
  unfold followPolicyChain at hChain
  split at hChain
  · cases hChain
  · have hAdj := followPolicyWalk_adjacent first steps walk hChain
    have hStepLt : ∀ (i : Nat) (hi : i + 1 < walk.length), walk[i].version < walk[i + 1].version := by
      intro i hi
      have hEq := (hAdj i hi).1
      omega
    refine ⟨hStepLt, ?_⟩
    intro i j hi hj hij
    induction j with
    | zero => omega
    | succ k ihk =>
      have hk : k < walk.length := by omega
      have hLast := hStepLt k hj
      cases Nat.eq_or_lt_of_le (Nat.le_of_lt_succ hij) with
      | inl hEq =>
        subst hEq
        exact hLast
      | inr hLt =>
        exact Nat.lt_trans (ihk hk hLt) hLast

/-- Direct single-step monotonicity corollary for `stepPolicy`. -/
theorem policy_step_version_monotone
    (old next : OwnerPolicy) (handover : HandoverStep)
    (hStep : stepPolicy old handover = .ok next) :
    old.version < next.version := by
  have hVer := (stepPolicy_props hStep).2.1
  omega

/-- **Theorem 5 (`policy_chain_prev_binding`)**: every non-initial step in a valid
    `followPolicyChain` cryptographically binds `walk[i + 1].prev = some walk[i].id`. -/
theorem policy_chain_prev_binding
    (first : OwnerPolicy) (steps : List HandoverStep) (walk : List OwnerPolicy)
    (hChain : followPolicyChain first steps = .ok walk) :
    ∀ (i : Nat) (hi : i + 1 < walk.length), walk[i + 1].prev = some walk[i].id := by
  unfold followPolicyChain at hChain
  split at hChain
  · cases hChain
  · intro i hi
    exact (followPolicyWalk_adjacent first steps walk hChain i hi).2

/-- Direct single-step prev-binding corollary for `stepPolicy`. -/
theorem policy_step_prev_binding
    (old next : OwnerPolicy) (handover : HandoverStep)
    (hStep : stepPolicy old handover = .ok next) :
    next.prev = some old.id :=
  (stepPolicy_props hStep).2.2.1

end XpScapes.Policy
