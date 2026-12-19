/-!
# Key Log L1/L2/L3 & Recovery Key Isolation

Formalizes the person key log state machine of XP Scapes:
- TypeScript: `packages/protocol/src/modules/identity/_domain/keylog.ts`
  (`MAX_LOG_ENTRIES = 128`, `verifyLog`, `signerAt`, `mergeLogs`).
- Rust: `packages/protocol/conformance/rust/src/release_policy.rs`
  (`MAX_LOG_ENTRIES = 128`, `verify_log`, `signer_at`, `merge_logs`).

Key invariants completely machine-checked in pure Lean 4 core:
1. `keylog_genesis_pins_person_id`: valid extensions never alter `personId`.
2. `keylog_length_bounded`: every valid key log satisfies `state.count ≤ MAX_KEYLOG_ENTRIES` (128).
3. `keylog_revoked_disjoint_active`: revoked keys are strictly disjoint from active devices,
   never reactivated, and cannot validly sign a later entry (L1).
4. `keylog_recovery_disjoint_devices`: recovery/rotation keys remain strictly disjoint from
   active and revoked device keys across every valid step (L3).
5. `keylog_device_compromise_cannot_forge_recovery`: a set of compromised device keys alone
   (containing zero recovery keys) can never satisfy a recovery-authorized rotation step (L3).
-/

namespace XpScapes.KeyLog

/-- Canonical key line identifier (e.g. `sk-ssh-ed25519@openssh.com ...`). -/
abbrev KeyId := String

/-- Canonical person identifier (`keylog1:<64 hex>`, hash of genesis entry). -/
abbrev PersonId := String

/-- Canonical key log entry identifier (`keylog1:<64 hex>`). -/
abbrev EntryId := String

/-- Maximum number of entries in a person's key log (`MAX_LOG_ENTRIES` in `keylog.ts`). -/
def MAX_KEYLOG_ENTRIES : Nat := 128

/-- Exclusive key role within a person's key log. -/
inductive KeyRole where
  | device
  | recovery
  deriving DecidableEq, Repr

/-- Key log entry kind: genesis `inception` (seq 0) or subsequent `rotation` (seq ≥ 1). -/
inductive EntryKind where
  | inception
  | rotation
  deriving DecidableEq, Repr

/-- Decoded key log entry with pre-verified signer key lines. -/
structure KeyLogEntry where
  id : EntryId
  kind : EntryKind
  seq : Nat
  prev : Option EntryId
  devices : List KeyId
  nextRecovery : List KeyId
  reveal : Option KeyId
  signers : List KeyId
  deriving DecidableEq, Repr

/-- Verified cumulative state of a person's key log. -/
structure KeyLogState where
  personId : PersonId
  head : EntryId
  activeDevices : List KeyId
  revokedDevices : List KeyId
  recoveryKeys : List KeyId
  allRecoveryKeys : List KeyId
  count : Nat
  deriving DecidableEq, Repr

/-- Deterministic rejection reasons matching `verifyLog`. -/
inductive KeyLogError where
  | emptyLog
  | lengthLimitExceeded
  | invalidInception
  | invalidRotationLink
  | emptyKeyList
  | duplicateDeviceKey
  | recoveryDeviceOverlap
  | missingReveal
  | uncommittedReveal
  | revokedKeyReused
  | missingRequiredSignature
  | unauthorizedSigner
  deriving DecidableEq, Repr

/-- Decidable check that all elements of a list are pairwise distinct. -/
def allDistinct : List KeyId → Bool
  | [] => true
  | k :: rest => !decide (k ∈ rest) && allDistinct rest

theorem allDistinct_iff_nodup (l : List KeyId) : allDistinct l = true ↔ l.Nodup := by
  induction l with
  | nil => simp [allDistinct]
  | cons k rest ih =>
    simp [allDistinct, ih]

/-- Decidable check that two key lists share no key. -/
def disjointList (xs ys : List KeyId) : Bool :=
  xs.all (fun x => !decide (x ∈ ys))

theorem disjointList_iff (xs ys : List KeyId) :
    disjointList xs ys = true ↔ ∀ k, k ∈ xs → k ∉ ys := by
  simp [disjointList, List.all_eq_true]

/-- Decidable subset check `xs ⊆ ys`. -/
def subsetList (xs ys : List KeyId) : Bool :=
  xs.all (fun x => decide (x ∈ ys))

theorem subsetList_iff (xs ys : List KeyId) :
    subsetList xs ys = true ↔ ∀ k, k ∈ xs → k ∈ ys := by
  simp [subsetList, List.all_eq_true]

/--
Initialize a key log state from its genesis `inception` entry (entry 0).

Matches `verifyLog` checks (4)-(9) and (15)-(16) for `at = 0` in `keylog.ts`:
- `kind = .inception`, `seq = 0`, `prev = none`, `reveal = none`.
- Non-empty, duplicate-free `devices`; non-empty `nextRecovery`.
- No device key is also a committed recovery key (rule 9).
- Every initial device key signs the inception entry, and no other key signs it.
- Pins `personId := entry.id`.
-/
def initKeyLog (entry : KeyLogEntry) : Except KeyLogError KeyLogState :=
  if entry.kind ≠ .inception ∨ entry.seq ≠ 0 ∨ entry.prev ≠ none ∨ entry.reveal ≠ none then
    .error .invalidInception
  else if entry.devices.isEmpty || entry.nextRecovery.isEmpty then
    .error .emptyKeyList
  else if !allDistinct entry.devices then
    .error .duplicateDeviceKey
  else if !disjointList entry.devices entry.nextRecovery then
    .error .recoveryDeviceOverlap
  else if !subsetList entry.devices entry.signers then
    .error .missingRequiredSignature
  else if !subsetList entry.signers entry.devices then
    .error .unauthorizedSigner
  else
    .ok {
      personId := entry.id
      head := entry.id
      activeDevices := entry.devices
      revokedDevices := []
      recoveryKeys := entry.nextRecovery
      allRecoveryKeys := entry.nextRecovery
      count := 1
    }

/--
Advance a verified key log state by one `rotation` entry.

Matches `verifyLog` checks (4)-(16) for `at ≥ 1` in `keylog.ts`, with strict revocation finality:
- Rejects when `state.count ≥ MAX_KEYLOG_ENTRIES` (128).
- Requires `kind = .rotation`, `seq = state.count`, `prev = some state.head`.
- Requires a revealed recovery key `rev ∈ state.recoveryKeys` that signs the entry (rule 10).
- Enforces full recovery/device role separation across all past and current keys (rules 9, 11-13).
- Records removed devices in `revokedDevices` and forbids reactivating any revoked device key.
- Requires every newly added device key to sign the entry, and rejects any signer other than
  `rev` and the newly added device keys.
- Preserves `state.personId` unchanged.
-/
def stepKeyLog (state : KeyLogState) (entry : KeyLogEntry) : Except KeyLogError KeyLogState :=
  if state.count ≥ MAX_KEYLOG_ENTRIES then
    .error .lengthLimitExceeded
  else if entry.kind ≠ .rotation ∨ entry.seq ≠ state.count ∨ entry.prev ≠ some state.head then
    .error .invalidRotationLink
  else if entry.devices.isEmpty || entry.nextRecovery.isEmpty then
    .error .emptyKeyList
  else if !allDistinct entry.devices then
    .error .duplicateDeviceKey
  else
    match entry.reveal with
    | none => .error .missingReveal
    | some rev =>
      if !(rev ∈ state.recoveryKeys) then
        .error .uncommittedReveal
      else if rev ∈ state.activeDevices ∨ rev ∈ state.revokedDevices then
        .error .recoveryDeviceOverlap
      else if !disjointList entry.devices entry.nextRecovery then
        .error .recoveryDeviceOverlap
      else if !disjointList entry.devices (rev :: state.allRecoveryKeys) then
        .error .recoveryDeviceOverlap
      else if !disjointList entry.nextRecovery state.activeDevices ||
              !disjointList entry.nextRecovery state.revokedDevices then
        .error .recoveryDeviceOverlap
      else if !disjointList entry.devices state.revokedDevices then
        .error .revokedKeyReused
      else if !subsetList
          (rev :: entry.devices.filter (fun k => !decide (k ∈ state.activeDevices)))
          entry.signers then
        .error .missingRequiredSignature
      else if !subsetList
          entry.signers
          (rev :: entry.devices.filter (fun k => !decide (k ∈ state.activeDevices))) then
        .error .unauthorizedSigner
      else
        .ok {
          personId := state.personId
          head := entry.id
          activeDevices := entry.devices
          revokedDevices :=
            state.revokedDevices ++
              state.activeDevices.filter (fun k => !decide (k ∈ entry.devices))
          recoveryKeys := entry.nextRecovery
          allRecoveryKeys := state.allRecoveryKeys ++ entry.nextRecovery
          count := state.count + 1
        }

/-- Apply a list of rotation entries sequentially from an initial state. -/
def applyRotations : KeyLogState → List KeyLogEntry → Except KeyLogError KeyLogState
  | st, [] => .ok st
  | st, e :: rest =>
    match stepKeyLog st e with
    | .error err => .error err
    | .ok next => applyRotations next rest

/-- Verify a complete key log from inception through all rotations. -/
def verifyKeyLog : List KeyLogEntry → Except KeyLogError KeyLogState
  | [] => .error .emptyLog
  | genesis :: rest =>
    match initKeyLog genesis with
    | .error err => .error err
    | .ok st0 => applyRotations st0 rest

/-- Validity predicate: `entries` verifies cleanly to `state`. -/
def validKeyLog (entries : List KeyLogEntry) (state : KeyLogState) : Prop :=
  verifyKeyLog entries = .ok state

/-- Role assignment for a key in a verified key log state. -/
def keyRoleOf (st : KeyLogState) (k : KeyId) : Option KeyRole :=
  if k ∈ st.activeDevices ∨ k ∈ st.revokedDevices then
    some .device
  else if k ∈ st.recoveryKeys ∨ k ∈ st.allRecoveryKeys then
    some .recovery
  else
    none

/-- Core inductive state invariant maintained by `initKeyLog` and every `stepKeyLog`. -/
structure KeyLogInvariant (st : KeyLogState) : Prop where
  countPos : 1 ≤ st.count
  countBounded : st.count ≤ MAX_KEYLOG_ENTRIES
  activeNodup : st.activeDevices.Nodup
  revokedDisjointActive : ∀ k, k ∈ st.revokedDevices → k ∉ st.activeDevices
  recoverySubsetAll : ∀ k, k ∈ st.recoveryKeys → k ∈ st.allRecoveryKeys
  allRecoveryDisjointActive : ∀ k, k ∈ st.allRecoveryKeys → k ∉ st.activeDevices
  allRecoveryDisjointRevoked : ∀ k, k ∈ st.allRecoveryKeys → k ∉ st.revokedDevices

/-- Exact specification of a successful `initKeyLog` call. -/
private structure InitSpec (e : KeyLogEntry) (st : KeyLogState) : Prop where
  stEq : st = {
    personId := e.id
    head := e.id
    activeDevices := e.devices
    revokedDevices := []
    recoveryKeys := e.nextRecovery
    allRecoveryKeys := e.nextRecovery
    count := 1
  }
  activeNodup : e.devices.Nodup
  devDisjNext : ∀ k, k ∈ e.devices → k ∉ e.nextRecovery

private theorem initKeyLog_spec {e : KeyLogEntry} {st : KeyLogState}
    (h : initKeyLog e = .ok st) : InitSpec e st := by
  unfold initKeyLog at h
  by_cases h1 : e.kind ≠ .inception ∨ e.seq ≠ 0 ∨ e.prev ≠ none ∨ e.reveal ≠ none
  · simp [h1] at h
  · simp only [h1, ↓reduceIte] at h
    by_cases h2 : (e.devices.isEmpty || e.nextRecovery.isEmpty) = true
    · simp [h2] at h
    · simp only [h2] at h
      by_cases h3 : (!allDistinct e.devices) = true
      · simp [h3] at h
      · simp only [h3] at h
        by_cases h4 : (!disjointList e.devices e.nextRecovery) = true
        · simp [h4] at h
        · simp only [h4] at h
          by_cases h5 : (!subsetList e.devices e.signers) = true
          · simp [h5] at h
          · simp only [h5] at h
            by_cases h6 : (!subsetList e.signers e.devices) = true
            · simp [h6] at h
            · simp only [h6] at h
              injection h with hEq
              have hDist : allDistinct e.devices = true := by
                cases hb : allDistinct e.devices <;> simp [hb] at h3 ⊢
              have hDisj : disjointList e.devices e.nextRecovery = true := by
                cases hb : disjointList e.devices e.nextRecovery <;> simp [hb] at h4 ⊢
              exact {
                stEq := hEq.symm
                activeNodup := (allDistinct_iff_nodup e.devices).mp hDist
                devDisjNext := (disjointList_iff e.devices e.nextRecovery).mp hDisj
              }

/-- Exact specification of a successful `stepKeyLog` call. -/
private structure StepSpec (st next : KeyLogState) (e : KeyLogEntry) (rev : KeyId) : Prop where
  countLt : st.count < MAX_KEYLOG_ENTRIES
  revealEq : e.reveal = some rev
  revInRecovery : rev ∈ st.recoveryKeys
  revNotDevice : rev ∉ st.activeDevices ∧ rev ∉ st.revokedDevices
  activeNodup : e.devices.Nodup
  devDisjNext : ∀ k, k ∈ e.devices → k ∉ e.nextRecovery
  devDisjAllRec : ∀ k, k ∈ e.devices → k ∉ rev :: st.allRecoveryKeys
  nextDisjOldAct : ∀ k, k ∈ e.nextRecovery → k ∉ st.activeDevices
  nextDisjOldRev : ∀ k, k ∈ e.nextRecovery → k ∉ st.revokedDevices
  devDisjOldRev : ∀ k, k ∈ e.devices → k ∉ st.revokedDevices
  reqSigned : ∀ k, k ∈ rev :: e.devices.filter (fun d => !decide (d ∈ st.activeDevices)) → k ∈ e.signers
  onlyAuthSigned : ∀ k, k ∈ e.signers → k ∈ rev :: e.devices.filter (fun d => !decide (d ∈ st.activeDevices))
  nextEq : next = {
    personId := st.personId
    head := e.id
    activeDevices := e.devices
    revokedDevices :=
      st.revokedDevices ++
        st.activeDevices.filter (fun k => !decide (k ∈ e.devices))
    recoveryKeys := e.nextRecovery
    allRecoveryKeys := st.allRecoveryKeys ++ e.nextRecovery
    count := st.count + 1
  }

private theorem stepKeyLog_spec {st next : KeyLogState} {e : KeyLogEntry}
    (h : stepKeyLog st e = .ok next) : ∃ rev, StepSpec st next e rev := by
  unfold stepKeyLog at h
  by_cases h1 : st.count ≥ MAX_KEYLOG_ENTRIES
  · simp [h1] at h
  · simp only [h1, ↓reduceIte] at h
    by_cases h2 : e.kind ≠ .rotation ∨ e.seq ≠ st.count ∨ e.prev ≠ some st.head
    · simp [h2] at h
    · simp only [h2, ↓reduceIte] at h
      by_cases h3 : (e.devices.isEmpty || e.nextRecovery.isEmpty) = true
      · simp [h3] at h
      · simp only [h3] at h
        by_cases h4 : (!allDistinct e.devices) = true
        · simp [h4] at h
        · simp only [h4] at h
          cases hRv : e.reveal with
          | none => simp [hRv] at h
          | some rev =>
            simp only [hRv] at h
            by_cases h5 : !(rev ∈ st.recoveryKeys)
            · simp [h5] at h
            · simp only [h5] at h
              by_cases h6 : rev ∈ st.activeDevices ∨ rev ∈ st.revokedDevices
              · simp [h6] at h
              · simp only [h6, ↓reduceIte] at h
                by_cases h7 : (!disjointList e.devices e.nextRecovery) = true
                · simp [h7] at h
                · simp only [h7] at h
                  by_cases h8 : (!disjointList e.devices (rev :: st.allRecoveryKeys)) = true
                  · simp [h8] at h
                  · simp only [h8] at h
                    by_cases h9 : ((!disjointList e.nextRecovery st.activeDevices) ||
                        (!disjointList e.nextRecovery st.revokedDevices)) = true
                    · simp [h9] at h
                    · simp only [h9] at h
                      by_cases h10 : (!disjointList e.devices st.revokedDevices) = true
                      · simp [h10] at h
                      · simp only [h10] at h
                        by_cases h11 : (!subsetList
                            (rev :: e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                            e.signers) = true
                        · simp [h11] at h
                        · simp only [h11] at h
                          by_cases h12 : (!subsetList
                              e.signers
                              (rev :: e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))) = true
                          · simp [h12] at h
                          · simp only [h12] at h
                            injection h with hEq
                            have hDist : allDistinct e.devices = true := by
                              cases hb : allDistinct e.devices <;> simp [hb] at h4 ⊢
                            have hD7 : disjointList e.devices e.nextRecovery = true := by
                              cases hb : disjointList e.devices e.nextRecovery <;> simp [hb] at h7 ⊢
                            have hD8 : disjointList e.devices (rev :: st.allRecoveryKeys) = true := by
                              cases hb : disjointList e.devices (rev :: st.allRecoveryKeys) <;>
                                simp [hb] at h8 ⊢
                            have hD9a : disjointList e.nextRecovery st.activeDevices = true := by
                              cases hb : disjointList e.nextRecovery st.activeDevices <;>
                                simp [hb] at h9 ⊢
                            have hD9b : disjointList e.nextRecovery st.revokedDevices = true := by
                              cases hb : disjointList e.nextRecovery st.revokedDevices <;>
                                simp [hb] at h9 ⊢
                            have hD10 : disjointList e.devices st.revokedDevices = true := by
                              cases hb : disjointList e.devices st.revokedDevices <;>
                                simp [hb] at h10 ⊢
                            have hS11 : subsetList
                                (rev :: e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                                e.signers = true := by
                              cases hb : subsetList
                                  (rev :: e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                                  e.signers <;>
                                simp [hb] at h11 ⊢
                            have hS12 : subsetList
                                e.signers
                                (rev :: e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) = true := by
                              cases hb : subsetList
                                  e.signers
                                  (rev :: e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) <;>
                                simp [hb] at h12 ⊢
                            exact ⟨rev, {
                              countLt := by omega
                              revealEq := hRv
                              revInRecovery := by simpa using h5
                              revNotDevice := ⟨fun ha => h6 (Or.inl ha), fun hr => h6 (Or.inr hr)⟩
                              activeNodup := (allDistinct_iff_nodup e.devices).mp hDist
                              devDisjNext := (disjointList_iff _ _).mp hD7
                              devDisjAllRec := (disjointList_iff _ _).mp hD8
                              nextDisjOldAct := (disjointList_iff _ _).mp hD9a
                              nextDisjOldRev := (disjointList_iff _ _).mp hD9b
                              devDisjOldRev := (disjointList_iff _ _).mp hD10
                              reqSigned := (subsetList_iff _ _).mp hS11
                              onlyAuthSigned := (subsetList_iff _ _).mp hS12
                              nextEq := hEq.symm
                            }⟩

theorem initKeyLog_invariant {e : KeyLogEntry} {st : KeyLogState}
    (h : initKeyLog e = .ok st) : KeyLogInvariant st := by
  have hs := initKeyLog_spec h
  rw [hs.stEq]
  exact {
    countPos := by simp
    countBounded := by simp [MAX_KEYLOG_ENTRIES]
    activeNodup := hs.activeNodup
    revokedDisjointActive := by intro k hk; cases hk
    recoverySubsetAll := fun _ hk => hk
    allRecoveryDisjointActive := fun k hk hAct => hs.devDisjNext k hAct hk
    allRecoveryDisjointRevoked := by intro k _ hRev; cases hRev
  }

theorem stepKeyLog_preserves_personId {st next : KeyLogState} {e : KeyLogEntry}
    (h : stepKeyLog st e = .ok next) : next.personId = st.personId := by
  rcases stepKeyLog_spec h with ⟨_, hs⟩
  rw [hs.nextEq]

theorem stepKeyLog_preserves_invariant {st next : KeyLogState} {e : KeyLogEntry}
    (hInv : KeyLogInvariant st) (h : stepKeyLog st e = .ok next) :
    KeyLogInvariant next := by
  rcases stepKeyLog_spec h with ⟨rev, hs⟩
  rw [hs.nextEq]
  exact {
    countPos := by have := hInv.countPos; dsimp; omega
    countBounded := by have := hs.countLt; dsimp; omega
    activeNodup := hs.activeNodup
    revokedDisjointActive := by
      intro k hk hAct
      dsimp only at hk hAct
      rw [List.mem_append] at hk
      cases hk with
      | inl hOldRev => exact hs.devDisjOldRev k hAct hOldRev
      | inr hRem =>
        simp [List.mem_filter] at hRem
        exact hRem.2 hAct
    recoverySubsetAll := by
      intro k hk
      exact List.mem_append_right _ hk
    allRecoveryDisjointActive := by
      intro k hk hAct
      dsimp only at hk hAct
      rw [List.mem_append] at hk
      cases hk with
      | inl hOldRec =>
        exact hs.devDisjAllRec k hAct (List.mem_cons_of_mem rev hOldRec)
      | inr hNewRec =>
        exact hs.devDisjNext k hAct hNewRec
    allRecoveryDisjointRevoked := by
      intro k hk hRevMem
      dsimp only at hk hRevMem
      rw [List.mem_append] at hk hRevMem
      cases hk with
      | inl hOldRec =>
        cases hRevMem with
        | inl hOldRev => exact hInv.allRecoveryDisjointRevoked k hOldRec hOldRev
        | inr hRem =>
          simp [List.mem_filter] at hRem
          exact hInv.allRecoveryDisjointActive k hOldRec hRem.1
      | inr hNewRec =>
        cases hRevMem with
        | inl hOldRev => exact hs.nextDisjOldRev k hNewRec hOldRev
        | inr hRem =>
          simp [List.mem_filter] at hRem
          exact hs.nextDisjOldAct k hNewRec hRem.1
  }

theorem applyRotations_preserves_invariant {st finish : KeyLogState} {rest : List KeyLogEntry}
    (hInv : KeyLogInvariant st) (hRun : applyRotations st rest = .ok finish) :
    KeyLogInvariant finish := by
  induction rest generalizing st with
  | nil =>
    simp [applyRotations] at hRun
    subst hRun
    exact hInv
  | cons e tl ih =>
    simp only [applyRotations] at hRun
    cases hStep : stepKeyLog st e with
    | error err => simp [hStep] at hRun
    | ok mid =>
      simp [hStep] at hRun
      exact ih (stepKeyLog_preserves_invariant hInv hStep) hRun

theorem validKeyLog_invariant {entries : List KeyLogEntry} {st : KeyLogState}
    (hValid : validKeyLog entries st) : KeyLogInvariant st := by
  cases entries with
  | nil =>
    simp [validKeyLog, verifyKeyLog] at hValid
  | cons genesis rest =>
    simp only [validKeyLog, verifyKeyLog] at hValid
    cases hInit : initKeyLog genesis with
    | error err => simp [hInit] at hValid
    | ok st0 =>
      simp [hInit] at hValid
      exact applyRotations_preserves_invariant (initKeyLog_invariant hInit) hValid

theorem applyRotations_preserves_personId {st finish : KeyLogState} {rest : List KeyLogEntry}
    (hRun : applyRotations st rest = .ok finish) :
    finish.personId = st.personId := by
  induction rest generalizing st with
  | nil =>
    simp [applyRotations] at hRun
    subst hRun
    rfl
  | cons e tl ih =>
    simp only [applyRotations] at hRun
    cases hStep : stepKeyLog st e with
    | error err => simp [hStep] at hRun
    | ok mid =>
      simp [hStep] at hRun
      rw [ih hRun, stepKeyLog_preserves_personId hStep]

/-- **Theorem 1 (`keylog_genesis_pins_person_id`)**: valid extensions of a key log never change
    `personId` — it stays permanently pinned to the genesis entry ID. -/
theorem keylog_genesis_pins_person_id
    (genesis : KeyLogEntry) (rest : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog (genesis :: rest) st) :
    st.personId = genesis.id := by
  simp only [validKeyLog, verifyKeyLog] at hValid
  cases hInit : initKeyLog genesis with
  | error err => simp [hInit] at hValid
  | ok st0 =>
    simp [hInit] at hValid
    have hPin0 : st0.personId = genesis.id := by rw [(initKeyLog_spec hInit).stEq]
    rw [applyRotations_preserves_personId hValid, hPin0]

/-- **Theorem 2 (`keylog_length_bounded`)**: every valid key log satisfies
    `state.count ≤ MAX_KEYLOG_ENTRIES` (128). -/
theorem keylog_length_bounded
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st) :
    st.count ≤ MAX_KEYLOG_ENTRIES :=
  (validKeyLog_invariant hValid).countBounded

/-- Once revoked, a key remains in `revokedDevices` and can never reappear in `activeDevices`
    after any valid continuation. -/
theorem keylog_revoked_never_reactivated
    (st finish : KeyLogState) (later : List KeyLogEntry)
    (hInv : KeyLogInvariant st)
    (hRun : applyRotations st later = .ok finish)
    (k : KeyId) (hRev : k ∈ st.revokedDevices) :
    k ∈ finish.revokedDevices ∧ k ∉ finish.activeDevices := by
  induction later generalizing st with
  | nil =>
    simp [applyRotations] at hRun
    subst hRun
    exact ⟨hRev, hInv.revokedDisjointActive k hRev⟩
  | cons e tl ih =>
    simp only [applyRotations] at hRun
    cases hStep : stepKeyLog st e with
    | error err => simp [hStep] at hRun
    | ok mid =>
      simp [hStep] at hRun
      have hMidRev : k ∈ mid.revokedDevices := by
        rcases stepKeyLog_spec hStep with ⟨_, hs⟩
        rw [hs.nextEq]
        exact List.mem_append_left _ hRev
      exact ih mid (stepKeyLog_preserves_invariant hInv hStep) hRun hMidRev

/-- A revoked key can never validly sign any subsequent rotation entry. -/
theorem keylog_revoked_cannot_sign_later
    (st next : KeyLogState) (e : KeyLogEntry)
    (hStep : stepKeyLog st e = .ok next)
    (k : KeyId) (hRev : k ∈ st.revokedDevices) :
    k ∉ e.signers := by
  rcases stepKeyLog_spec hStep with ⟨rev, hs⟩
  intro hInSig
  have hMem := hs.onlyAuthSigned k hInSig
  rw [List.mem_cons] at hMem
  cases hMem with
  | inl hEqRev =>
    subst hEqRev
    exact hs.revNotDevice.2 hRev
  | inr hInAdded =>
    simp [List.mem_filter] at hInAdded
    exact hs.devDisjOldRev k hInAdded.1 hRev

/-- **Theorem 3 (`keylog_revoked_disjoint_active`)**: in every valid key log, revoked keys are
    disjoint from active devices, stay revoked forever across valid extensions, and can never
    validly sign a later rotation entry (L1). -/
theorem keylog_revoked_disjoint_active
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st) :
    (∀ k, k ∈ st.revokedDevices → k ∉ st.activeDevices) ∧
    (∀ next later k, applyRotations st later = .ok next →
      k ∈ st.revokedDevices → k ∈ next.revokedDevices ∧ k ∉ next.activeDevices) ∧
    (∀ next e k, stepKeyLog st e = .ok next → k ∈ st.revokedDevices → k ∉ e.signers) := by
  have hInv := validKeyLog_invariant hValid
  refine ⟨hInv.revokedDisjointActive, ?_, ?_⟩
  · intro next later k hRun hRev
    exact keylog_revoked_never_reactivated st next later hInv hRun k hRev
  · intro next e k hStep hRev
    exact keylog_revoked_cannot_sign_later st next e hStep k hRev

/-- **Theorem 4 (`keylog_recovery_disjoint_devices`)**: across every valid key log state,
    recovery/rotation keys (current and historical) are strictly disjoint from both active
    and revoked device keys (L3). -/
theorem keylog_recovery_disjoint_devices
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st) :
    (∀ k, k ∈ st.recoveryKeys → k ∉ st.activeDevices ∧ k ∉ st.revokedDevices) ∧
    (∀ k, k ∈ st.allRecoveryKeys → k ∉ st.activeDevices ∧ k ∉ st.revokedDevices) := by
  have hInv := validKeyLog_invariant hValid
  refine ⟨?_, ?_⟩
  · intro k hk
    have hAll := hInv.recoverySubsetAll k hk
    exact ⟨hInv.allRecoveryDisjointActive k hAll, hInv.allRecoveryDisjointRevoked k hAll⟩
  · intro k hk
    exact ⟨hInv.allRecoveryDisjointActive k hk, hInv.allRecoveryDisjointRevoked k hk⟩

/-- **Theorem 5 (`keylog_device_compromise_cannot_forge_recovery`)**: a set of compromised
    device keys alone (containing zero recovery keys) can NEVER satisfy a recovery-authorized
    rotation step (L3). -/
theorem keylog_device_compromise_cannot_forge_recovery
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st)
    (compromised : List KeyId)
    (hOnlyDevices : ∀ k, k ∈ compromised → k ∈ st.activeDevices ∨ k ∈ st.revokedDevices)
    (entry : KeyLogEntry)
    (hSignedByCompromised : ∀ s, s ∈ entry.signers → s ∈ compromised) :
    ∀ next, stepKeyLog st entry ≠ .ok next := by
  intro next hStep
  rcases stepKeyLog_spec hStep with ⟨rev, hs⟩
  have hDisj := (keylog_recovery_disjoint_devices entries st hValid).1
  have hRevSigned : rev ∈ entry.signers := hs.reqSigned rev (List.mem_cons_self ..)
  have hRevComp : rev ∈ compromised := hSignedByCompromised rev hRevSigned
  have hRevIsDev := hOnlyDevices rev hRevComp
  have hRecNotDev := hDisj rev hs.revInRecovery
  cases hRevIsDev with
  | inl hAct => exact hRecNotDev.1 hAct
  | inr hRevMem => exact hRecNotDev.2 hRevMem

/-- Every key in a valid key log has an unambiguous role (`keyRoleOf`). -/
theorem keylog_role_unambiguous
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st) (k : KeyId) :
    (k ∈ st.activeDevices ∨ k ∈ st.revokedDevices → keyRoleOf st k = some .device) ∧
    (k ∈ st.recoveryKeys ∨ k ∈ st.allRecoveryKeys → keyRoleOf st k = some .recovery) := by
  have hDisj := keylog_recovery_disjoint_devices entries st hValid
  refine ⟨?_, ?_⟩
  · intro hDev
    simp [keyRoleOf, hDev]
  · intro hRec
    have hNotDev : ¬ (k ∈ st.activeDevices ∨ k ∈ st.revokedDevices) := by
      intro hDev
      cases hRec with
      | inl hR =>
        have ⟨h1, h2⟩ := hDisj.1 k hR
        cases hDev with
        | inl hA => exact h1 hA
        | inr hRv => exact h2 hRv
      | inr hAll =>
        have ⟨h1, h2⟩ := hDisj.2 k hAll
        cases hDev with
        | inl hA => exact h1 hA
        | inr hRv => exact h2 hRv
    simp [keyRoleOf, hNotDev, hRec]

end XpScapes.KeyLog
