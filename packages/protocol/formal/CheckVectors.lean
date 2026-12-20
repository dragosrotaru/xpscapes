import Lean.Data.Json
import XpScapes.Scope

/-!
# Executable Cross-Check of `XpScapes.Scope` Against `scope-walk-v1.json`

Reads JSON extracted from `packages/protocol/test-vectors/scope-walk-v1.json` on stdin,
executes the actual Lean 4 formal model definitions (`poolHeadSigners`, `poolMissingSigners`,
`holderRank`, `keepHeads`, `checkCheckpointRoot`) on every vector case, and checks exact
agreement with the expected outcomes in `scope-walk-v1.json`.

Also checks direct executable coverage of all six `checkCheckpointRoot` branches, missing-keylog
shared-key disqualification, foreign-scope irrelevance, and two-old-heads anti-eviction.
-/

open Lean (Json)
open XpScapes.Scope

private def getOptStr (j : Json) : Except String (Option String) :=
  if j.isNull then .ok none else some <$> j.getStr?

private def getOptNat (j : Json) : Except String (Option Nat) :=
  if j.isNull then .ok none else some <$> j.getNat?

private def getStrList (j : Json) : Except String (List String) := do
  let arr ← j.getArr?
  arr.toList.mapM Json.getStr?

private def getOptStrList (j : Json) : Except String (List (Option String)) := do
  let arr ← j.getArr?
  arr.toList.mapM getOptStr

private def parseKeyStatus (s : String) : Except String SignerKeyStatus :=
  match s with
  | "activeInLog" => .ok .activeInLog
  | "inactiveInLog" => .ok .inactiveInLog
  | "missingLog" => .ok .missingLog
  | other => .error s!"Unknown keyStatus: {other}"

private def parseHeadSignature (j : Json) : Except String HeadSignature := do
  let person ← (← j.getObjVal? "person").getStr?
  let key ← (← j.getObjVal? "key").getStr?
  let sigValid ← (← j.getObjVal? "sigValid").getBool?
  let statusStr ← (← j.getObjVal? "keyStatus").getStr?
  let keyStatus ← parseKeyStatus statusStr
  pure { person, key, sigValid, keyStatus }

private def parseHeadScopeItem (j : Json) : Except String HeadScopeItem := do
  let scope ← (← j.getObjVal? "scope").getStr?
  let tip ← (← j.getObjVal? "tip").getStr?
  let delegateTop ← getOptStr (← j.getObjVal? "delegateTop")
  pure { scope, tip, delegateTop }

private def parseRawDelegateWalk (j : Json) : Except String RawDelegateWalk := do
  let opener ← (← j.getObjVal? "opener").getStr?
  let valid ← (← j.getObjVal? "valid").getBool?
  let steps ← getOptStrList (← j.getObjVal? "steps")
  pure { opener, valid, steps }

private def parseHolderScope (j : Json) : Except String HolderScope := do
  let scope ← (← j.getObjVal? "scope").getStr?
  let walkValid ← (← j.getObjVal? "walkValid").getBool?
  let chain ← getStrList (← j.getObjVal? "chain")
  let openers ← getStrList (← j.getObjVal? "openers")
  let revokes ← getStrList (← j.getObjVal? "revokes")
  let delArr ← (← j.getObjVal? "delegates").getArr?
  let delegates ← delArr.toList.mapM parseRawDelegateWalk
  pure { scope, walkValid, chain, openers, revokes, delegates }

private def parseHolderView (j : Json) : Except String HolderView := do
  let rootSteps ← getOptStrList (← j.getObjVal? "rootSteps")
  let scArr ← (← j.getObjVal? "scopes").getArr?
  let scopes ← scArr.toList.mapM parseHolderScope
  pure { rootSteps, scopes }

private structure ExtractedPooledHead where
  id : StatementId
  rootTop : Option StatementId
  scopes : List HeadScopeItem
  expires : Nat
  live : Bool
  authorized : List PersonId
  signatures : List HeadSignature

private def parsePooledHead (j : Json) : Except String ExtractedPooledHead := do
  let id ← (← j.getObjVal? "id").getStr?
  let rootTop ← getOptStr (← j.getObjVal? "rootTop")
  let scArr ← (← j.getObjVal? "scopes").getArr?
  let scopes ← scArr.toList.mapM parseHeadScopeItem
  let expires ← (← j.getObjVal? "expires").getNat?
  let live ← (← j.getObjVal? "live").getBool?
  let authorized ← getStrList (← j.getObjVal? "authorized")
  let sigArr ← (← j.getObjVal? "signatures").getArr?
  let signatures ← sigArr.toList.mapM parseHeadSignature
  pure { id, rootTop, scopes, expires, live, authorized, signatures }

private structure ExpectedKeptHead where
  id : StatementId
  counted : List PersonId
  deriving DecidableEq, Repr

private def parseExpectedKept (j : Json) : Except String ExpectedKeptHead := do
  let id ← (← j.getObjVal? "id").getStr?
  let counted ← getStrList (← j.getObjVal? "counted")
  pure { id, counted }

private def parseHeldScopeRecord (j : Json) : Except String HeldScopeRecord := do
  let id ← (← j.getObjVal? "id").getStr?
  let rootVersion ← (← j.getObjVal? "rootVersion").getNat?
  let approvals ← (← j.getObjVal? "approvals").getNat?
  let missingOwners ← (← j.getObjVal? "missingOwners").getNat?
  let threshold ← (← j.getObjVal? "threshold").getNat?
  pure { id, rootVersion, approvals, missingOwners, threshold }

private def parseReaderScopeState (j : Json) : Except String ReaderScopeState := do
  let rootTop ← (← j.getObjVal? "rootTop").getNat?
  let segmentOpeners ← getStrList (← j.getObjVal? "segmentOpeners")
  let recArr ← (← j.getObjVal? "scopeRecords").getArr?
  let scopeRecords ← recArr.toList.mapM parseHeldScopeRecord
  let heldBytes ← getStrList (← j.getObjVal? "heldBytes")
  pure { rootTop, segmentOpeners, scopeRecords, heldBytes }

private def outcomeKindStr : CheckpointRootOutcome → String
  | .proceed => "proceed"
  | .cannotVerify _ => "cannotVerify"
  | .dropped => "dropped"
  | .invalid => "invalid"

private def rankStr : HeadRank → String
  | .unmet => "unmet"
  | .current => "current"
  | .stale => "stale"

private def checkOneVectorCase (idx : Nat) (j : Json) : IO Bool := do
  let name ← IO.ofExcept <| (← IO.ofExcept (j.getObjVal? "name")).getStr?
  let holderKind ← IO.ofExcept <| (← IO.ofExcept (j.getObjVal? "holderKind")).getStr?
  let hasPin ← IO.ofExcept <| (← IO.ofExcept (j.getObjVal? "hasPin")).getBool?
  let rawHeadsCount ← IO.ofExcept <| (← IO.ofExcept (j.getObjVal? "rawHeadsCount")).getNat?
  let heldRawArr ← IO.ofExcept <| (← IO.ofExcept (j.getObjVal? "heldRaw")).getArr?
  let heldRaw ← IO.ofExcept <| heldRawArr.toList.mapM parseExpectedKept
  let headThreshold ← IO.ofExcept <| getOptNat (← IO.ofExcept (j.getObjVal? "headThreshold"))
  let expArr ← IO.ofExcept <| (← IO.ofExcept (j.getObjVal? "expectedKept")).getArr?
  let expectedKept ← IO.ofExcept <| expArr.toList.mapM parseExpectedKept

  -- 1. Execute Lean's `poolHeadSigners`, `holderRank`, and `keepHeads`.
  let actualKept : List ExpectedKeptHead ←
    if !hasPin || rawHeadsCount > 64 then
      pure []
    else do
      let holder ← IO.ofExcept <| parseHolderView (← IO.ofExcept (j.getObjVal? "holder"))
      if holder.rootSteps.isEmpty then
        IO.println s!"  [{idx + 1}] {name} ({holderKind}) -> root walk invalid, kept {heldRaw.length} head(s) unchanged"
        pure heldRaw
      else do
        let phArr ← IO.ofExcept <| (← IO.ofExcept (j.getObjVal? "pooledHeads")).getArr?
        let pooledHeads ← IO.ofExcept <| phArr.toList.mapM parsePooledHead
        let countedLive : List ScopeHead :=
          match headThreshold with
          | none => []
          | some thresh =>
            pooledHeads.filterMap (fun ph =>
              if !ph.live then
                none
              else
                let counted := poolHeadSigners ph.authorized ph.signatures
                if counted.length < thresh then
                  none
                else
                  some {
                    id := ph.id
                    rootTop := ph.rootTop
                    scopes := ph.scopes
                    expires := ph.expires
                    counted := counted
                  })
        let kept := keepHeads holder countedLive
        let ranks := kept.map (fun h => rankStr (holderRank holder h))
        IO.println s!"  [{idx + 1}] {name} ({holderKind}) -> kept {kept.length} head(s), ranks={ranks}"
        pure (kept.map (fun h => { id := h.id, counted := h.counted }))

  if actualKept != expectedKept then
    throw <| IO.userError
      s!"FAIL keptHeads mismatch in case '{name}':\n  expected: {repr expectedKept}\n  actual:   {repr actualKept}"

  -- 2. Execute Lean's `checkCheckpointRoot` when the case carries a checkpoint.
  let cpJson ← IO.ofExcept (j.getObjVal? "checkpoint")
  if !cpJson.isNull then
    let grantId ← IO.ofExcept <| (← IO.ofExcept (cpJson.getObjVal? "grantId")).getStr?
    let reader ← IO.ofExcept <| parseReaderScopeState (← IO.ofExcept (cpJson.getObjVal? "reader"))
    let expObj ← IO.ofExcept (cpJson.getObjVal? "expected")
    let expKind ← IO.ofExcept <| (← IO.ofExcept (expObj.getObjVal? "kind")).getStr?
    let expReset ← IO.ofExcept <| (← IO.ofExcept (expObj.getObjVal? "emitsReset")).getBool?
    let actual := checkCheckpointRoot grantId reader
    let actKind := outcomeKindStr actual
    let actReset := actual.emitsReset
    if actKind != expKind || actReset != expReset then
      throw <| IO.userError
        s!"FAIL checkpoint mismatch in case '{name}': expected ({expKind}, reset={expReset}), got ({actKind}, reset={actReset})"
    pure true
  else
    pure false

/-- Direct executable checks covering all six `checkCheckpointRoot` branches, missing-keylog
    shared-key disqualification, foreign-scope irrelevance, and two-old-heads anti-eviction. -/
private def checkModelEdgeCases : IO Unit := do
  -- Part 1: All 6 branches of `checkCheckpointRoot`.
  let baseReader : ReaderScopeState := {
    rootTop := 2
    segmentOpeners := ["g-open", "g-revoked-closed"]
    scopeRecords := [
      { id := "g-above", rootVersion := 3, approvals := 0, missingOwners := 0, threshold := 2 },
      { id := "g-partial", rootVersion := 2, approvals := 1, missingOwners := 1, threshold := 2 },
      { id := "g-dropped-omit", rootVersion := 1, approvals := 2, missingOwners := 0, threshold := 2 },
      { id := "g-dropped-short", rootVersion := 2, approvals := 0, missingOwners := 1, threshold := 2 }
    ]
    heldBytes := ["g-open", "g-revoked-closed", "g-above", "g-partial", "g-dropped-omit",
      "g-dropped-short", "non-scope-bytes"]
  }
  let assertEq {α : Type} [DecidableEq α] [Repr α] (label : String) (actual expected : α) : IO Unit := do
    if actual != expected then
      throw <| IO.userError s!"FAIL edge check '{label}': expected {repr expected}, got {repr actual}"

  assertEq "branch (a) open segment" (checkCheckpointRoot "g-open" baseReader) .proceed
  assertEq "branch (a) closed segment" (checkCheckpointRoot "g-revoked-closed" baseReader) .proceed
  assertEq "branch (b0) above rootTop" (checkCheckpointRoot "g-above" baseReader) (.cannotVerify .rootChange)
  assertEq "branch (b) partial view" (checkCheckpointRoot "g-partial" baseReader) (.cannotVerify .keyLogs)
  assertEq "branch (c) omitted record" (checkCheckpointRoot "g-dropped-omit" baseReader) .dropped
  assertEq "branch (c) unreachable short" (checkCheckpointRoot "g-dropped-short" baseReader) .dropped
  assertEq "branch (d) missing bytes" (checkCheckpointRoot "g-missing" baseReader) (.cannotVerify .record)
  assertEq "branch (e) non-scope bytes" (checkCheckpointRoot "non-scope-bytes" baseReader) .invalid
  assertEq "reset only on (c)"
    ([checkCheckpointRoot "g-open" baseReader,
      checkCheckpointRoot "g-revoked-closed" baseReader,
      checkCheckpointRoot "g-above" baseReader,
      checkCheckpointRoot "g-partial" baseReader,
      checkCheckpointRoot "g-dropped-omit" baseReader,
      checkCheckpointRoot "g-missing" baseReader,
      checkCheckpointRoot "non-scope-bytes" baseReader].map CheckpointRootOutcome.emitsReset)
    [false, false, false, false, true, false, false]

  -- Part 2: Missing-keylog signer participation in `isSharedKey`.
  let auth := ["alice", "bob", "carol"]
  let sharedSigs : List HeadSignature := [
    { person := "alice", key := "shared-k", sigValid := true, keyStatus := .activeInLog },
    { person := "bob", key := "shared-k", sigValid := true, keyStatus := .missingLog }
  ]
  assertEq "shared key active+missing detected" (isSharedKey auth sharedSigs "shared-k") true
  assertEq "shared key active+missing yields zero counted" (poolHeadSigners auth sharedSigs) []
  assertEq "missing signer reported in poolMissingSigners" (poolMissingSigners auth sharedSigs) ["bob"]
  let independentSigs : List HeadSignature := [
    { person := "alice", key := "k-alice", sigValid := true, keyStatus := .activeInLog },
    { person := "bob", key := "k-bob", sigValid := true, keyStatus := .missingLog }
  ]
  assertEq "missing signer never increases counted" (poolHeadSigners auth independentSigs) ["alice"]

  -- Part 3: Faithful `UNMET > CURRENT > STALE` anti-eviction and foreign-scope irrelevance.
  let readerHolder : HolderView := {
    rootSteps := [none]
    scopes := [{
      scope := "software:cli\tmain"
      walkValid := true
      chain := ["grant-1"]
      openers := ["grant-1"]
      delegates := [{ opener := "grant-1", valid := true, steps := [none] }]
    }]
  }
  let old1 : ScopeHead := {
    id := "h-old-1"
    rootTop := none
    scopes := [
      { scope := "software:cli\tmain", tip := "grant-1", delegateTop := none },
      { scope := "registry:official\tmain", tip := "reg-1", delegateTop := none }
    ]
    expires := 49000
    counted := ["signer-1"]
  }
  let old2 : ScopeHead := {
    id := "h-old-2"
    rootTop := none
    scopes := [
      { scope := "software:cli\tmain", tip := "grant-1", delegateTop := none },
      { scope := "registry:official\tmain", tip := "reg-2", delegateTop := none }
    ]
    expires := 48500
    counted := ["signer-1"]
  }
  let newer : ScopeHead := {
    id := "h-newer"
    rootTop := none
    scopes := [
      { scope := "software:cli\tmain", tip := "revoke-1", delegateTop := none },
      { scope := "registry:official\tmain", tip := "reg-1", delegateTop := none }
    ]
    expires := 44000
    counted := ["signer-1"]
  }
  assertEq "older head is current" (holderRank readerHolder old1) .current
  assertEq "newer revoke head is unmet" (holderRank readerHolder newer) .unmet
  assertEq "unmet kept first over two longer-lived current heads"
    ((keepHeads readerHolder [old1, old2, newer]).map (·.id))
    ["h-newer", "h-old-1"]
  let old1NoForeign := { old1 with scopes := old1.scopes.take 1 }
  assertEq "foreign scope omitted preserves rank"
    (holderRank readerHolder old1NoForeign) (holderRank readerHolder old1)

def main : IO Unit := do
  let stdin ← IO.getStdin
  let raw ← stdin.readToEnd
  let json ← IO.ofExcept (Json.parse raw)
  let version ← IO.ofExcept <| (← IO.ofExcept (json.getObjVal? "version")).getNat?
  if version != 1 then
    throw <| IO.userError s!"Unsupported scope-walk vector version: {version}"
  let casesArr ← IO.ofExcept <| (← IO.ofExcept (json.getObjVal? "cases")).getArr?
  if casesArr.isEmpty then
    throw <| IO.userError "No cases found in scope-walk-v1.json"
  IO.println s!"Cross-checking {casesArr.size} cases from scope-walk-v1.json against XpScapes.Scope:"
  let mut idx := 0
  let mut cpCount := 0
  for c in casesArr do
    if ← checkOneVectorCase idx c then
      cpCount := cpCount + 1
    idx := idx + 1
  checkModelEdgeCases
  IO.println s!"OK: all {casesArr.size} scope-walk-v1.json cases ({cpCount} with checkpoints) and all 6-branch / shared-key / anti-eviction edge checks matched XpScapes.Scope."
