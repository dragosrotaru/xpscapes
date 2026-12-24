/-!
# Key Log L1/L2/L3 & Recovery Key Isolation (v: 2)

Formalizes the canonical `v: 2` person key log state machine of XP Scapes:
- TypeScript: `packages/protocol/src/modules/identity/_domain/keylog.ts`
  (`KEYLOG_VERSION = 2`, `MAX_LOG_ENTRIES = 128`, `MAX_ENTRY_DEVICES = 16`,
   `MAX_ENTRY_NEXT = 16`, `MAX_ENTRY_SUITES = 6`, `verifyLog`, `signerAt`, `mergeLogs`).
- Rust: `packages/protocol/conformance/rust/src/release_policy.rs`
  (`KEYLOG_VERSION = 2`, `MAX_LOG_ENTRIES = 128`, `verify_log`, `signer_at`, `merge_logs`).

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

/-- Canonical key log format version (`KEYLOG_VERSION` in `keylog.ts`). -/
def KEYLOG_VERSION : Nat := 2

/-- Maximum number of entries in a person's key log (`MAX_LOG_ENTRIES` in `keylog.ts`). -/
def MAX_KEYLOG_ENTRIES : Nat := 128

/-- Maximum number of device keys per entry (`MAX_ENTRY_DEVICES` in `keylog.ts`). -/
def MAX_ENTRY_DEVICES : Nat := 16

/-- Maximum number of committed next rotation keys per entry (`MAX_ENTRY_NEXT` in `keylog.ts`). -/
def MAX_ENTRY_NEXT : Nat := 16

/-- Maximum number of suites per entry (`MAX_ENTRY_SUITES` in `keylog.ts`). -/
def MAX_ENTRY_SUITES : Nat := 6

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

/-- Decoded canonical `v: 2` key log entry with pre-verified signer key lines. -/
structure KeyLogEntry where
  id : EntryId
  v : Nat
  kind : EntryKind
  seq : Nat
  prev : Option EntryId
  devices : List KeyId
  nextRecovery : List KeyId
  retain : List String
  suites : List String
  reveals : List KeyId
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
  | invalidVersion
  | invalidInception
  | invalidRotationLink
  | emptyKeyList
  | listLimitExceeded
  | unsortedList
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

/-- Strict lexicographical ordering on unsigned UTF-8 byte lists. -/
def byteListLt : List UInt8 → List UInt8 → Bool
  | [], _ :: _ => true
  | _, [] => false
  | a :: as, b :: bs => if a < b then true else if a == b then byteListLt as bs else false

private theorem byteListLt_irrefl (xs : List UInt8) : byteListLt xs xs = false := by
  induction xs with
  | nil => rfl
  | cons a rest ih =>
    simp [byteListLt, ih]

private theorem byteListLt_trans :
    ∀ {xs ys zs : List UInt8}, byteListLt xs ys = true → byteListLt ys zs = true → byteListLt xs zs = true
  | [], _ :: _, _ :: _, _, _ => rfl
  | [], [], _, h, _ => by cases h
  | [], _ :: _, [], _, h => by cases h
  | _ :: _, [], _, h, _ => by cases h
  | _ :: _, _ :: _, [], _, h => by cases h
  | a :: as, b :: bs, c :: cs, h1, h2 => by
    simp only [byteListLt] at h1 h2 ⊢
    by_cases hab : a < b
    · by_cases hbc : b < c
      · have hac : a < c := by
          change a.toBitVec < c.toBitVec
          exact BitVec.lt_trans hab hbc
        simp [hac]
      · simp only [hbc, ↓reduceIte] at h2
        by_cases hbeq : (b == c) = true
        · have hbe : b = c := eq_of_beq hbeq
          subst hbe
          simp [hab]
        · simp [hbeq] at h2
    · simp only [hab, ↓reduceIte] at h1
      by_cases haeq : (a == b) = true
      · have hae : a = b := eq_of_beq haeq
        subst hae
        simp only [haeq, ↓reduceIte] at h1
        by_cases hbc : a < c
        · simp [hbc]
        · simp only [hbc, ↓reduceIte] at h2 ⊢
          by_cases hceq : (a == c) = true
          · simp only [hceq, ↓reduceIte] at h2 ⊢
            exact byteListLt_trans h1 h2
          · simp [hceq] at h2
      · simp [haeq] at h1

/-- Strict ascending UTF-8 byte order (matching `compareUtf8` in `keylog.ts`). -/
def utf8Lt (a b : String) : Bool :=
  byteListLt a.toUTF8.toList b.toUTF8.toList

private theorem utf8Lt_trans {a b c : String} (hab : utf8Lt a b = true) (hbc : utf8Lt b c = true) :
    utf8Lt a c = true :=
  byteListLt_trans hab hbc

private theorem utf8Lt_irrefl (a : String) : utf8Lt a a = false :=
  byteListLt_irrefl a.toUTF8.toList

/-- Decidable check that a string list is strictly ascending by UTF-8 bytes (`compareUtf8`). -/
def strictlySorted : List String → Bool
  | [] => true
  | [_] => true
  | a :: b :: rest => utf8Lt a b && strictlySorted (b :: rest)

private theorem strictlySorted_head_lt_mem {a : String} {rest : List String}
    (h : strictlySorted (a :: rest) = true) : ∀ x, x ∈ rest → utf8Lt a x = true := by
  induction rest generalizing a with
  | nil =>
    intro x hx
    cases hx
  | cons b tl ih =>
    simp [strictlySorted] at h
    rcases h with ⟨hab, htl⟩
    intro x hx
    rw [List.mem_cons] at hx
    cases hx with
    | inl hEq =>
      subst hEq
      exact hab
    | inr hInTl =>
      exact utf8Lt_trans hab (ih htl x hInTl)

/-- Strictly ascending string lists are automatically duplicate-free (`Nodup`). -/
theorem strictlySorted_implies_nodup {l : List String}
    (h : strictlySorted l = true) : l.Nodup := by
  induction l with
  | nil => simp
  | cons a rest ih =>
    have hHeadLt : ∀ x, x ∈ rest → utf8Lt a x = true := strictlySorted_head_lt_mem h
    have hNotMem : a ∉ rest := by
      intro hMem
      have hSelf := hHeadLt a hMem
      rw [utf8Lt_irrefl] at hSelf
      cases hSelf
    have hTailSorted : strictlySorted rest = true := by
      cases rest with
      | nil => simp [strictlySorted]
      | cons b tl =>
        simp [strictlySorted] at h
        exact h.2
    exact List.nodup_cons.mpr ⟨hNotMem, ih hTailSorted⟩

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
Initialize a canonical `v: 2` key log state from its genesis `inception` entry (entry 0).

Matches `verifyLog` checks for `at = 0` in `keylog.ts`:
- `v = KEYLOG_VERSION` (2).
- `kind = .inception`, `seq = 0`, `prev = none`, `reveals = []`, `retain = []`.
- Non-empty `devices` (1..16), `nextRecovery` (1..16), and `suites` (1..6).
- Strictly ascending `devices`, `nextRecovery`, `retain`, `suites`, and `reveals`.
- No device key is also a committed recovery key.
- Every initial device key signs the inception entry, and no other key signs it.
- Pins `personId := entry.id`.
-/
def initKeyLog (entry : KeyLogEntry) : Except KeyLogError KeyLogState :=
  if entry.v ≠ KEYLOG_VERSION then
    .error .invalidVersion
  else if entry.kind ≠ .inception ∨ entry.seq ≠ 0 ∨ entry.prev ≠ none ∨
          entry.reveals ≠ [] ∨ entry.retain ≠ [] then
    .error .invalidInception
  else if entry.devices.isEmpty || entry.nextRecovery.isEmpty || entry.suites.isEmpty then
    .error .emptyKeyList
  else if entry.devices.length > MAX_ENTRY_DEVICES ∨
          entry.nextRecovery.length > MAX_ENTRY_NEXT ∨
          entry.suites.length > MAX_ENTRY_SUITES then
    .error .listLimitExceeded
  else if !strictlySorted entry.devices ||
          !strictlySorted entry.nextRecovery ||
          !strictlySorted entry.retain ||
          !strictlySorted entry.suites ||
          !strictlySorted entry.reveals then
    .error .unsortedList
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
Advance a verified canonical `v: 2` key log state by one `rotation` entry.

Matches `verifyLog` checks for `at ≥ 1` in `keylog.ts`, with strict revocation finality:
- Rejects when `state.count ≥ MAX_KEYLOG_ENTRIES` (128).
- Requires `v = KEYLOG_VERSION` (2).
- Requires `kind = .rotation`, `seq = state.count`, `prev = some state.head`.
- Requires non-empty `devices` (1..16), `nextRecovery` (1..16), `suites` (1..6),
  and non-empty `reveals` (1..16).
- Requires strictly ascending `devices`, `nextRecovery`, `retain`, `suites`, and `reveals`.
- Requires every revealed key in `entry.reveals` to be committed in `state.recoveryKeys`.
- Enforces full recovery/device role separation across all past and current keys.
- Records removed devices in `revokedDevices` and forbids reactivating any revoked device key.
- Requires every revealed recovery key and every newly added device key to sign the entry,
  and rejects any other signer.
- Preserves `state.personId` unchanged.
-/
def stepKeyLog (state : KeyLogState) (entry : KeyLogEntry) : Except KeyLogError KeyLogState :=
  if state.count ≥ MAX_KEYLOG_ENTRIES then
    .error .lengthLimitExceeded
  else if entry.v ≠ KEYLOG_VERSION then
    .error .invalidVersion
  else if entry.kind ≠ .rotation ∨ entry.seq ≠ state.count ∨ entry.prev ≠ some state.head then
    .error .invalidRotationLink
  else if entry.devices.isEmpty || entry.nextRecovery.isEmpty || entry.suites.isEmpty then
    .error .emptyKeyList
  else if entry.devices.length > MAX_ENTRY_DEVICES ∨
          entry.nextRecovery.length > MAX_ENTRY_NEXT ∨
          entry.suites.length > MAX_ENTRY_SUITES ∨
          entry.reveals.length > MAX_ENTRY_NEXT then
    .error .listLimitExceeded
  else if entry.reveals.isEmpty then
    .error .missingReveal
  else if !strictlySorted entry.devices ||
          !strictlySorted entry.nextRecovery ||
          !strictlySorted entry.retain ||
          !strictlySorted entry.suites ||
          !strictlySorted entry.reveals then
    .error .unsortedList
  else if !subsetList entry.reveals state.recoveryKeys then
    .error .uncommittedReveal
  else if !disjointList entry.reveals state.activeDevices ||
          !disjointList entry.reveals state.revokedDevices then
    .error .recoveryDeviceOverlap
  else if !disjointList entry.devices entry.nextRecovery then
    .error .recoveryDeviceOverlap
  else if !disjointList entry.devices (entry.reveals ++ state.allRecoveryKeys) then
    .error .recoveryDeviceOverlap
  else if !disjointList entry.nextRecovery state.activeDevices ||
          !disjointList entry.nextRecovery state.revokedDevices then
    .error .recoveryDeviceOverlap
  else if !disjointList entry.devices state.revokedDevices then
    .error .revokedKeyReused
  else
    let reqSigners :=
      entry.reveals ++ entry.devices.filter (fun k => !decide (k ∈ state.activeDevices))
    if !subsetList reqSigners entry.signers then
      .error .missingRequiredSignature
    else if !subsetList entry.signers reqSigners then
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
  by_cases hv : e.v ≠ KEYLOG_VERSION
  · simp [hv] at h
  · simp only [hv, ↓reduceIte] at h
    by_cases h1 : e.kind ≠ .inception ∨ e.seq ≠ 0 ∨ e.prev ≠ none ∨
        e.reveals ≠ [] ∨ e.retain ≠ []
    · simp [h1] at h
    · simp only [h1, ↓reduceIte] at h
      by_cases h2 : (e.devices.isEmpty || e.nextRecovery.isEmpty || e.suites.isEmpty) = true
      · simp [h2] at h
      · simp only [h2] at h
        by_cases hLim : e.devices.length > MAX_ENTRY_DEVICES ∨
            e.nextRecovery.length > MAX_ENTRY_NEXT ∨
            e.suites.length > MAX_ENTRY_SUITES
        · simp [hLim] at h
        · simp only [hLim, ↓reduceIte] at h
          by_cases hSort : (!strictlySorted e.devices ||
              !strictlySorted e.nextRecovery ||
              !strictlySorted e.retain ||
              !strictlySorted e.suites ||
              !strictlySorted e.reveals) = true
          · simp [hSort] at h
          · simp only [hSort] at h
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
                  have hDevSorted : strictlySorted e.devices = true := by
                    cases hb : strictlySorted e.devices <;> simp [hb] at hSort ⊢
                  have hDisj : disjointList e.devices e.nextRecovery = true := by
                    cases hb : disjointList e.devices e.nextRecovery <;> simp [hb] at h4 ⊢
                  exact {
                    stEq := hEq.symm
                    activeNodup := strictlySorted_implies_nodup hDevSorted
                    devDisjNext := (disjointList_iff e.devices e.nextRecovery).mp hDisj
                  }

/-- Exact specification of a successful `stepKeyLog` call. -/
private structure StepSpec (st next : KeyLogState) (e : KeyLogEntry) : Prop where
  countLt : st.count < MAX_KEYLOG_ENTRIES
  revealsNonEmpty : e.reveals ≠ []
  revealsSubRecovery : ∀ k, k ∈ e.reveals → k ∈ st.recoveryKeys
  revealsDisjOldAct : ∀ k, k ∈ e.reveals → k ∉ st.activeDevices
  revealsDisjOldRev : ∀ k, k ∈ e.reveals → k ∉ st.revokedDevices
  activeNodup : e.devices.Nodup
  devDisjNext : ∀ k, k ∈ e.devices → k ∉ e.nextRecovery
  devDisjAllRec : ∀ k, k ∈ e.devices → k ∉ e.reveals ++ st.allRecoveryKeys
  nextDisjOldAct : ∀ k, k ∈ e.nextRecovery → k ∉ st.activeDevices
  nextDisjOldRev : ∀ k, k ∈ e.nextRecovery → k ∉ st.revokedDevices
  devDisjOldRev : ∀ k, k ∈ e.devices → k ∉ st.revokedDevices
  reqSigned :
    ∀ k, k ∈ e.reveals ++ e.devices.filter (fun d => !decide (d ∈ st.activeDevices)) →
      k ∈ e.signers
  onlyAuthSigned :
    ∀ k, k ∈ e.signers →
      k ∈ e.reveals ++ e.devices.filter (fun d => !decide (d ∈ st.activeDevices))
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
    (h : stepKeyLog st e = .ok next) : StepSpec st next e := by
  unfold stepKeyLog at h
  by_cases h1 : st.count ≥ MAX_KEYLOG_ENTRIES
  · simp [h1] at h
  · simp only [h1, ↓reduceIte] at h
    by_cases hv : e.v ≠ KEYLOG_VERSION
    · simp [hv] at h
    · simp only [hv, ↓reduceIte] at h
      by_cases h2 : e.kind ≠ .rotation ∨ e.seq ≠ st.count ∨ e.prev ≠ some st.head
      · simp [h2] at h
      · simp only [h2, ↓reduceIte] at h
        by_cases h3 : (e.devices.isEmpty || e.nextRecovery.isEmpty || e.suites.isEmpty) = true
        · simp [h3] at h
        · simp only [h3] at h
          by_cases hLim : e.devices.length > MAX_ENTRY_DEVICES ∨
              e.nextRecovery.length > MAX_ENTRY_NEXT ∨
              e.suites.length > MAX_ENTRY_SUITES ∨
              e.reveals.length > MAX_ENTRY_NEXT
          · simp [hLim] at h
          · simp only [hLim, ↓reduceIte] at h
            by_cases hRvEmpty : e.reveals.isEmpty = true
            · simp [hRvEmpty] at h
            · simp only [hRvEmpty] at h
              by_cases hSort : (!strictlySorted e.devices ||
                  !strictlySorted e.nextRecovery ||
                  !strictlySorted e.retain ||
                  !strictlySorted e.suites ||
                  !strictlySorted e.reveals) = true
              · simp [hSort] at h
              · simp only [hSort] at h
                by_cases h5 : (!subsetList e.reveals st.recoveryKeys) = true
                · simp [h5] at h
                · simp only [h5] at h
                  by_cases h6 : ((!disjointList e.reveals st.activeDevices) ||
                      (!disjointList e.reveals st.revokedDevices)) = true
                  · simp [h6] at h
                  · simp only [h6] at h
                    by_cases h7 : (!disjointList e.devices e.nextRecovery) = true
                    · simp [h7] at h
                    · simp only [h7] at h
                      by_cases h8 : (!disjointList e.devices (e.reveals ++ st.allRecoveryKeys)) = true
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
                                (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                                e.signers) = true
                            · simp [h11] at h
                            · simp only [h11] at h
                              by_cases h12 : (!subsetList
                                  e.signers
                                  (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))) = true
                              · simp [h12] at h
                              · simp only [h12] at h
                                injection h with hEq
                                have hRvNE : e.reveals ≠ [] := by
                                  intro hNil
                                  simp [hNil] at hRvEmpty
                                have hDevSorted : strictlySorted e.devices = true := by
                                  cases hb : strictlySorted e.devices <;> simp [hb] at hSort ⊢
                                have hSub5 : subsetList e.reveals st.recoveryKeys = true := by
                                  cases hb : subsetList e.reveals st.recoveryKeys <;>
                                    simp [hb] at h5 ⊢
                                have hD6a : disjointList e.reveals st.activeDevices = true := by
                                  cases hb : disjointList e.reveals st.activeDevices <;>
                                    simp [hb] at h6 ⊢
                                have hD6b : disjointList e.reveals st.revokedDevices = true := by
                                  cases hb : disjointList e.reveals st.revokedDevices <;>
                                    simp [hb] at h6 ⊢
                                have hD7 : disjointList e.devices e.nextRecovery = true := by
                                  cases hb : disjointList e.devices e.nextRecovery <;>
                                    simp [hb] at h7 ⊢
                                have hD8 : disjointList e.devices (e.reveals ++ st.allRecoveryKeys) = true := by
                                  cases hb : disjointList e.devices (e.reveals ++ st.allRecoveryKeys) <;>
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
                                    (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                                    e.signers = true := by
                                  cases hb : subsetList
                                      (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                                      e.signers <;>
                                    simp [hb] at h11 ⊢
                                have hS12 : subsetList
                                    e.signers
                                    (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) = true := by
                                  cases hb : subsetList
                                      e.signers
                                      (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) <;>
                                    simp [hb] at h12 ⊢
                                exact {
                                  countLt := by omega
                                  revealsNonEmpty := hRvNE
                                  revealsSubRecovery := (subsetList_iff _ _).mp hSub5
                                  revealsDisjOldAct := (disjointList_iff _ _).mp hD6a
                                  revealsDisjOldRev := (disjointList_iff _ _).mp hD6b
                                  activeNodup := strictlySorted_implies_nodup hDevSorted
                                  devDisjNext := (disjointList_iff _ _).mp hD7
                                  devDisjAllRec := (disjointList_iff _ _).mp hD8
                                  nextDisjOldAct := (disjointList_iff _ _).mp hD9a
                                  nextDisjOldRev := (disjointList_iff _ _).mp hD9b
                                  devDisjOldRev := (disjointList_iff _ _).mp hD10
                                  reqSigned := (subsetList_iff _ _).mp hS11
                                  onlyAuthSigned := (subsetList_iff _ _).mp hS12
                                  nextEq := hEq.symm
                                }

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
  have hs := stepKeyLog_spec h
  rw [hs.nextEq]

theorem stepKeyLog_preserves_invariant {st next : KeyLogState} {e : KeyLogEntry}
    (hInv : KeyLogInvariant st) (h : stepKeyLog st e = .ok next) :
    KeyLogInvariant next := by
  have hs := stepKeyLog_spec h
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
        exact hs.devDisjAllRec k hAct (List.mem_append_right _ hOldRec)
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
        have hs := stepKeyLog_spec hStep
        rw [hs.nextEq]
        exact List.mem_append_left _ hRev
      exact ih mid (stepKeyLog_preserves_invariant hInv hStep) hRun hMidRev

/-- A revoked key can never validly sign any subsequent rotation entry. -/
theorem keylog_revoked_cannot_sign_later
    (st next : KeyLogState) (e : KeyLogEntry)
    (hStep : stepKeyLog st e = .ok next)
    (k : KeyId) (hRev : k ∈ st.revokedDevices) :
    k ∉ e.signers := by
  have hs := stepKeyLog_spec hStep
  intro hInSig
  have hMem := hs.onlyAuthSigned k hInSig
  rw [List.mem_append] at hMem
  cases hMem with
  | inl hInRev =>
    exact hs.revealsDisjOldRev k hInRev hRev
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
  have hs := stepKeyLog_spec hStep
  have hDisj := (keylog_recovery_disjoint_devices entries st hValid).1
  cases hRv : entry.reveals with
  | nil => exact hs.revealsNonEmpty hRv
  | cons rev tl =>
    have hRevMem : rev ∈ entry.reveals := by rw [hRv]; exact List.mem_cons_self ..
    have hRevInRec : rev ∈ st.recoveryKeys := hs.revealsSubRecovery rev hRevMem
    have hRevSigned : rev ∈ entry.signers :=
      hs.reqSigned rev (List.mem_append_left _ hRevMem)
    have hRevComp : rev ∈ compromised := hSignedByCompromised rev hRevSigned
    have hRevIsDev := hOnlyDevices rev hRevComp
    have hRecNotDev := hDisj rev hRevInRec
    cases hRevIsDev with
    | inl hAct => exact hRecNotDev.1 hAct
    | inr hRevDev => exact hRecNotDev.2 hRevDev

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
