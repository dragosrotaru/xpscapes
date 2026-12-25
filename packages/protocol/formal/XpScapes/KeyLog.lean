/-!
# Key Log L1/L2/L3, Recovery Key Isolation & Social Guardian Recovery (v: 2)

Formalizes the canonical `v: 2` person key log state machine of XP Scapes:
- TypeScript: `packages/protocol/src/modules/identity/_domain/keylog.ts`
  (`KEYLOG_VERSION = 2`, `MAX_LOG_ENTRIES = 128`, `MAX_ENTRY_DEVICES = 16`,
   `MAX_ENTRY_NEXT = 16`, `MAX_ENTRY_GUARDIANS = 16`, `MAX_ENTRY_SUITES = 6`,
   `verifyLog`, `hasGuardianHistory`, `signerAt`, `mergeLogs`).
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
   (containing zero recovery or guardian keys) can never satisfy a rotation or guardian-rotation
   step (L3).
6. `keylog_ever_had_guardians_monotone` & `keylog_ever_had_guardians_iff_history`: once any entry
   names a `guardians` roster or uses `guardianRotation`, `everHadGuardians` stays `true` forever,
   even if later entries omit `guardians`.
7. `keylog_empty_next_requires_guardians` & `keylog_empty_recovery_blocks_key_rotation`:
   `nextRecovery = []` is permitted only when `guardians.isSome = true`, preserving a recovery
   path on every entry and blocking recovery-key rotations while `recoveryKeys = []`.
8. `keylog_guardian_roster_valid_and_no_self`, `keylog_guardian_rotation_requires_quorum`, &
   `keylog_guardian_rotation_cannot_reactivate_revoked`: social guardian rosters satisfy
   `2 ≤ threshold ≤ members.length ≤ 16`, strict UTF-8 ordering, and no self-guardianship after
   inception; `guardianRotation` requires a prior guardian roster, threshold-meeting distinct
   member signers with distinct non-person keys, and cannot reactivate revoked devices.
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

/-- Maximum number of social guardians per entry (`MAX_ENTRY_GUARDIANS` in `keylog.ts`). -/
def MAX_ENTRY_GUARDIANS : Nat := 16

/-- Minimum threshold and member count for a social guardian roster (`keylog.ts`). -/
def MIN_GUARDIAN_THRESHOLD : Nat := 2

/-- Maximum number of suites per entry (`MAX_ENTRY_SUITES` in `keylog.ts`). -/
def MAX_ENTRY_SUITES : Nat := 6

/-- Exclusive key role within a person's key log. -/
inductive KeyRole where
  | device
  | recovery
  deriving DecidableEq, Repr

/-- Key log entry kind: genesis `inception` (seq 0), recovery-key `rotation`, or
    social `guardianRotation` (seq ≥ 1). -/
inductive EntryKind where
  | inception
  | rotation
  | guardianRotation
  deriving DecidableEq, Repr

/-- Optional social guardian recovery roster (`Guardians` in `keylog.ts`). -/
structure GuardianRoster where
  threshold : Nat
  members : List PersonId
  deriving DecidableEq, Repr

/-- One pinned guardian signer on a `guardianRotation` entry: the guardian's key log ID,
    the pinned entry ID in that guardian's verified key log, and the verified guardian
    signing key at that pinned head (`GuardianSigner` + step 13b in `keylog.ts`). -/
structure GuardianSigner where
  person : PersonId
  keylog : EntryId
  key : KeyId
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
  guardians : Option GuardianRoster := none
  guardianSigners : List GuardianSigner := []
  deriving DecidableEq, Repr

/-- Verified cumulative state of a person's key log. -/
structure KeyLogState where
  personId : PersonId
  head : EntryId
  activeDevices : List KeyId
  revokedDevices : List KeyId
  recoveryKeys : List KeyId
  allRecoveryKeys : List KeyId
  guardians : Option GuardianRoster
  everHadGuardians : Bool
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
  | invalidGuardians
  | selfGuardian
  | missingGuardians
  | invalidGuardianSigners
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

/-- Decidable validity check for a social guardian roster (`guardianSet` in `keylog.ts`):
    `2 ≤ threshold ≤ members.length ≤ MAX_ENTRY_GUARDIANS` (16), strictly sorted by `utf8Lt`. -/
def validGuardianRoster (g : GuardianRoster) : Bool :=
  decide (MIN_GUARDIAN_THRESHOLD ≤ g.members.length) &&
  decide (g.members.length ≤ MAX_ENTRY_GUARDIANS) &&
  strictlySorted g.members &&
  decide (MIN_GUARDIAN_THRESHOLD ≤ g.threshold) &&
  decide (g.threshold ≤ g.members.length)

theorem validGuardianRoster_iff (g : GuardianRoster) :
    validGuardianRoster g = true ↔
      MIN_GUARDIAN_THRESHOLD ≤ g.members.length ∧
      g.members.length ≤ MAX_ENTRY_GUARDIANS ∧
      strictlySorted g.members = true ∧
      MIN_GUARDIAN_THRESHOLD ≤ g.threshold ∧
      g.threshold ≤ g.members.length := by
  simp [validGuardianRoster, Bool.and_eq_true, decide_eq_true_eq, and_assoc]

theorem validGuardianRoster_nodup {g : GuardianRoster} (h : validGuardianRoster g = true) :
    g.members.Nodup :=
  strictlySorted_implies_nodup ((validGuardianRoster_iff g).mp h).2.2.1

/-- Decidable check for an optional guardian roster. -/
def validOptGuardians : Option GuardianRoster → Bool
  | none => true
  | some g => validGuardianRoster g

theorem validOptGuardians_iff (og : Option GuardianRoster) :
    validOptGuardians og = true ↔ ∀ g, og = some g → validGuardianRoster g = true := by
  cases og with
  | none => simp [validOptGuardians]
  | some g => simp [validOptGuardians]

/-- Decidable check that `personId` names themselves in an optional guardian roster. -/
def hasSelfGuardian (personId : PersonId) : Option GuardianRoster → Bool
  | none => false
  | some g => decide (personId ∈ g.members)

theorem hasSelfGuardian_false_iff (personId : PersonId) (og : Option GuardianRoster) :
    hasSelfGuardian personId og = false ↔ ∀ g, og = some g → personId ∉ g.members := by
  cases og with
  | none => simp [hasSelfGuardian]
  | some g => simp [hasSelfGuardian]

/-- Uniform state transition shared by valid `rotation` and `guardianRotation` steps. -/
def advanceKeyLogState (state : KeyLogState) (entry : KeyLogEntry) : KeyLogState := {
  personId := state.personId
  head := entry.id
  activeDevices := entry.devices
  revokedDevices :=
    state.revokedDevices ++
      state.activeDevices.filter (fun k => !decide (k ∈ entry.devices))
  recoveryKeys := entry.nextRecovery
  allRecoveryKeys := state.allRecoveryKeys ++ entry.nextRecovery
  guardians := entry.guardians
  everHadGuardians :=
    state.everHadGuardians || entry.guardians.isSome || (entry.kind == .guardianRotation)
  count := state.count + 1
}

/--
Initialize a canonical `v: 2` key log state from its genesis `inception` entry (entry 0).

Matches `verifyLog` checks for `at = 0` in `keylog.ts`:
- `v = KEYLOG_VERSION` (2).
- `kind = .inception`, `seq = 0`, `prev = none`, `reveals = []`, `retain = []`, `guardianSigners = []`.
- Optional `guardians` roster, when present, satisfies `validGuardianRoster`.
- Non-empty `devices` (1..16) and `suites` (1..6); `nextRecovery` may be `[]` only when
  `guardians.isSome`, otherwise 1..16 (and always `≤ 16`).
- Strictly ascending `devices`, `nextRecovery`, `retain`, `suites`, and `reveals`.
- No device key is also a committed recovery key.
- Every initial device key signs the inception entry, and no other key signs it.
- Pins `personId := entry.id` and records `everHadGuardians := entry.guardians.isSome`.
-/
def initKeyLog (entry : KeyLogEntry) : Except KeyLogError KeyLogState :=
  if entry.v ≠ KEYLOG_VERSION then
    .error .invalidVersion
  else if entry.kind ≠ .inception ∨ entry.seq ≠ 0 ∨ entry.prev ≠ none ∨
          entry.reveals ≠ [] ∨ entry.retain ≠ [] ∨ entry.guardianSigners ≠ [] then
    .error .invalidInception
  else if !validOptGuardians entry.guardians then
    .error .invalidGuardians
  else if entry.devices.isEmpty ||
          (entry.nextRecovery.isEmpty && entry.guardians.isNone) ||
          entry.suites.isEmpty then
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
      guardians := entry.guardians
      everHadGuardians := entry.guardians.isSome
      count := 1
    }

/-- Authority and signer validation for a recovery-key `rotation` step (after common checks). -/
private def stepRotationAuth (state : KeyLogState) (entry : KeyLogEntry) :
    Except KeyLogError KeyLogState :=
  if entry.guardianSigners ≠ [] then
    .error .invalidRotationLink
  else if entry.reveals.isEmpty then
    .error .missingReveal
  else if !subsetList entry.reveals state.recoveryKeys then
    .error .uncommittedReveal
  else if !disjointList entry.reveals state.activeDevices ||
          !disjointList entry.reveals state.revokedDevices then
    .error .recoveryDeviceOverlap
  else
    let reqSigners :=
      entry.reveals ++ entry.devices.filter (fun k => !decide (k ∈ state.activeDevices))
    if !subsetList reqSigners entry.signers then
      .error .missingRequiredSignature
    else if !subsetList entry.signers reqSigners then
      .error .unauthorizedSigner
    else
      .ok (advanceKeyLogState state entry)

/-- Authority and signer validation for a social `guardianRotation` step (after common checks). -/
private def stepGuardianRotationAuth (state : KeyLogState) (entry : KeyLogEntry) :
    Except KeyLogError KeyLogState :=
  if !entry.reveals.isEmpty then
    .error .invalidRotationLink
  else
    match state.guardians with
    | none => .error .missingGuardians
    | some prevG =>
      let gsPersons := entry.guardianSigners.map GuardianSigner.person
      let gsKeys := entry.guardianSigners.map GuardianSigner.key
      if entry.guardianSigners.length < MIN_GUARDIAN_THRESHOLD ∨
         entry.guardianSigners.length > MAX_ENTRY_GUARDIANS then
        .error .invalidGuardianSigners
      else if !strictlySorted gsPersons then
        .error .invalidGuardianSigners
      else if !subsetList gsPersons prevG.members then
        .error .invalidGuardianSigners
      else if entry.guardianSigners.length < prevG.threshold then
        .error .invalidGuardianSigners
      else if !allDistinct gsKeys then
        .error .invalidGuardianSigners
      else if !disjointList gsKeys state.activeDevices ||
              !disjointList gsKeys state.revokedDevices ||
              !disjointList gsKeys entry.devices ||
              !disjointList gsKeys state.allRecoveryKeys then
        .error .invalidGuardianSigners
      else
        let reqSigners :=
          gsKeys ++ entry.devices.filter (fun k => !decide (k ∈ state.activeDevices))
        if !subsetList reqSigners entry.signers then
          .error .missingRequiredSignature
        else if !subsetList entry.signers reqSigners then
          .error .unauthorizedSigner
        else
          .ok (advanceKeyLogState state entry)

/--
Advance a verified canonical `v: 2` key log state by one `rotation` or `guardianRotation` entry.

Matches `verifyLog` checks for `at ≥ 1` in `keylog.ts`, with strict revocation finality and
social guardian recovery rules:
- Rejects when `state.count ≥ MAX_KEYLOG_ENTRIES` (128).
- Requires `v = KEYLOG_VERSION` (2), `seq = state.count`, `prev = some state.head`.
- Requires `kind = .rotation` or `kind = .guardianRotation`.
- Validates optional `guardians` roster (`2 ≤ threshold ≤ members.length ≤ 16`, strictly sorted)
  and rejects self-guardianship (`state.personId ∈ g.members`).
- Requires non-empty `devices` (1..16) and `suites` (1..6); allows `nextRecovery = []` only when
  `entry.guardians.isSome` (otherwise 1..16, always `≤ 16`).
- Requires strictly ascending `devices`, `nextRecovery`, `retain`, `suites`, and `reveals`.
- Enforces full recovery/device role separation across all past and current keys.
- Records removed devices in `revokedDevices` and forbids reactivating any revoked device key.
- For `.rotation`: requires `guardianSigners = []`, non-empty committed `reveals` disjoint from
  devices, and exact signers `reveals ++ addedDevices`.
- For `.guardianRotation`: requires `reveals = []`, `state.guardians = some prevG`, strictly
  sorted `guardianSigners` of length `prevG.threshold .. MAX_ENTRY_GUARDIANS` all in
  `prevG.members` with pairwise distinct guardian signing keys disjoint from the person's active,
  revoked, new, and recovery keys, and exact signers `guardianKeys ++ addedDevices`.
- Preserves `state.personId` unchanged and monotonically updates `everHadGuardians`.
-/
def stepKeyLog (state : KeyLogState) (entry : KeyLogEntry) : Except KeyLogError KeyLogState :=
  if state.count ≥ MAX_KEYLOG_ENTRIES then
    .error .lengthLimitExceeded
  else if entry.v ≠ KEYLOG_VERSION then
    .error .invalidVersion
  else if (entry.kind ≠ .rotation ∧ entry.kind ≠ .guardianRotation) ∨
          entry.seq ≠ state.count ∨ entry.prev ≠ some state.head then
    .error .invalidRotationLink
  else if !validOptGuardians entry.guardians then
    .error .invalidGuardians
  else if hasSelfGuardian state.personId entry.guardians then
    .error .selfGuardian
  else if entry.devices.isEmpty ||
          (entry.nextRecovery.isEmpty && entry.guardians.isNone) ||
          entry.suites.isEmpty then
    .error .emptyKeyList
  else if entry.devices.length > MAX_ENTRY_DEVICES ∨
          entry.nextRecovery.length > MAX_ENTRY_NEXT ∨
          entry.suites.length > MAX_ENTRY_SUITES ∨
          entry.reveals.length > MAX_ENTRY_NEXT then
    .error .listLimitExceeded
  else if !strictlySorted entry.devices ||
          !strictlySorted entry.nextRecovery ||
          !strictlySorted entry.retain ||
          !strictlySorted entry.suites ||
          !strictlySorted entry.reveals then
    .error .unsortedList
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
    match entry.kind with
    | .rotation => stepRotationAuth state entry
    | .guardianRotation => stepGuardianRotationAuth state entry
    | .inception => .error .invalidRotationLink

/-- Apply a list of rotation / guardian-rotation entries sequentially from an initial state. -/
def applyRotations : KeyLogState → List KeyLogEntry → Except KeyLogError KeyLogState
  | st, [] => .ok st
  | st, e :: rest =>
    match stepKeyLog st e with
    | .error err => .error err
    | .ok next => applyRotations next rest

/-- Verify a complete key log from inception through all rotations and guardian rotations. -/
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
  emptyRecoveryRequiresGuardians : st.recoveryKeys = [] → st.guardians.isSome = true
  guardiansValid : ∀ g, st.guardians = some g → validGuardianRoster g = true
  guardiansImpliesEver : st.guardians.isSome = true → st.everHadGuardians = true

/-- Exact specification of a successful `initKeyLog` call. -/
private structure InitSpec (e : KeyLogEntry) (st : KeyLogState) : Prop where
  kindInception : e.kind = .inception
  stEq : st = {
    personId := e.id
    head := e.id
    activeDevices := e.devices
    revokedDevices := []
    recoveryKeys := e.nextRecovery
    allRecoveryKeys := e.nextRecovery
    guardians := e.guardians
    everHadGuardians := e.guardians.isSome
    count := 1
  }
  activeNodup : e.devices.Nodup
  devDisjNext : ∀ k, k ∈ e.devices → k ∉ e.nextRecovery
  emptyNextRequiresGuardians : e.nextRecovery = [] → e.guardians.isSome = true
  guardiansValid : ∀ g, e.guardians = some g → validGuardianRoster g = true

private theorem initKeyLog_spec {e : KeyLogEntry} {st : KeyLogState}
    (h : initKeyLog e = .ok st) : InitSpec e st := by
  unfold initKeyLog at h
  by_cases hv : e.v ≠ KEYLOG_VERSION
  · simp [hv] at h
  · simp only [hv, ↓reduceIte] at h
    by_cases h1 : e.kind ≠ .inception ∨ e.seq ≠ 0 ∨ e.prev ≠ none ∨
        e.reveals ≠ [] ∨ e.retain ≠ [] ∨ e.guardianSigners ≠ []
    · simp [h1] at h
    · simp only [h1, ↓reduceIte] at h
      by_cases hG : (!validOptGuardians e.guardians) = true
      · simp [hG] at h
      · simp only [hG] at h
        by_cases h2 : (e.devices.isEmpty ||
            (e.nextRecovery.isEmpty && e.guardians.isNone) ||
            e.suites.isEmpty) = true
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
                    have hKind : e.kind = .inception :=
                      Decidable.byContradiction (fun hne => h1 (Or.inl hne))
                    have hGVal : validOptGuardians e.guardians = true := by
                      cases hb : validOptGuardians e.guardians <;> simp [hb] at hG ⊢
                    have hEmptyNext : e.nextRecovery = [] → e.guardians.isSome = true := by
                      intro hNil
                      cases hg : e.guardians with
                      | none => simp [hNil, hg] at h2
                      | some _ => rfl
                    have hDevSorted : strictlySorted e.devices = true := by
                      cases hb : strictlySorted e.devices <;> simp [hb] at hSort ⊢
                    have hDisj : disjointList e.devices e.nextRecovery = true := by
                      cases hb : disjointList e.devices e.nextRecovery <;> simp [hb] at h4 ⊢
                    exact {
                      kindInception := hKind
                      stEq := hEq.symm
                      activeNodup := strictlySorted_implies_nodup hDevSorted
                      devDisjNext := (disjointList_iff e.devices e.nextRecovery).mp hDisj
                      emptyNextRequiresGuardians := hEmptyNext
                      guardiansValid := (validOptGuardians_iff e.guardians).mp hGVal
                    }

/-- Kind-specific authority specification for a successful `stepKeyLog` call. -/
private inductive StepAuthSpec (st : KeyLogState) (e : KeyLogEntry) : Prop where
  | rotation
      (hKind : e.kind = .rotation)
      (hNoGS : e.guardianSigners = [])
      (hRevealsNonEmpty : e.reveals ≠ [])
      (hRevealsSubRecovery : ∀ k, k ∈ e.reveals → k ∈ st.recoveryKeys)
      (hRevealsDisjOldAct : ∀ k, k ∈ e.reveals → k ∉ st.activeDevices)
      (hRevealsDisjOldRev : ∀ k, k ∈ e.reveals → k ∉ st.revokedDevices)
      (hReqSigned :
        ∀ k, k ∈ e.reveals ++ e.devices.filter (fun d => !decide (d ∈ st.activeDevices)) →
          k ∈ e.signers)
      (hOnlyAuthSigned :
        ∀ k, k ∈ e.signers →
          k ∈ e.reveals ++ e.devices.filter (fun d => !decide (d ∈ st.activeDevices)))
  | guardianRotation
      (prevG : GuardianRoster)
      (hKind : e.kind = .guardianRotation)
      (hPrevG : st.guardians = some prevG)
      (hNoReveals : e.reveals = [])
      (hGSMin : MIN_GUARDIAN_THRESHOLD ≤ e.guardianSigners.length)
      (hGSMax : e.guardianSigners.length ≤ MAX_ENTRY_GUARDIANS)
      (hGSThresh : prevG.threshold ≤ e.guardianSigners.length)
      (hGSPersonsSorted : strictlySorted (e.guardianSigners.map GuardianSigner.person) = true)
      (hGSPersonsSub : ∀ p, p ∈ e.guardianSigners.map GuardianSigner.person → p ∈ prevG.members)
      (hGSKeysDistinct : (e.guardianSigners.map GuardianSigner.key).Nodup)
      (hGSKeysDisjOldAct : ∀ k, k ∈ e.guardianSigners.map GuardianSigner.key → k ∉ st.activeDevices)
      (hGSKeysDisjOldRev : ∀ k, k ∈ e.guardianSigners.map GuardianSigner.key → k ∉ st.revokedDevices)
      (hGSKeysDisjNewDev : ∀ k, k ∈ e.guardianSigners.map GuardianSigner.key → k ∉ e.devices)
      (hGSKeysDisjAllRec : ∀ k, k ∈ e.guardianSigners.map GuardianSigner.key → k ∉ st.allRecoveryKeys)
      (hReqSigned :
        ∀ k, k ∈ e.guardianSigners.map GuardianSigner.key ++
            e.devices.filter (fun d => !decide (d ∈ st.activeDevices)) →
          k ∈ e.signers)
      (hOnlyAuthSigned :
        ∀ k, k ∈ e.signers →
          k ∈ e.guardianSigners.map GuardianSigner.key ++
            e.devices.filter (fun d => !decide (d ∈ st.activeDevices)))

/-- Exact specification of a successful `stepKeyLog` call. -/
private structure StepSpec (st next : KeyLogState) (e : KeyLogEntry) : Prop where
  countLt : st.count < MAX_KEYLOG_ENTRIES
  activeNodup : e.devices.Nodup
  emptyNextRequiresGuardians : e.nextRecovery = [] → e.guardians.isSome = true
  guardiansValid : ∀ g, e.guardians = some g → validGuardianRoster g = true
  noSelfGuardian : ∀ g, e.guardians = some g → st.personId ∉ g.members
  devDisjNext : ∀ k, k ∈ e.devices → k ∉ e.nextRecovery
  devDisjAllRec : ∀ k, k ∈ e.devices → k ∉ e.reveals ++ st.allRecoveryKeys
  nextDisjOldAct : ∀ k, k ∈ e.nextRecovery → k ∉ st.activeDevices
  nextDisjOldRev : ∀ k, k ∈ e.nextRecovery → k ∉ st.revokedDevices
  devDisjOldRev : ∀ k, k ∈ e.devices → k ∉ st.revokedDevices
  auth : StepAuthSpec st e
  nextEq : next = advanceKeyLogState st e

private theorem stepRotationAuth_spec {st next : KeyLogState} {e : KeyLogEntry}
    (hKind : e.kind = .rotation)
    (h : stepRotationAuth st e = .ok next) :
    StepAuthSpec st e ∧ next = advanceKeyLogState st e := by
  unfold stepRotationAuth at h
  by_cases hGS : e.guardianSigners ≠ []
  · simp [hGS] at h
  · simp only [hGS, ↓reduceIte] at h
    by_cases hRvEmpty : e.reveals.isEmpty = true
    · simp [hRvEmpty] at h
    · simp only [hRvEmpty] at h
      by_cases hSub : (!subsetList e.reveals st.recoveryKeys) = true
      · simp [hSub] at h
      · simp only [hSub] at h
        by_cases hD6 : ((!disjointList e.reveals st.activeDevices) ||
            (!disjointList e.reveals st.revokedDevices)) = true
        · simp [hD6] at h
        · simp only [hD6] at h
          by_cases hS1 : (!subsetList
              (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
              e.signers) = true
          · simp [hS1] at h
          · simp only [hS1] at h
            by_cases hS2 : (!subsetList
                e.signers
                (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))) = true
            · simp [hS2] at h
            · simp only [hS2] at h
              injection h with hEq
              have hNoGS : e.guardianSigners = [] :=
                Decidable.byContradiction (fun hne => hGS hne)
              have hRvNE : e.reveals ≠ [] := by
                intro hNil
                simp [hNil] at hRvEmpty
              have hSubT : subsetList e.reveals st.recoveryKeys = true := by
                cases hb : subsetList e.reveals st.recoveryKeys <;> simp [hb] at hSub ⊢
              have hD6a : disjointList e.reveals st.activeDevices = true := by
                cases hb : disjointList e.reveals st.activeDevices <;> simp [hb] at hD6 ⊢
              have hD6b : disjointList e.reveals st.revokedDevices = true := by
                cases hb : disjointList e.reveals st.revokedDevices <;> simp [hb] at hD6 ⊢
              have hS1T : subsetList
                  (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                  e.signers = true := by
                cases hb : subsetList
                    (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                    e.signers <;> simp [hb] at hS1 ⊢
              have hS2T : subsetList
                  e.signers
                  (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) = true := by
                cases hb : subsetList
                    e.signers
                    (e.reveals ++ e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) <;>
                  simp [hb] at hS2 ⊢
              exact ⟨StepAuthSpec.rotation
                hKind
                hNoGS
                hRvNE
                ((subsetList_iff _ _).mp hSubT)
                ((disjointList_iff _ _).mp hD6a)
                ((disjointList_iff _ _).mp hD6b)
                ((subsetList_iff _ _).mp hS1T)
                ((subsetList_iff _ _).mp hS2T),
                hEq.symm⟩

private theorem stepGuardianRotationAuth_spec {st next : KeyLogState} {e : KeyLogEntry}
    (hKind : e.kind = .guardianRotation)
    (h : stepGuardianRotationAuth st e = .ok next) :
    StepAuthSpec st e ∧ next = advanceKeyLogState st e := by
  unfold stepGuardianRotationAuth at h
  by_cases hRv : (!e.reveals.isEmpty) = true
  · simp [hRv] at h
  · simp only [hRv] at h
    cases hPrevG : st.guardians with
    | none => simp [hPrevG] at h
    | some prevG =>
      simp only [hPrevG] at h
      by_cases hLen : e.guardianSigners.length < MIN_GUARDIAN_THRESHOLD ∨
          e.guardianSigners.length > MAX_ENTRY_GUARDIANS
      · simp [hLen] at h
      · simp only [hLen, ↓reduceIte] at h
        by_cases hSort : (!strictlySorted (e.guardianSigners.map GuardianSigner.person)) = true
        · simp [hSort] at h
        · simp only [hSort] at h
          by_cases hSubM : (!subsetList (e.guardianSigners.map GuardianSigner.person) prevG.members) = true
          · simp [hSubM] at h
          · simp only [hSubM] at h
            by_cases hThresh : e.guardianSigners.length < prevG.threshold
            · simp [hThresh] at h
            · simp only [hThresh, ↓reduceIte] at h
              by_cases hDist : (!allDistinct (e.guardianSigners.map GuardianSigner.key)) = true
              · simp [hDist] at h
              · simp only [hDist] at h
                by_cases hDisj :
                    ((!disjointList (e.guardianSigners.map GuardianSigner.key) st.activeDevices) ||
                     (!disjointList (e.guardianSigners.map GuardianSigner.key) st.revokedDevices) ||
                     (!disjointList (e.guardianSigners.map GuardianSigner.key) e.devices) ||
                     (!disjointList (e.guardianSigners.map GuardianSigner.key) st.allRecoveryKeys)) = true
                · simp [hDisj] at h
                · simp only [hDisj] at h
                  by_cases hS1 : (!subsetList
                      (e.guardianSigners.map GuardianSigner.key ++
                        e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                      e.signers) = true
                  · simp [hS1] at h
                  · simp only [hS1] at h
                    by_cases hS2 : (!subsetList
                        e.signers
                        (e.guardianSigners.map GuardianSigner.key ++
                          e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))) = true
                    · simp [hS2] at h
                    · simp only [hS2] at h
                      injection h with hEq
                      have hNoRev : e.reveals = [] := by
                        cases hr : e.reveals with
                        | nil => rfl
                        | cons _ _ => simp [hr] at hRv
                      have hSortT : strictlySorted (e.guardianSigners.map GuardianSigner.person) = true := by
                        cases hb : strictlySorted (e.guardianSigners.map GuardianSigner.person) <;>
                          simp [hb] at hSort ⊢
                      have hSubMT : subsetList (e.guardianSigners.map GuardianSigner.person) prevG.members = true := by
                        cases hb : subsetList (e.guardianSigners.map GuardianSigner.person) prevG.members <;>
                          simp [hb] at hSubM ⊢
                      have hDistT : allDistinct (e.guardianSigners.map GuardianSigner.key) = true := by
                        cases hb : allDistinct (e.guardianSigners.map GuardianSigner.key) <;>
                          simp [hb] at hDist ⊢
                      have hDAct : disjointList (e.guardianSigners.map GuardianSigner.key) st.activeDevices = true := by
                        cases hb : disjointList (e.guardianSigners.map GuardianSigner.key) st.activeDevices <;>
                          simp [hb] at hDisj ⊢
                      have hDRev : disjointList (e.guardianSigners.map GuardianSigner.key) st.revokedDevices = true := by
                        cases hb : disjointList (e.guardianSigners.map GuardianSigner.key) st.revokedDevices <;>
                          simp [hb] at hDisj ⊢
                      have hDNew : disjointList (e.guardianSigners.map GuardianSigner.key) e.devices = true := by
                        cases hb : disjointList (e.guardianSigners.map GuardianSigner.key) e.devices <;>
                          simp [hb] at hDisj ⊢
                      have hDRec : disjointList (e.guardianSigners.map GuardianSigner.key) st.allRecoveryKeys = true := by
                        cases hb : disjointList (e.guardianSigners.map GuardianSigner.key) st.allRecoveryKeys <;>
                          simp [hb] at hDisj ⊢
                      have hS1T : subsetList
                          (e.guardianSigners.map GuardianSigner.key ++
                            e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                          e.signers = true := by
                        cases hb : subsetList
                            (e.guardianSigners.map GuardianSigner.key ++
                              e.devices.filter (fun k => !decide (k ∈ st.activeDevices)))
                            e.signers <;> simp [hb] at hS1 ⊢
                      have hS2T : subsetList
                          e.signers
                          (e.guardianSigners.map GuardianSigner.key ++
                            e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) = true := by
                        cases hb : subsetList
                            e.signers
                            (e.guardianSigners.map GuardianSigner.key ++
                              e.devices.filter (fun k => !decide (k ∈ st.activeDevices))) <;>
                          simp [hb] at hS2 ⊢
                      exact ⟨StepAuthSpec.guardianRotation
                        prevG
                        hKind
                        hPrevG
                        hNoRev
                        (by omega)
                        (by omega)
                        (by omega)
                        hSortT
                        ((subsetList_iff _ _).mp hSubMT)
                        ((allDistinct_iff_nodup _).mp hDistT)
                        ((disjointList_iff _ _).mp hDAct)
                        ((disjointList_iff _ _).mp hDRev)
                        ((disjointList_iff _ _).mp hDNew)
                        ((disjointList_iff _ _).mp hDRec)
                        ((subsetList_iff _ _).mp hS1T)
                        ((subsetList_iff _ _).mp hS2T),
                        hEq.symm⟩

private theorem stepKeyLog_spec {st next : KeyLogState} {e : KeyLogEntry}
    (h : stepKeyLog st e = .ok next) : StepSpec st next e := by
  unfold stepKeyLog at h
  by_cases h1 : st.count ≥ MAX_KEYLOG_ENTRIES
  · simp [h1] at h
  · simp only [h1, ↓reduceIte] at h
    by_cases hv : e.v ≠ KEYLOG_VERSION
    · simp [hv] at h
    · simp only [hv, ↓reduceIte] at h
      by_cases h2 : (e.kind ≠ .rotation ∧ e.kind ≠ .guardianRotation) ∨
          e.seq ≠ st.count ∨ e.prev ≠ some st.head
      · simp [h2] at h
      · simp only [h2, ↓reduceIte] at h
        by_cases hG : (!validOptGuardians e.guardians) = true
        · simp [hG] at h
        · simp only [hG] at h
          by_cases hSelf : hasSelfGuardian st.personId e.guardians = true
          · simp [hSelf] at h
          · simp only [hSelf] at h
            by_cases h3 : (e.devices.isEmpty ||
                (e.nextRecovery.isEmpty && e.guardians.isNone) ||
                e.suites.isEmpty) = true
            · simp [h3] at h
            · simp only [h3] at h
              by_cases hLim : e.devices.length > MAX_ENTRY_DEVICES ∨
                  e.nextRecovery.length > MAX_ENTRY_NEXT ∨
                  e.suites.length > MAX_ENTRY_SUITES ∨
                  e.reveals.length > MAX_ENTRY_NEXT
              · simp [hLim] at h
              · simp only [hLim, ↓reduceIte] at h
                by_cases hSort : (!strictlySorted e.devices ||
                    !strictlySorted e.nextRecovery ||
                    !strictlySorted e.retain ||
                    !strictlySorted e.suites ||
                    !strictlySorted e.reveals) = true
                · simp [hSort] at h
                · simp only [hSort] at h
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
                          have hGVal : validOptGuardians e.guardians = true := by
                            cases hb : validOptGuardians e.guardians <;> simp [hb] at hG ⊢
                          have hSelfF : hasSelfGuardian st.personId e.guardians = false := by
                            cases hb : hasSelfGuardian st.personId e.guardians <;> simp [hb] at hSelf ⊢
                          have hEmptyNext : e.nextRecovery = [] → e.guardians.isSome = true := by
                            intro hNil
                            cases hg : e.guardians with
                            | none => simp [hNil, hg] at h3
                            | some _ => rfl
                          have hDevSorted : strictlySorted e.devices = true := by
                            cases hb : strictlySorted e.devices <;> simp [hb] at hSort ⊢
                          have hD7 : disjointList e.devices e.nextRecovery = true := by
                            cases hb : disjointList e.devices e.nextRecovery <;> simp [hb] at h7 ⊢
                          have hD8 : disjointList e.devices (e.reveals ++ st.allRecoveryKeys) = true := by
                            cases hb : disjointList e.devices (e.reveals ++ st.allRecoveryKeys) <;>
                              simp [hb] at h8 ⊢
                          have hD9a : disjointList e.nextRecovery st.activeDevices = true := by
                            cases hb : disjointList e.nextRecovery st.activeDevices <;> simp [hb] at h9 ⊢
                          have hD9b : disjointList e.nextRecovery st.revokedDevices = true := by
                            cases hb : disjointList e.nextRecovery st.revokedDevices <;> simp [hb] at h9 ⊢
                          have hD10 : disjointList e.devices st.revokedDevices = true := by
                            cases hb : disjointList e.devices st.revokedDevices <;> simp [hb] at h10 ⊢
                          have hAuthAndEq : StepAuthSpec st e ∧ next = advanceKeyLogState st e := by
                            cases hKind : e.kind with
                            | inception => simp [hKind] at h
                            | rotation =>
                              simp only [hKind] at h
                              exact stepRotationAuth_spec hKind h
                            | guardianRotation =>
                              simp only [hKind] at h
                              exact stepGuardianRotationAuth_spec hKind h
                          exact {
                            countLt := by omega
                            activeNodup := strictlySorted_implies_nodup hDevSorted
                            emptyNextRequiresGuardians := hEmptyNext
                            guardiansValid := (validOptGuardians_iff e.guardians).mp hGVal
                            noSelfGuardian := (hasSelfGuardian_false_iff st.personId e.guardians).mp hSelfF
                            devDisjNext := (disjointList_iff _ _).mp hD7
                            devDisjAllRec := (disjointList_iff _ _).mp hD8
                            nextDisjOldAct := (disjointList_iff _ _).mp hD9a
                            nextDisjOldRev := (disjointList_iff _ _).mp hD9b
                            devDisjOldRev := (disjointList_iff _ _).mp hD10
                            auth := hAuthAndEq.1
                            nextEq := hAuthAndEq.2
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
    emptyRecoveryRequiresGuardians := hs.emptyNextRequiresGuardians
    guardiansValid := hs.guardiansValid
    guardiansImpliesEver := fun hSome => hSome
  }

theorem stepKeyLog_preserves_personId {st next : KeyLogState} {e : KeyLogEntry}
    (h : stepKeyLog st e = .ok next) : next.personId = st.personId := by
  have hs := stepKeyLog_spec h
  rw [hs.nextEq]
  rfl

theorem stepKeyLog_preserves_invariant {st next : KeyLogState} {e : KeyLogEntry}
    (hInv : KeyLogInvariant st) (h : stepKeyLog st e = .ok next) :
    KeyLogInvariant next := by
  have hs := stepKeyLog_spec h
  rw [hs.nextEq]
  unfold advanceKeyLogState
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
    emptyRecoveryRequiresGuardians := hs.emptyNextRequiresGuardians
    guardiansValid := hs.guardiansValid
    guardiansImpliesEver := by
      intro hSome
      dsimp only at hSome ⊢
      simp [hSome]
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
    after any valid continuation (including any mix of rotations and guardian rotations). -/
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

/-- A revoked key can never validly sign any subsequent `rotation` or `guardianRotation` entry. -/
theorem keylog_revoked_cannot_sign_later
    (st next : KeyLogState) (e : KeyLogEntry)
    (hStep : stepKeyLog st e = .ok next)
    (k : KeyId) (hRev : k ∈ st.revokedDevices) :
    k ∉ e.signers := by
  have hs := stepKeyLog_spec hStep
  intro hInSig
  cases hs.auth with
  | rotation _ _ _ _ _ hRevDisj _ hOnlyAuth =>
    have hMem := hOnlyAuth k hInSig
    rw [List.mem_append] at hMem
    cases hMem with
    | inl hInRev =>
      exact hRevDisj k hInRev hRev
    | inr hInAdded =>
      simp [List.mem_filter] at hInAdded
      exact hs.devDisjOldRev k hInAdded.1 hRev
  | guardianRotation _ _ _ _ _ _ _ _ _ _ _ hGSDisjOldRev _ _ _ hOnlyAuth =>
    have hMem := hOnlyAuth k hInSig
    rw [List.mem_append] at hMem
    cases hMem with
    | inl hInGS =>
      exact hGSDisjOldRev k hInGS hRev
    | inr hInAdded =>
      simp [List.mem_filter] at hInAdded
      exact hs.devDisjOldRev k hInAdded.1 hRev

/-- **Theorem 3 (`keylog_revoked_disjoint_active`)**: in every valid key log, revoked keys are
    disjoint from active devices, stay revoked forever across valid extensions, and can never
    validly sign a later rotation or guardian-rotation entry (L1). -/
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
    device keys alone (containing zero recovery or guardian keys) can NEVER satisfy a
    recovery-authorized rotation or guardian-rotation step (L3). -/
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
  cases hs.auth with
  | rotation _ _ hRvNE hRvSub _ _ hReqSigned _ =>
    cases hRv : entry.reveals with
    | nil => exact hRvNE hRv
    | cons rev tl =>
      have hRevMem : rev ∈ entry.reveals := by rw [hRv]; exact List.mem_cons_self ..
      have hRevInRec : rev ∈ st.recoveryKeys := hRvSub rev hRevMem
      have hRevSigned : rev ∈ entry.signers :=
        hReqSigned rev (List.mem_append_left _ hRevMem)
      have hRevComp : rev ∈ compromised := hSignedByCompromised rev hRevSigned
      have hRevIsDev := hOnlyDevices rev hRevComp
      have hRecNotDev := hDisj rev hRevInRec
      cases hRevIsDev with
      | inl hAct => exact hRecNotDev.1 hAct
      | inr hRevDev => exact hRecNotDev.2 hRevDev
  | guardianRotation _ _ _ _ hGSMin _ _ _ _ _ hGSDisjAct hGSDisjRev _ _ hReqSigned _ =>
    cases hGS : entry.guardianSigners with
    | nil =>
      rw [hGS] at hGSMin
      simp [MIN_GUARDIAN_THRESHOLD] at hGSMin
    | cons gs tl =>
      have hKeyMem : gs.key ∈ entry.guardianSigners.map GuardianSigner.key := by
        rw [hGS]
        exact List.mem_cons_self ..
      have hKeySigned : gs.key ∈ entry.signers :=
        hReqSigned gs.key (List.mem_append_left _ hKeyMem)
      have hKeyComp : gs.key ∈ compromised := hSignedByCompromised gs.key hKeySigned
      cases hOnlyDevices gs.key hKeyComp with
      | inl hAct => exact hGSDisjAct gs.key hKeyMem hAct
      | inr hRevDev => exact hGSDisjRev gs.key hKeyMem hRevDev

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

private theorem applyRotations_everHadGuardians_iff
    {st finish : KeyLogState} {rest : List KeyLogEntry}
    (hRun : applyRotations st rest = .ok finish) :
    finish.everHadGuardians = true ↔
      st.everHadGuardians = true ∨
      ∃ e, e ∈ rest ∧ (e.guardians.isSome = true ∨ e.kind = .guardianRotation) := by
  induction rest generalizing st with
  | nil =>
    simp [applyRotations] at hRun
    subst hRun
    simp
  | cons e tl ih =>
    simp only [applyRotations] at hRun
    cases hStep : stepKeyLog st e with
    | error err => simp [hStep] at hRun
    | ok mid =>
      simp [hStep] at hRun
      have hMidEver :
          mid.everHadGuardians = true ↔
            st.everHadGuardians = true ∨
            e.guardians.isSome = true ∨
            e.kind = .guardianRotation := by
        have hs := stepKeyLog_spec hStep
        rw [hs.nextEq]
        simp [advanceKeyLogState, Bool.or_eq_true, beq_iff_eq, or_assoc]
      rw [ih hRun, hMidEver]
      constructor
      · intro h
        rcases h with (hSt | hG | hK) | ⟨x, hxMem, hx⟩
        · exact Or.inl hSt
        · exact Or.inr ⟨e, List.mem_cons_self .., Or.inl hG⟩
        · exact Or.inr ⟨e, List.mem_cons_self .., Or.inr hK⟩
        · exact Or.inr ⟨x, List.mem_cons_of_mem _ hxMem, hx⟩
      · intro h
        rcases h with hSt | ⟨x, hxMem, hx⟩
        · exact Or.inl (Or.inl hSt)
        · rw [List.mem_cons] at hxMem
          cases hxMem with
          | inl hEq =>
            subst hEq
            cases hx with
            | inl hG => exact Or.inl (Or.inr (Or.inl hG))
            | inr hK => exact Or.inl (Or.inr (Or.inr hK))
          | inr hInTl =>
            exact Or.inr ⟨x, hInTl, hx⟩

/-- **Theorem 6 (`keylog_ever_had_guardians_monotone`)**: `everHadGuardians` is strictly
    monotonic — once `true`, it remains `true` across every valid continuation, even if
    subsequent entries omit `guardians`. -/
theorem keylog_ever_had_guardians_monotone
    (st finish : KeyLogState) (later : List KeyLogEntry)
    (hRun : applyRotations st later = .ok finish)
    (hEver : st.everHadGuardians = true) :
    finish.everHadGuardians = true :=
  (applyRotations_everHadGuardians_iff hRun).mpr (Or.inl hEver)

/-- **Theorem 7 (`keylog_ever_had_guardians_iff_history`)**: in every valid key log,
    `st.everHadGuardians = true` if and only if some entry in `0..head` names a `guardians`
    roster or uses `guardianRotation` (matching `hasGuardianHistory` in `keylog.ts`). -/
theorem keylog_ever_had_guardians_iff_history
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st) :
    st.everHadGuardians = true ↔
      ∃ e, e ∈ entries ∧ (e.guardians.isSome = true ∨ e.kind = .guardianRotation) := by
  cases entries with
  | nil =>
    simp [validKeyLog, verifyKeyLog] at hValid
  | cons genesis rest =>
    simp only [validKeyLog, verifyKeyLog] at hValid
    cases hInit : initKeyLog genesis with
    | error err => simp [hInit] at hValid
    | ok st0 =>
      simp [hInit] at hValid
      have hs0 := initKeyLog_spec hInit
      have hEver0 : st0.everHadGuardians = genesis.guardians.isSome := by rw [hs0.stEq]
      rw [applyRotations_everHadGuardians_iff hValid, hEver0]
      constructor
      · intro h
        rcases h with hG0 | ⟨x, hxMem, hx⟩
        · exact ⟨genesis, List.mem_cons_self .., Or.inl hG0⟩
        · exact ⟨x, List.mem_cons_of_mem _ hxMem, hx⟩
      · intro ⟨x, hxMem, hx⟩
        rw [List.mem_cons] at hxMem
        cases hxMem with
        | inl hEq =>
          subst hEq
          cases hx with
          | inl hG0 => exact Or.inl hG0
          | inr hK0 =>
            rw [hs0.kindInception] at hK0
            cases hK0
        | inr hInRest =>
          exact Or.inr ⟨x, hInRest, hx⟩

/-- **Theorem 8 (`keylog_empty_next_requires_guardians`)**: `nextRecovery = []` is permitted
    only when `guardians.isSome = true` — on inception, on every subsequent step, and on every
    reachable verified key log state. -/
theorem keylog_empty_next_requires_guardians
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st) :
    (st.recoveryKeys = [] → st.guardians.isSome = true) ∧
    (∀ e next, stepKeyLog st e = .ok next → e.nextRecovery = [] → e.guardians.isSome = true) := by
  have hInv := validKeyLog_invariant hValid
  refine ⟨hInv.emptyRecoveryRequiresGuardians, ?_⟩
  intro e next hStep hNil
  exact (stepKeyLog_spec hStep).emptyNextRequiresGuardians hNil

/-- **Theorem 9 (`keylog_guardian_roster_valid_and_no_self`)**: every active guardian roster
    in a valid key log satisfies `2 ≤ threshold ≤ members.length ≤ MAX_ENTRY_GUARDIANS` (16),
    strict UTF-8 ordering, and duplicate-free members; and no post-inception entry may name
    the person's own `personId` as a guardian. -/
theorem keylog_guardian_roster_valid_and_no_self
    (entries : List KeyLogEntry) (st : KeyLogState)
    (hValid : validKeyLog entries st) :
    (∀ g, st.guardians = some g →
      MIN_GUARDIAN_THRESHOLD ≤ g.threshold ∧
      g.threshold ≤ g.members.length ∧
      g.members.length ≤ MAX_ENTRY_GUARDIANS ∧
      strictlySorted g.members = true ∧
      g.members.Nodup) ∧
    (∀ e next g, stepKeyLog st e = .ok next → e.guardians = some g →
      st.personId ∉ g.members ∧ next.personId ∉ g.members) := by
  have hInv := validKeyLog_invariant hValid
  refine ⟨?_, ?_⟩
  · intro g hG
    have hVal := hInv.guardiansValid g hG
    have ⟨_, hMax, hSort, hMinT, hLeT⟩ := (validGuardianRoster_iff g).mp hVal
    exact ⟨hMinT, hLeT, hMax, hSort, strictlySorted_implies_nodup hSort⟩
  · intro e next g hStep hG
    have hs := stepKeyLog_spec hStep
    have hNotSelf := hs.noSelfGuardian g hG
    have hPid : next.personId = st.personId := stepKeyLog_preserves_personId hStep
    exact ⟨hNotSelf, by rw [hPid]; exact hNotSelf⟩

/-- **Theorem 10 (`keylog_guardian_rotation_requires_quorum`)**: every valid `guardianRotation`
    step requires a prior guardian roster `prevG`, carries no `reveals`, meets `prevG.threshold`
    (at least 2, at most 16) with strictly sorted distinct member signers and pairwise distinct
    guardian signing keys, all in `prevG.members`, each signing the entry with a key strictly
    disjoint from the person's active, revoked, newly named, and recovery keys. -/
theorem keylog_guardian_rotation_requires_quorum
    (st next : KeyLogState) (e : KeyLogEntry)
    (hKind : e.kind = .guardianRotation)
    (hStep : stepKeyLog st e = .ok next) :
    ∃ prevG,
      st.guardians = some prevG ∧
      e.reveals = [] ∧
      MIN_GUARDIAN_THRESHOLD ≤ e.guardianSigners.length ∧
      prevG.threshold ≤ e.guardianSigners.length ∧
      e.guardianSigners.length ≤ MAX_ENTRY_GUARDIANS ∧
      (e.guardianSigners.map GuardianSigner.person).Nodup ∧
      (e.guardianSigners.map GuardianSigner.key).Nodup ∧
      (∀ gs, gs ∈ e.guardianSigners →
        gs.person ∈ prevG.members ∧
        gs.key ∈ e.signers ∧
        gs.key ∉ st.activeDevices ∧
        gs.key ∉ st.revokedDevices ∧
        gs.key ∉ e.devices ∧
        gs.key ∉ st.allRecoveryKeys) := by
  have hs := stepKeyLog_spec hStep
  cases hs.auth with
  | rotation hRot _ _ _ _ _ _ _ =>
    rw [hKind] at hRot
    cases hRot
  | guardianRotation prevG _ hPrevG hNoRev hGSMin hGSMax hGSThresh
      hSort hSubM hKeysNodup hDAct hDRev hDNew hDRec hReqSigned _ =>
    refine ⟨prevG, hPrevG, hNoRev, hGSMin, hGSThresh, hGSMax,
      strictlySorted_implies_nodup hSort, hKeysNodup, ?_⟩
    intro gs hMem
    have hP : gs.person ∈ e.guardianSigners.map GuardianSigner.person :=
      List.mem_map_of_mem hMem
    have hK : gs.key ∈ e.guardianSigners.map GuardianSigner.key :=
      List.mem_map_of_mem hMem
    exact ⟨
      hSubM gs.person hP,
      hReqSigned gs.key (List.mem_append_left _ hK),
      hDAct gs.key hK,
      hDRev gs.key hK,
      hDNew gs.key hK,
      hDRec gs.key hK
    ⟩

/-- **Theorem 11 (`keylog_guardian_rotation_cannot_reactivate_revoked`)**: a `guardianRotation`
    step preserves revocation finality — no revoked device key can be reactivated into
    `activeDevices` or validly sign the guardian-rotation entry. -/
theorem keylog_guardian_rotation_cannot_reactivate_revoked
    (entries : List KeyLogEntry) (st next : KeyLogState) (e : KeyLogEntry)
    (hValid : validKeyLog entries st)
    (_hKind : e.kind = .guardianRotation)
    (hStep : stepKeyLog st e = .ok next)
    (k : KeyId) (hRev : k ∈ st.revokedDevices) :
    k ∈ next.revokedDevices ∧ k ∉ next.activeDevices ∧ k ∉ e.signers := by
  have hInv := validKeyLog_invariant hValid
  have hRun : applyRotations st [e] = .ok next := by
    simp [applyRotations, hStep]
  have ⟨hStillRev, hNotAct⟩ := keylog_revoked_never_reactivated st next [e] hInv hRun k hRev
  have hNotSig := keylog_revoked_cannot_sign_later st next e hStep k hRev
  exact ⟨hStillRev, hNotAct, hNotSig⟩

/-- **Theorem 12 (`keylog_empty_recovery_blocks_key_rotation`)**: when a key log state has
    `recoveryKeys = []` (guardian-only recovery mode), no recovery-key `rotation` entry can
    advance the log. -/
theorem keylog_empty_recovery_blocks_key_rotation
    (st : KeyLogState) (e : KeyLogEntry)
    (hEmpty : st.recoveryKeys = [])
    (hKind : e.kind = .rotation) :
    ∀ next, stepKeyLog st e ≠ .ok next := by
  intro next hStep
  have hs := stepKeyLog_spec hStep
  cases hs.auth with
  | rotation _ _ hRvNE hRvSub _ _ _ _ =>
    cases hRv : e.reveals with
    | nil => exact hRvNE hRv
    | cons rev _ =>
      have hMem : rev ∈ e.reveals := by rw [hRv]; exact List.mem_cons_self ..
      have hInRec : rev ∈ st.recoveryKeys := hRvSub rev hMem
      rw [hEmpty] at hInRec
      cases hInRec
  | guardianRotation _ hGKind _ _ _ _ _ _ _ _ _ _ _ _ _ _ =>
    rw [hKind] at hGKind
    cases hGKind

end XpScapes.KeyLog
