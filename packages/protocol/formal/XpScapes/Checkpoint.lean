/-!
# Monotonic Checkpoint & Fork-Settlement State Machine

Formalizes the release freshness and checkpoint monotonicity rules of XP Scapes:
- TypeScript: `packages/protocol/src/modules/release/_domain/release.ts` (`verifyRelease` freshness)
  and `packages/protocol/src/modules/release/_domain/scope.ts` (`checkpointMoves`).
- Rust: `packages/protocol/conformance/rust/src/release_policy.rs` (`evaluate_freshness`,
  `checkpoint_moves`).

Every theorem in this module is completely machine-checked in pure Lean 4 core.
-/

namespace XpScapes.Checkpoint

/-- Canonical statement identifier (`stmt1:<64 hex>`). -/
abbrev StatementId := String

/-- Stored reader checkpoint for a branch: last accepted release ID and sequence number. -/
structure Checkpoint where
  id : StatementId
  sequence : Nat
  deriving DecidableEq, Repr

/-- Decoded release header relevant to checkpoint monotonicity and split settlement. -/
structure Release where
  id : StatementId
  sequence : Nat
  prev : Option StatementId
  resolves : List StatementId
  deriving DecidableEq, Repr

/-- Deterministic rejection reasons matching `verifyRelease` freshness failures. -/
inductive CheckpointError where
  | rollback (stored : Nat) (received : Nat)
  | gap (stored : Nat) (received : Nat)
  | sameSeqFork (seq : Nat) (storedId : StatementId) (receivedId : StatementId)
  | unsettledFork (seq : Nat) (storedId : StatementId) (prev : Option StatementId)
  deriving DecidableEq, Repr

/--
Accept a verified release against an optional stored checkpoint.

Matches `verifyRelease` freshness classification (`release.ts`):
- No stored checkpoint (`none`): accepts and records `{ id, sequence }`.
- `rel.sequence < cp.sequence`: rejected (`rollback`).
- `rel.sequence > cp.sequence + 1`: rejected (`gap` / `jump`).
- `rel.sequence = cp.sequence`: accepted idempotently iff `rel.id = cp.id`, else rejected (`sameSeqFork` / `conflict`).
- `rel.sequence = cp.sequence + 1`: accepted iff either:
  1. direct chain `rel.prev = some cp.id` (`next`), or
  2. explicit split settlement `rel.prev = some prevId` with `rel.resolves.length ≥ 2`,
     `cp.id ∈ rel.resolves`, and `prevId ∈ rel.resolves` (`resolved`).
  Otherwise rejected (`unsettledFork` / `fork`).
-/
def acceptRelease (stored : Option Checkpoint) (rel : Release) :
    Except CheckpointError Checkpoint :=
  match stored with
  | none => .ok { id := rel.id, sequence := rel.sequence }
  | some cp =>
    if rel.sequence < cp.sequence then
      .error (.rollback cp.sequence rel.sequence)
    else if rel.sequence > cp.sequence + 1 then
      .error (.gap cp.sequence rel.sequence)
    else if rel.sequence = cp.sequence then
      if rel.id = cp.id then
        .ok cp
      else
        .error (.sameSeqFork cp.sequence cp.id rel.id)
    else
      -- Here `rel.sequence = cp.sequence + 1`.
      if rel.prev = some cp.id then
        .ok { id := rel.id, sequence := rel.sequence }
      else
        match rel.prev with
        | some prevId =>
          if rel.resolves.length ≥ 2 ∧ cp.id ∈ rel.resolves ∧ prevId ∈ rel.resolves then
            .ok { id := rel.id, sequence := rel.sequence }
          else
            .error (.unsettledFork rel.sequence cp.id (some prevId))
        | none =>
          .error (.unsettledFork rel.sequence cp.id none)

/-- Apply a chronological sequence of releases starting from an established checkpoint. -/
def acceptReleases : Checkpoint → List Release → Except CheckpointError Checkpoint
  | cp, [] => .ok cp
  | cp, rel :: rest =>
    match acceptRelease (some cp) rel with
    | .error err => .error err
    | .ok next => acceptReleases next rest

/-- Accepting the same `(id, sequence)` leaves the checkpoint unchanged (idempotence). -/
theorem checkpoint_reaccept_idempotent
    (cp : Checkpoint) (rel : Release)
    (hId : rel.id = cp.id) (hSeq : rel.sequence = cp.sequence) :
    acceptRelease (some cp) rel = .ok cp := by
  simp [acceptRelease, hSeq, hId]

/-- Every accepted transition preserves `cp.sequence ≤ next.sequence`, and strictly advances
    whenever `next.id ≠ cp.id`. -/
theorem checkpoint_sequence_monotone
    (cp next : Checkpoint) (rel : Release)
    (hAcc : acceptRelease (some cp) rel = .ok next) :
    cp.sequence ≤ next.sequence ∧ (next.id ≠ cp.id → cp.sequence < next.sequence) := by
  simp only [acceptRelease] at hAcc
  by_cases hLt : rel.sequence < cp.sequence
  · simp [hLt] at hAcc
  · simp only [hLt, ↓reduceIte] at hAcc
    by_cases hGt : rel.sequence > cp.sequence + 1
    · simp [hGt] at hAcc
    · simp only [hGt, ↓reduceIte] at hAcc
      by_cases hEqSeq : rel.sequence = cp.sequence
      · simp only [hEqSeq, ↓reduceIte] at hAcc
        by_cases hEqId : rel.id = cp.id
        · simp only [hEqId, ↓reduceIte] at hAcc
          injection hAcc with hEq
          subst hEq
          exact ⟨Nat.le_refl _, fun hNe => absurd rfl hNe⟩
        · simp [hEqId] at hAcc
      · simp only [hEqSeq, ↓reduceIte] at hAcc
        have hStep : rel.sequence = cp.sequence + 1 := by omega
        by_cases hDirect : rel.prev = some cp.id
        · simp only [hDirect, ↓reduceIte] at hAcc
          injection hAcc with hEq
          subst hEq
          exact ⟨by dsimp; omega, fun _ => by dsimp; omega⟩
        · simp only [hDirect, ↓reduceIte] at hAcc
          cases hPrev : rel.prev with
          | none => simp [hPrev] at hAcc
          | some prevId =>
            simp only [hPrev] at hAcc
            by_cases hSettle : rel.resolves.length ≥ 2 ∧ cp.id ∈ rel.resolves ∧ prevId ∈ rel.resolves
            · simp only [hSettle] at hAcc
              injection hAcc with hEq
              subst hEq
              exact ⟨by dsimp; omega, fun _ => by dsimp; omega⟩
            · simp [hSettle] at hAcc

/-- Any release with `rel.sequence < cp.sequence` is always rejected (no rollback). -/
theorem checkpoint_no_rollback
    (cp : Checkpoint) (rel : Release)
    (hLt : rel.sequence < cp.sequence) :
    acceptRelease (some cp) rel = .error (.rollback cp.sequence rel.sequence) := by
  unfold acceptRelease
  simp [hLt]

/-- Any release with `rel.sequence > cp.sequence + 1` is always rejected (no sequence gap). -/
theorem checkpoint_no_gap
    (cp : Checkpoint) (rel : Release)
    (hGt : rel.sequence > cp.sequence + 1) :
    acceptRelease (some cp) rel = .error (.gap cp.sequence rel.sequence) := by
  unfold acceptRelease
  have hNotLt : ¬ (rel.sequence < cp.sequence) := by omega
  simp [hNotLt, hGt]

/-- Any release at the same sequence with a different ID is always rejected (equivocation refused). -/
theorem checkpoint_fork_rejected_same_seq
    (cp : Checkpoint) (rel : Release)
    (hSeq : rel.sequence = cp.sequence) (hNe : rel.id ≠ cp.id) :
    acceptRelease (some cp) rel = .error (.sameSeqFork cp.sequence cp.id rel.id) := by
  simp [acceptRelease, hSeq, hNe]

/-- Any accepted release advancing to `cp.sequence + 1` either chains directly from `cp.id`
    or explicitly settles the fork by naming both `cp.id` and `prevId` in `rel.resolves`
    with `rel.resolves.length ≥ 2`. -/
theorem checkpoint_fork_settlement_binds_old_id
    (cp next : Checkpoint) (rel : Release)
    (hAcc : acceptRelease (some cp) rel = .ok next)
    (hSeq : next.sequence = cp.sequence + 1) :
    rel.prev = some cp.id ∨
      (∃ prevId, rel.prev = some prevId ∧ prevId ≠ cp.id ∧
        cp.id ∈ rel.resolves ∧ prevId ∈ rel.resolves ∧ rel.resolves.length ≥ 2) := by
  simp only [acceptRelease] at hAcc
  by_cases hLt : rel.sequence < cp.sequence
  · simp [hLt] at hAcc
  · simp only [hLt, ↓reduceIte] at hAcc
    by_cases hGt : rel.sequence > cp.sequence + 1
    · simp [hGt] at hAcc
    · simp only [hGt, ↓reduceIte] at hAcc
      by_cases hEqSeq : rel.sequence = cp.sequence
      · simp only [hEqSeq, ↓reduceIte] at hAcc
        by_cases hEqId : rel.id = cp.id
        · simp only [hEqId, ↓reduceIte] at hAcc
          injection hAcc with hEq
          subst hEq
          omega
        · simp [hEqId] at hAcc
      · simp only [hEqSeq, ↓reduceIte] at hAcc
        by_cases hDirect : rel.prev = some cp.id
        · exact Or.inl hDirect
        · simp only [hDirect, ↓reduceIte] at hAcc
          cases hPrev : rel.prev with
          | none => simp [hPrev] at hAcc
          | some prevId =>
            simp only [hPrev] at hAcc
            by_cases hSettle : rel.resolves.length ≥ 2 ∧ cp.id ∈ rel.resolves ∧ prevId ∈ rel.resolves
            · have hNePrev : prevId ≠ cp.id := by
                intro hEq
                apply hDirect
                rw [hPrev, hEq]
              exact Or.inr ⟨prevId, rfl, hNePrev, hSettle.2.1, hSettle.2.2, hSettle.1⟩
            · simp [hSettle] at hAcc

/-- Induction over a release list: every valid accepted sequence preserves monotonicity
    `start.sequence ≤ finish.sequence`. -/
theorem checkpoint_chain_monotone
    (start finish : Checkpoint) (rels : List Release)
    (hRun : acceptReleases start rels = .ok finish) :
    start.sequence ≤ finish.sequence := by
  induction rels generalizing start with
  | nil =>
    simp [acceptReleases] at hRun
    subst hRun
    exact Nat.le_refl _
  | cons rel rest ih =>
    simp only [acceptReleases] at hRun
    cases hStep : acceptRelease (some start) rel with
    | error err =>
      simp [hStep] at hRun
    | ok mid =>
      simp [hStep] at hRun
      have h1 := (checkpoint_sequence_monotone start mid rel hStep).1
      have h2 := ih mid hRun
      exact Nat.le_trans h1 h2

/-- No sequence gap can accumulate across a valid chain: `finish.sequence ≤ start.sequence + rels.length`. -/
theorem checkpoint_chain_bounded_advance
    (start finish : Checkpoint) (rels : List Release)
    (hRun : acceptReleases start rels = .ok finish) :
    finish.sequence ≤ start.sequence + rels.length := by
  induction rels generalizing start with
  | nil =>
    simp [acceptReleases] at hRun
    subst hRun
    omega
  | cons rel rest ih =>
    simp only [acceptReleases] at hRun
    cases hStep : acceptRelease (some start) rel with
    | error err =>
      simp [hStep] at hRun
    | ok mid =>
      simp [hStep] at hRun
      have hStepBound : mid.sequence ≤ start.sequence + 1 := by
        simp only [acceptRelease] at hStep
        by_cases hLt : rel.sequence < start.sequence
        · simp [hLt] at hStep
        · simp only [hLt, ↓reduceIte] at hStep
          by_cases hGt : rel.sequence > start.sequence + 1
          · simp [hGt] at hStep
          · simp only [hGt, ↓reduceIte] at hStep
            by_cases hEqSeq : rel.sequence = start.sequence
            · simp only [hEqSeq, ↓reduceIte] at hStep
              by_cases hEqId : rel.id = start.id
              · simp only [hEqId, ↓reduceIte] at hStep
                injection hStep with hEq; subst hEq; omega
              · simp [hEqId] at hStep
            · simp only [hEqSeq, ↓reduceIte] at hStep
              by_cases hDirect : rel.prev = some start.id
              · simp only [hDirect, ↓reduceIte] at hStep
                injection hStep with hEq; subst hEq; dsimp; omega
              · simp only [hDirect, ↓reduceIte] at hStep
                cases hPrev : rel.prev with
                | none => simp [hPrev] at hStep
                | some prevId =>
                  simp only [hPrev] at hStep
                  by_cases hSettle :
                      rel.resolves.length ≥ 2 ∧ start.id ∈ rel.resolves ∧ prevId ∈ rel.resolves
                  · simp only [hSettle] at hStep
                    injection hStep with hEq; subst hEq; dsimp; omega
                  · simp [hSettle] at hStep
      have hRest := ih mid hRun
      simp only [List.length_cons]
      omega

end XpScapes.Checkpoint
