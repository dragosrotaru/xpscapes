/-!
# Step 5 `xpscapes-delegation@1` Safety Theorems

Formalizes the core safety invariants of XP Scapes scoped delegation (`xpscapes-delegation@1`):
- Documentation: `docs/packages/protocol/scope.md` and `docs/packages/protocol/policy-change.md`
  ("One device key, one person").
- TypeScript: `packages/protocol/src/modules/release/_domain/scope.ts`,
  `packages/protocol/src/modules/release/_domain/scope-records.ts`, and
  `packages/protocol/src/modules/release/_domain/shared.ts` (`sharedKeys`).
- Rust: `packages/protocol/conformance/rust/src/scope.rs` and
  `packages/protocol/conformance/rust/src/devices.rs` (`independent_with`).

Key invariants completely machine-checked in pure Lean 4 core:
1. `scope_withholding_never_resets`: whenever `seg.rootVersion > reader.rootTop`,
   `checkCheckpointRoot seg reader = .cannotVerify` (and NEVER `.dropped` or `.reset`),
   proving withholding newer root rotations cannot force a checkpoint rollback/reset.
2. `scope_head_pool_one_vote_per_person` & `scope_single_person_cannot_meet_two_threshold`:
   pooling signatures across duplicate-bytes head copies counts at most one vote per distinct
   authorized person (`Nodup`) and disqualifies shared device keys, so a single person with
   arbitrarily many device keys can NEVER satisfy `threshold ≥ 2`.
3. `scope_single_holder_ignores_foreign_scope`: a single-scope holder ranking heads strictly
   on its own scope assigns identical rank regardless of fresher timestamps on foreign or
   backup scopes, so a newer backup-scope head can NEVER outrank a newer own-scope head.
-/

namespace XpScapes.Scope

/-- Canonical statement identifier (`stmt1:<64 hex>`). -/
abbrev StatementId := String

/-- Canonical person identifier (`keylog1:<64 hex>`). -/
abbrev PersonId := String

/-- Canonical device key line. -/
abbrev KeyId := String

/-- Canonical scope identifier (e.g. `software:cli/main` or `registry:official/main`). -/
abbrev ScopeId := String

/-! ## Part 1: Root-Version Withholding Resistance (P11–P15) -/

/-- Outcome of checking a stored checkpoint segment against the reader's root walk. -/
inductive CheckpointRootOutcome where
  | valid
  | cannotVerify
  | dropped
  | reset
  deriving DecidableEq, Repr

/-- Checkpoint segment metadata tying a stored scope checkpoint to the root version that granted it. -/
structure CheckpointSegment where
  grantId : StatementId
  rootVersion : Nat
  deriving DecidableEq, Repr

/-- Reader's current view of the root policy walk and scope chain state. -/
structure ReaderScopeState where
  rootTop : Nat
  activeGrants : List StatementId
  revokedGrants : List StatementId
  deriving DecidableEq, Repr

/--
Check a stored checkpoint segment against the reader's root state.

Crucially, if `seg.rootVersion > reader.rootTop`, the reader does not yet hold the root policy
version under which `seg` was authorized, so it MUST return `.cannotVerify` rather than
`.dropped` or `.reset` — preventing an adversary from withholding newer root changes to trick
a reader into rolling back or clearing its checkpoint.
-/
def checkCheckpointRoot (seg : CheckpointSegment) (reader : ReaderScopeState) :
    CheckpointRootOutcome :=
  if seg.rootVersion > reader.rootTop then
    .cannotVerify
  else if seg.grantId ∈ reader.revokedGrants then
    .reset
  else if seg.grantId ∈ reader.activeGrants then
    .valid
  else
    .dropped

/-- **Theorem 1 (`scope_withholding_never_resets`)**: whenever `seg.rootVersion > reader.rootTop`,
    `checkCheckpointRoot seg reader = .cannotVerify` (and NEVER `.dropped` or `.reset`). -/
theorem scope_withholding_never_resets
    (seg : CheckpointSegment) (reader : ReaderScopeState)
    (hAhead : seg.rootVersion > reader.rootTop) :
    checkCheckpointRoot seg reader = .cannotVerify ∧
    checkCheckpointRoot seg reader ≠ .dropped ∧
    checkCheckpointRoot seg reader ≠ .reset := by
  unfold checkCheckpointRoot
  simp [hAhead]

/-! ## Part 2: Duplicate-Head Signature Pooling & One-Vote-Per-Person (P4) -/

/-- One signature item over a canonical `scope-head` byte string (`HeadFile.signatures`). -/
structure HeadSignature where
  person : PersonId
  key : KeyId
  valid : Bool
  deriving DecidableEq, Repr

/--
One device key, one person (`sharedKeys` in `shared.ts`, `independent_with` in `devices.rs`):
true iff `k` produced valid signatures attributed to two distinct persons in `sigs`.
-/
def isSharedKey (sigs : List HeadSignature) (k : KeyId) : Bool :=
  sigs.any (fun s1 =>
    s1.valid && decide (s1.key = k) &&
    sigs.any (fun s2 => s2.valid && decide (s2.key = k) && decide (s2.person ≠ s1.person)))

/-- Deduplicate a list of person IDs so each distinct person is counted at most once. -/
def dedupPersons : List PersonId → List PersonId
  | [] => []
  | p :: rest =>
    let tail := dedupPersons rest
    if p ∈ tail then tail else p :: tail

private theorem mem_dedupPersons (l : List PersonId) (x : PersonId) :
    x ∈ dedupPersons l ↔ x ∈ l := by
  induction l with
  | nil => simp [dedupPersons]
  | cons p rest ih =>
    simp only [dedupPersons]
    split
    · rename_i hIn
      constructor
      · intro hx; exact List.mem_cons_of_mem p (ih.mp hx)
      · intro hx
        rw [List.mem_cons] at hx
        cases hx with
        | inl hEq => subst hEq; exact hIn
        | inr hRest => exact ih.mpr hRest
    · rename_i hNotIn
      simp [ih]

private theorem nodup_dedupPersons (l : List PersonId) : (dedupPersons l).Nodup := by
  induction l with
  | nil => simp [dedupPersons]
  | cons p rest ih =>
    simp only [dedupPersons]
    split
    · exact ih
    · rename_i hNotIn
      exact List.nodup_cons.mpr ⟨hNotIn, ih⟩

private theorem dedupPersons_length_le_one_of_const
    (l : List PersonId) (p : PersonId) (hAll : ∀ x ∈ l, x = p) :
    (dedupPersons l).length ≤ 1 := by
  induction l with
  | nil => simp [dedupPersons]
  | cons x rest ih =>
    have hx : x = p := hAll x (List.mem_cons_self ..)
    have hRest : ∀ y ∈ rest, y = p := fun y hy => hAll y (List.mem_cons_of_mem x hy)
    have ihLen := ih hRest
    simp only [dedupPersons]
    split
    · exact ihLen
    · rename_i hNotIn
      cases hTail : dedupPersons rest with
      | nil => simp
      | cons q qs =>
        have hqMem : q ∈ dedupPersons rest := by rw [hTail]; exact List.mem_cons_self ..
        have hqRest : q ∈ rest := (mem_dedupPersons rest q).mp hqMem
        have hqEq : q = p := hRest q hqRest
        have hxInTail : x ∈ dedupPersons rest := by
          rw [hTail, hx, ← hqEq]
          exact List.mem_cons_self ..
        exact absurd hxInTail hNotIn

/--
Pool signature items across one or more duplicate-bytes head copies (`headCopies.flatten`),
filtering to valid signatures by authorized head signers with non-shared device keys and
deduplicating to at most one counted approval per distinct `person`.
-/
def poolHeadSigners (authorized : List PersonId) (sigs : List HeadSignature) : List PersonId :=
  dedupPersons
    ((sigs.filter (fun s =>
      s.valid && decide (s.person ∈ authorized) && !isSharedKey sigs s.key)).map (fun s => s.person))

/-- Pool signatures across multiple duplicate-bytes head copies. -/
def poolHeadCopies (authorized : List PersonId) (copies : List (List HeadSignature)) :
    List PersonId :=
  poolHeadSigners authorized copies.flatten

/-- **Theorem 2 (`scope_head_pool_one_vote_per_person`)**: the counted approval list produced
    by `poolHeadSigners` has `Nodup` over `person` IDs, and every counted person is authorized
    and backed by a valid, non-shared input signature. -/
theorem scope_head_pool_one_vote_per_person
    (authorized : List PersonId) (sigs : List HeadSignature) :
    (poolHeadSigners authorized sigs).Nodup ∧
    (∀ p ∈ poolHeadSigners authorized sigs,
      p ∈ authorized ∧
      ∃ s ∈ sigs, s.person = p ∧ s.valid = true ∧ isSharedKey sigs s.key = false) := by
  unfold poolHeadSigners
  refine ⟨nodup_dedupPersons _, ?_⟩
  intro p hp
  rw [mem_dedupPersons] at hp
  rw [List.mem_map] at hp
  rcases hp with ⟨s, hsFilt, hsPerson⟩
  rw [List.mem_filter] at hsFilt
  rcases hsFilt with ⟨hsIn, hsCond⟩
  simp only [Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hsCond
  subst hsPerson
  exact ⟨hsCond.1.2, s, hsIn, rfl, hsCond.1.1, hsCond.2⟩

/-- **Corollary (`scope_single_person_cannot_meet_two_threshold`)**: if every signature in the
    pool belongs to one person `p`, the counted approvals length is at most `1`, so it can
    NEVER satisfy `threshold ≥ 2` regardless of how many device keys `p` holds or how many
    duplicate head copies are pooled. -/
theorem scope_single_person_cannot_meet_two_threshold
    (authorized : List PersonId) (sigs : List HeadSignature)
    (p : PersonId) (threshold : Nat)
    (hSingle : ∀ s ∈ sigs, s.person = p)
    (hThresh : threshold ≥ 2) :
    (poolHeadSigners authorized sigs).length < threshold := by
  unfold poolHeadSigners
  have hAllP : ∀ x ∈ (sigs.filter (fun s =>
      s.valid && decide (s.person ∈ authorized) && !isSharedKey sigs s.key)).map (fun s => s.person),
      x = p := by
    intro x hx
    rw [List.mem_map] at hx
    rcases hx with ⟨s, hsFilt, rfl⟩
    rw [List.mem_filter] at hsFilt
    exact hSingle s hsFilt.1
  have hLeOne := dedupPersons_length_le_one_of_const _ p hAllP
  omega

/-- Any device key shared between valid signatures of two distinct persons is disqualified. -/
theorem scope_shared_key_disqualified
    (sigs : List HeadSignature) (s1 s2 : HeadSignature)
    (h1 : s1 ∈ sigs) (h2 : s2 ∈ sigs)
    (hv1 : s1.valid = true) (hv2 : s2.valid = true)
    (hSameKey : s1.key = s2.key) (hDiffPerson : s1.person ≠ s2.person) :
    isSharedKey sigs s1.key = true := by
  unfold isSharedKey
  rw [List.any_eq_true]
  refine ⟨s1, h1, ?_⟩
  simp only [hv1, decide_true, Bool.and_true, Bool.true_and]
  rw [List.any_eq_true]
  exact ⟨s2, h2, by simp [hv2, hSameKey, Ne.symm hDiffPerson]⟩

/-! ## Part 3: Holder-Relative Head Ranking (P17) -/

/-- One scope's freshness entry inside a `scope-head`. -/
structure ScopeEntry where
  scope : ScopeId
  updatedAt : Nat
  tip : StatementId
  deriving DecidableEq, Repr

/-- Head candidate carrying per-scope freshness entries across one or more scopes. -/
structure RankedHead where
  id : StatementId
  entries : List ScopeEntry
  deriving DecidableEq, Repr

/-- Maximum recorded timestamp for a single `scope` within `head` (0 if absent). -/
def scopeTimestamp (head : RankedHead) (scope : ScopeId) : Nat :=
  head.entries.foldl (fun acc e => if e.scope = scope then Nat.max acc e.updatedAt else acc) 0

/-- Holder-relative rank of `head`: maximum freshness timestamp restricted strictly to
    `heldScopes` (the scopes the holder actually tracks). -/
def holderRank (heldScopes : List ScopeId) (head : RankedHead) : Nat :=
  heldScopes.foldl (fun acc sc => Nat.max acc (scopeTimestamp head sc)) 0

private theorem foldl_scopeTimestamp_eq_filter
    (entries : List ScopeEntry) (own : ScopeId) (acc : Nat) :
    entries.foldl (fun a e => if e.scope = own then Nat.max a e.updatedAt else a) acc =
    (entries.filter (fun e => decide (e.scope = own))).foldl (fun a e => Nat.max a e.updatedAt) acc := by
  induction entries generalizing acc with
  | nil => rfl
  | cons e rest ih =>
    simp only [List.foldl_cons, List.filter_cons]
    by_cases hEq : e.scope = own
    · simp [hEq, ih]
    · simp [hEq, ih]

private theorem filter_foreign_empty
    (extra : List ScopeEntry) (own : ScopeId)
    (hForeign : ∀ e ∈ extra, e.scope ≠ own) :
    extra.filter (fun e => decide (e.scope = own)) = [] := by
  induction extra with
  | nil => rfl
  | cons e rest ih =>
    have hNe : e.scope ≠ own := hForeign e (List.mem_cons_self ..)
    have hRest : ∀ x ∈ rest, x.scope ≠ own := fun x hx => hForeign x (List.mem_cons_of_mem e hx)
    simp [hNe, ih hRest]

/-- For a single-scope holder `[ownScope]`, `holderRank` equals `scopeTimestamp head ownScope`. -/
theorem holderRank_single (ownScope : ScopeId) (head : RankedHead) :
    holderRank [ownScope] head = scopeTimestamp head ownScope := by
  simp [holderRank]

/-- **Theorem 3 (`scope_single_holder_ignores_foreign_scope`)**: a single-scope holder ranking
    only on `ownScope` assigns identical rank to any two heads whose `ownScope` entries agree,
    regardless of arbitrarily fresher timestamps on foreign/backup scopes — and consequently
    a head with a fresher foreign/backup scope can NEVER outrank a head with a fresher `ownScope`. -/
theorem scope_single_holder_ignores_foreign_scope
    (ownScope : ScopeId) (h1 h2 : RankedHead)
    (hSameOwn :
      h1.entries.filter (fun e => decide (e.scope = ownScope)) =
      h2.entries.filter (fun e => decide (e.scope = ownScope))) :
    holderRank [ownScope] h1 = holderRank [ownScope] h2 := by
  rw [holderRank_single, holderRank_single]
  unfold scopeTimestamp
  rw [foldl_scopeTimestamp_eq_filter, foldl_scopeTimestamp_eq_filter, hSameOwn]

/-- Appending or prepending arbitrarily many fresher foreign-scope entries to `backupHead`
    can NEVER allow `backupHead` to outrank a strictly fresher `ownHead` on `ownScope` (P17). -/
theorem scope_foreign_fresher_cannot_outrank_own_scope
    (ownScope : ScopeId) (ownHead backupHead : RankedHead)
    (foreignEntries : List ScopeEntry)
    (hForeign : ∀ e ∈ foreignEntries, e.scope ≠ ownScope)
    (hOwnFresher : scopeTimestamp backupHead ownScope < scopeTimestamp ownHead ownScope) :
    holderRank [ownScope] { backupHead with entries := foreignEntries ++ backupHead.entries } <
      holderRank [ownScope] ownHead := by
  have hSame :
      (foreignEntries ++ backupHead.entries).filter (fun e => decide (e.scope = ownScope)) =
      backupHead.entries.filter (fun e => decide (e.scope = ownScope)) := by
    rw [List.filter_append, filter_foreign_empty foreignEntries ownScope hForeign, List.nil_append]
  have hEq := scope_single_holder_ignores_foreign_scope ownScope
    { backupHead with entries := foreignEntries ++ backupHead.entries } backupHead hSame
  rw [hEq, holderRank_single, holderRank_single]
  exact hOwnFresher

end XpScapes.Scope
