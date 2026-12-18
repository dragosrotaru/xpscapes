# A change of owners: the contract

This page is the contract for each program that reads or writes a change of the owners of a project: a second implementation of the protocol, the node, the companion app and the site. It gives the records, the checks in their order, the walk, the three rules about key logs, approvals and choices, and the test vectors. The guide for a person is [Change the owners](../../tooling/cli.md#change-the-owners).

The code is the reference:

- [`rotation.ts`](../../../packages/protocol/src/modules/release/_domain/rotation.ts) (`@xpscapes/protocol/rotation`): the records, the slot, `checkRotation`, `checkResolve`, `followPolicy`, `staleCheckpoint`, `releaseFields`, `approvedBy`.
- [`keylog.ts`](../../../packages/protocol/src/modules/identity/_domain/keylog.ts) (`@xpscapes/protocol/keylog`): the anchors of a key log entry, `anchoredAt`, `anchorItems`, `mergeLogs`.
- [`policy.ts`](../../../packages/protocol/src/modules/release/_domain/policy.ts) (`@xpscapes/protocol/policy`): `policyStep`, `policyOrder`, and `policyProblem` (the one canonical form of a policy).
- [`release.ts`](../../../packages/protocol/src/modules/release/_domain/release.ts) (`@xpscapes/protocol/release`): `verifyRelease` with `steps`, and `firstSteps`.
- [`proof.ts`](../../../packages/scape-core/src/modules/package/_domain/proof.ts) (`@xpscapes/scape-core/proof`): the trust file, `openRelease`, `keptChains`, `readTrust`, `mergeTrust`, `acceptedTrust`.

Each function is pure. Use these functions. Do not write a second walk.

Status: the protocol package, scape-core and the creator tool implement this contract. [The node](#the-node) is the contract of a node; its last part lists what the owners routes of the node of this repository do not do yet.

## Words

| Word          | Meaning                                                                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| owner         | A person in the policy of a version.                                                                                                                           |
| change        | A record `policy-rotate`: the next policy of one branch, from one version to the next.                                                                         |
| join          | The signature of a new owner over the change, with a device of each key type.                                                                                  |
| approve       | An owner of the policy before adds an ANCHOR of the record ID and its slot to an entry of their key log. Only the rotation (recovery) key signs such an entry. |
| resolve       | A record `policy-resolve`: it decides one version of one branch. It keeps one change, or drops changes.                                                        |
| drop          | A resolve excludes a change. The change then counts for no reader that holds the resolve and finds it valid.                                                   |
| follow        | The person of a reader chooses one of two valid changes or resolves of one version.                                                                            |
| step          | One policy of the walk: `{ version, policy, rotation, cut, warnings }`. The first step has `rotation: null` and `cut: null`.                                    |
| cut           | `{ effectiveAfter, from }`: the last release under the policy before, and the sequence of the first release under the next policy.                             |
| trusted copy  | A copy of a key log that no program and no node can change for this reader.                                                                                    |
| offered copy  | A copy of a key log from an owners file, a node answer, or a trust file that a node serves.                                                                     |
| offered record | A change or resolve record from an owners file, a node answer or a program. A reader takes it only when it decodes for its project and branch; the walk checks it. |

Forms: `STMT` is `stmt1:` and 64 hex digits, `POLICY` is `policy1:` and 64 hex digits, `PERSON` is `keylog1:` and 64 hex digits, `SLOT` is `slot1:` and 64 hex digits. A name is 1 to 512 characters with no control character. Sorted means strictly ascending by UTF-8 bytes, so each item is there one time. Each record is canonical csexp1 (`encodeRecord`, `decodeRecord`). An ID is `recordId('stmt1', bytes)` of the whole record.

## Records

### The anchor in a key log entry

An entry can have the field `anchors`: 1 to 64 items `{ id: STMT, slot: SLOT }`, each with exactly these two keys, sorted by `id`. An entry without anchors has 9 keys; an entry with anchors has 10. `[]` is refused. Each form error gives `The entry does not have the fields of a key log entry.`

`verifyLog` also refuses:

- an anchor in the first entry: `The first entry cannot anchor a record. Only a rotation key can.`
- one ID in two entries: `The key log anchors one record twice.`

Only the revealed rotation key signs an entry after the first one, so a thief of a device cannot approve. A device removal never changes an anchor. The creator tool writes an entry that only approves: it copies `devices` and `suites` from the entry before it, names the same `next` (or the keys of `--recovery`) and has `retain: []`.

### The change record `policy-rotate`

At most 65,536 bytes (`MAX_ROTATION_BYTES`). Exactly 12 keys:

| Field              | Rule                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `v`                | `1`                                                                                                                                                    |
| `kind`             | `'policy-rotate'`                                                                                                                                      |
| `project`          | a name                                                                                                                                                 |
| `branch`           | a name: the ONE branch of the change                                                                                                                   |
| `effectiveAfter`   | STMT or `null`: the last release of the branch under the policy before                                                                                 |
| `from`             | a safe integer >= 0: the sequence of the first release under `next`. `effectiveAfter` is `null` if and only if `from` is 0.                            |
| `chain`            | POLICY: the ID of the first policy                                                                                                                     |
| `version`          | 2 to 65,536                                                                                                                                            |
| `previousRotation` | STMT or `null`: the change before. `null` if and only if `version` is 2.                                                                               |
| `previousPolicy`   | POLICY: the policy before. It equals `chain` if and only if `version` is 2.                                                                            |
| `next`             | the content of the next policy, with no `id`. `policyProblem(next)` gives nothing, `next.version` is `version` and `next.chain` is `chain`.            |
| `joins`            | 0 to 64 items `{ person: PERSON, keylog: PERSON, key, signature }`, each with exactly these 4 keys, sorted by `person`, then `key`. `key` is a `.pub` line and `signature` is an armored SSHSIG, each at most 32,768 characters. Each join of one person names one `keylog` (head). |

The join bytes are the record with `joins: []`. A new owner signs them with SSHSIG, namespace `xpscapes-policy-rotate@1` (`ROTATION_NAMESPACE`), application `ssh:xpscapes`, with presence and verification. The record with `joins: []` is the proposal. A change is for ONE branch: a project with several branches makes one change for each branch, and one approving entry can anchor each of them.

Decode refusals: `The change of owners is too large.`, `The record does not have the fields of a change of owners.`, `The next policy is not valid. <reason>`.

### The resolve record `policy-resolve`

At most 65,536 bytes. No signature: the owners approve it with anchors. Exactly 9 keys: `v` (1), `kind` (`'policy-resolve'`), `project`, `branch`, `chain`, `version` (>= 2, the version that it decides), `previousPolicy` (the policy before that version), `keep` (STMT or `null`) and `drop` (1 to 16 STMT, sorted, never `keep`).

The EXCLUDED changes: with `keep`, the IDs of `drop` and each other held change of `version` after `previousPolicy`; with `keep: null`, the IDs of `drop`.

Decode refusals: `The resolve record is too large.`, `The record does not have the fields of a resolve record.`

### The owners file

One record for each file, in the Scape folder: `releases/owners-v<version>-<12 hex>.json` for a change (12 hex digits of the ID of the proposal, so the name stays when joins come), `releases/owners-v<version>-resolve-<12 hex>.json` for a resolve. Name pattern: `^owners-v[0-9]+(-resolve)?-[0-9a-f]{12}\.json$`. The same form is the body of the node route.

```json
{ "record": "<base64 of the record>", "logs": [[{ "bytes": "<base64>", "signatures": ["..."] }]] }
```

Exactly 2 keys. `record` is at most 87,384 characters. `logs` holds at most 32 key logs, one for each person, each with at most 128 entries and at most 16 signatures for each entry. The file is at most 2 MiB. Its logs are OFFERED copies. 32 logs are enough: a policy has at most 16 owners, so the owners before and the owners after one change are at most 32 persons.

### The trust file

`{ project, branch, policy, logs, changes, follow, checkpoint? }`. One form for scape-core and the creator tool.

| Field        | Rule                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy`     | The FIRST policy of the branch, with no `version`. Else `The trust file must hold the first policy of the project.`                                          |
| `logs`       | At most 64 key logs of any persons, one for each person. Each one is TRUSTED. A caller with offered copies merges them first (`mergeTrust`). Else `The list logs of the trust file holds more than 64 key logs.` or `Unexpected or duplicate key log.` |
| `changes`    | Required: at most 64 base64 records (the changes and resolves of the branch), each at most 87,384 characters. `[]` when the owners never changed. Else `The list changes of the trust file holds more than 64 records.` or `A record of the list changes is not a base64 text of at most 87384 characters.` |
| `follow`     | Required: at most 16 STMT, sorted. The choices of the person of the reader. `[]` when there is none. Else `The list follow is not valid. It holds at most 16 statement IDs, sorted.` |
| `checkpoint` | Optional: exactly `{ id: STMT, sequence, rotation: STMT or null }`. `rotation` is the change that made the policy of the accepted release. Else `Invalid checkpoint.` |

A trust text is at most 2 MiB. The limit of 64 logs comes first: about 20 changes with 3 new owners each, or about 60 changes with 1 new owner each.

Other texts of scape-core, the same for each reader:

- a field is missing or unknown: `The trust file must have the fields project, branch, policy, logs, changes and follow. It can have checkpoint.`
- a text that is not JSON: `The trust file is not valid JSON.` or `The proof file is not valid JSON.` The text never holds an excerpt of the file.
- bad base64: `The list logs of the trust file holds a key log that is not base64.` or `The proof file holds bytes that are not base64.`
- a text above 2 MiB: `The verification file is too large.`

### The checkpoint of a reader

A reader stores the last accepted release of a branch with 8 fields: `id`, `sequence`, `manifest`, `updatedAt`, `project`, `branch`, `policy` and `rotation`. `policy` is the ID of the policy of the step whose `rotation` the file names. A reader refuses a file where these two disagree.

## The slot

`slotOf(record)` is `slot1:` and the SHA-256 hex of `encodeRecord({ kind, project, branch, version, after })`: the kind, the project, the ONE branch, the version and the record before. For a change, `after` is `previousRotation` (the change before). For a resolve, `after` is `previousPolicy`. An anchor item counts for a record only when its `slot` is `slotOf(record)`. So each reader sees from one key log alone which approval an owner gave first for one place of one branch. A change for another branch has another slot, so it never touches an approval for this branch.

## The checks in order

`Need` is `{ kind: 'keylog', person, after? }`, `{ kind: 'change', version }` or `{ kind: 'record', id }`. Each answer is `valid`, `invalid` (a forged or wrong record), `cannot-verify` (the reader lacks evidence, with `need`) or, for the walk, `conflict`. Form checks come before evidence checks. The reason texts are exact; the code holds each one.

### `policyStep(before, next)`

Each `invalid`, the first hit wins:

1. `before.requireAttested` and not `next.requireAttested`: `The change turns off requireAttested. A change can never turn it off.`
2. The same for `requireSourceTree`.
3. `before.forbidGuardians` absent and `next.forbidGuardians === false`: `The change allows guardians. A change can never allow them again.`
4. The same owners, threshold, `requiredSuites` and flags: `The change does not change the policy.`

A policy is canonical: `policyProblem` refuses owners or suites that are not sorted and `requiredSuites: []`. Warnings: `The number of owners who must sign a release goes down from <a> to <b>.` and, for each suite that goes, `The policy no longer needs a signature of the type <s>.`

### `checkRotation(bytes, { project, branch, before, logs, changes, resolves })`

| #   | Check                                                                                                                                | Answer                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | decode                                                                                                                               | `invalid`, the decode texts                                                                                                               |
| 2   | another project                                                                                                                      | `invalid` `The change of owners is for another project.`                                                                                  |
| 3   | another branch                                                                                                                       | `invalid` `The change of owners is not for this branch.`                                                                                  |
| 4   | `chain` is not the chain of `before`                                                                                                 | `invalid` `The change of owners is for another chain of policies.`                                                                        |
| 5   | `version`, `previousPolicy` or `previousRotation` does not follow `before`                                                           | `invalid` `The change of owners does not come after the policy that this reader holds.`                                                   |
| 6   | `policyStep`                                                                                                                         | `invalid`, its texts                                                                                                                      |
| 7   | a join of a person who is not a new owner                                                                                            | `invalid` `The change has a signature of a person who is not a new owner.`                                                                |
| 7b  | a new owner with no join                                                                                                             | `invalid` `The new owner <p> did not join the change.`                                                                                    |
| 8   | no key log of a new owner                                                                                                            | `cannot-verify` `The reader does not have the key log of the new owner <p>.`                                                              |
| 9   | the head that the joins name is not in that log                                                                                      | `cannot-verify` `A join names a head of the key log of <p> that this reader does not have.`                                               |
| 10  | for each suite of the head and of `next.requiredSuites`: one join with a device of that type AT the named head and a valid signature | else `invalid` `The new owner <p> did not sign the change with a device for each suite.`                                                  |
| 11  | the owners of `before` whose anchor COUNTS reach the threshold                                                                       | else `cannot-verify` `<c> of <t> owners of the policy before approved the change in their key logs.` and the needs (see [the second approval](#the-second-approval-of-an-owner-rule-l2)) |

Checks 8 to 10 run for each new owner, in the order of their IDs. The first `invalid` answer wins over `cannot-verify`; else the answer is `cannot-verify` with the needs of all. A signature that this reader cannot check gives `cannot-verify` with the reason of the SSHSIG check. A join is checked only against the head that it names. When all checks pass, the answer is `valid` with the next step: `{ version, policy: { id: policyId(next), ...next }, rotation: <ID>, cut, warnings }`.

The text of check 11 gets ` The reader needs newer key logs of: <IDs>.` when an owner has no anchor of the change, with a `need` keylog for each of them. For each owner whose approval does not count, it gets ` <ID> approved another change for version <v> first: <other>. That approval counts, not this one.`

#### The second approval of an owner (rule L2)

An owner `o` approves a change `X` with an anchor item `{ id: X, slot: slotOf(X) }` in entry `k` of the key log of `o`. An item with another slot is no approval of `X`. The approval COUNTS when the log of `o` has no item with the slot of `X` and another ID in an entry `j <= k`. So the first anchor of an owner in a slot counts, and two items with one slot in one entry make neither count. The one exception: the earlier item names a change `W`, a resolve record `R` drops `W`, `o` anchored `R` with the slot of `R` in an entry `m` with `j < m <= k`, and each of these is true:

1. The reader holds `R`, and `R` is for the place of `X`: `R.version` is `before.version + 1` and `R.previousPolicy` is `before.policy.id`.
2. `checkResolve` finds `R` valid when it applies this rule WITHOUT the exception (one level, no recursion).
3. The reader holds each change of the `drop` of `R`, and for each of them the owners of its `next` approved `R` with the slot of `R` at the threshold of that `next`, valid or not.

Rule 3 keeps the answer stable: more records or key logs never end an excuse, and a hidden or junk record that `R` drops never gets one. The rule reads only the log of `o` and the held records, so a rival that the reader does not hold changes nothing. `<other>` in the text of check 11 is the item of the lowest entry, then the lowest ID. The needs of such an owner: each resolve record that `o` anchored with the resolve slot of this version between the two items and that the reader lacks, and for a held one that drops `<other>` and is valid without the exception, what rule 3 lacks (records and key logs).

For a person: after you approve a change, your approval of another change for that version counts only after a resolve record drops the first change and the owners before and the owners after the first change approve that resolve record, each at their threshold.

### `checkResolve(bytes, { project, branch, before, changes, resolves, logs })`

1. Decode.
2. Another project, branch or chain: `invalid` `The resolve record is for another project or branch.` A `version` or `previousPolicy` that does not follow `before`: `invalid` `The resolve record does not come after the policy that this reader holds.`
3. `keep` set and not held: `cannot-verify` `The reader does not have the change <id> that the resolve record keeps.`
4. The anchors of the resolve ID reach the threshold of each group: (a) the owners of `before`; (b) with `keep`, the owners of the kept `next`; (c) always, the owners of the `next` of each EXCLUDED change that the reader holds and that `checkRotation` finds `valid`. Short: `cannot-verify` `<c> of <t> owners of <the policy before | the kept policy | the policy of change <id>> approved the resolve record.`, with ` The reader needs newer key logs of: <IDs>.` when an owner has no anchor. No rule L2 for a resolve: two valid resolves that disagree are a conflict of the walk.
5. `valid` `{ id, version, keep, drop: <the EXCLUDED IDs> }`.

So removed owners cannot drop a change that is in force: they can only make a rival. A resolve is valid only for the step of the reader (step 2), also when it excuses an approval (rule L2).

### `followPolicy({ first, records, logs, project, branch, follow, trustFollow?, checkpoint? })`: the walk

The answer is `valid { steps, pending, candidates }`, `conflict { version, ids, reason }`, `cannot-verify { reason, need, reset? }` or `invalid { reason }`.

1. Check the first policy and each input. Each fault is `invalid`, never a crash and never `valid`, with these texts in this order:
   - a first policy with a `version`: `The walk starts at the first policy of the project.`
   - a first policy that `policyProblem` refuses: `The first policy is not valid. <reason>`
   - a first policy whose `id` is not the ID of its content: `The first policy does not have the ID of its content.`
   - `follow` not in the form of the trust file: `The list follow is not valid.`; the same for `trustFollow`: `The list follow of the trust file is not valid.`
   - a checkpoint that is not exactly `{ id: STMT, sequence: safe integer >= 0, rotation: STMT or null }`: `The checkpoint of the reader is not valid.`
   - a `logs` map whose key is not the person of its log, or a log that is not in the form of a state of `verifyLog`: `The key logs of the reader are not a map of each person to their key log.`
   - records that are not a list: `The records of the reader are not a list.`
   - a project or branch that is not a name in the form NFC: `The project or the branch of the reader is not a name in the form NFC.`
2. More than 256 records (`MAX_RECORDS`, junk included): `cannot-verify` `The reader got more than 256 records of changes of owners. This is the limit. Remove the owners files that do not belong.` Else ignore each record that does not decode and each record of another project or branch. Junk never stops a reader.
3. More than 64 records remain: `cannot-verify` `The reader got more than 64 changes of owners for branch <b>. This is the limit. Remove the owners files that do not belong.`
4. Start with the first step. For each next version `v`:
   1. Check each resolve of version `v` after the policy of the step. The valid ones give `drop` and `keep`. Two different keeps, a kept ID in `drop`, or a dropped change that has a valid change after it (CONTESTED) make rivals: the valid resolves and the CONTESTED changes. When exactly one rival is in `follow`, use it: a chosen resolve alone, or for a chosen contested change the valid resolves that do not drop it, and add the `follow` warning of 4.5 to the step. Else `conflict` `Resolve records decide version <v> in different ways, or drop a change after which another change comes: <IDs>. No record can end this conflict. Choose one: xpscapes owners follow <id>.`
   2. The candidates are the changes of version `v` that no valid resolve drops.
   3. Check each candidate with `checkRotation`. A valid change whose `from` is below the `from` of the step, or equal with another `effectiveAfter`, does not count: the walk skips it.
   4. No valid candidate: the walk ends. The needs go to `pending`, and each `cannot-verify` candidate goes to `candidates`.
   5. Two or more valid candidates: when exactly one is in `follow`, take it and add to its step the warning `<n> changes of owners have version <v>: <IDs>. You follow <id> because you chose it.` (`because your trust file chooses it.` when `<id>` is in `trustFollow`). Else `conflict` `<n> changes of owners have version <v> for branch <b>: <IDs>. Choose the one you accept: xpscapes owners follow <id>. If the owners of both changes agree, one resolve record can also decide. Do not trust a release under either change until then.`
   6. One valid candidate: add its step. At most 64 steps after the first.
5. A checkpoint whose `rotation` is not the rotation of a step: go back from it along `previousRotation` through the held changes to the first change `C` whose `previousRotation` is the rotation of a step. A link that the reader does not hold: `cannot-verify` `The change of owners of the last accepted release is not on the chain that you hold. Give the changes of owners from the first policy.` with `need` record. Else `cannot-verify` with `reset` and one of these texts:
   - `A resolve record drops the change of owners <id> that you accepted.`
   - `You accepted a release under the change of owners <id>, but you chose to follow <f>.`
   - `The change of owners <id> that you accepted no longer counts here.`

   Each text ends with ` Releases after release <E> are not valid. Run xpscapes verify --reset to go back to release <E>.` `reset` is `{ id: effectiveAfter, sequence: from - 1, rotation: <previousRotation of C> }` of the lower of the cut of `C` and the cut of the step at the version of `C`; it is `null` when that cut starts at release 0, and then `<E>` is `none`.
6. A rival that comes after the reader walked on gives `conflict` until the person chooses. A choice that is not a rival does nothing. A later valid resolve decides before a choice.

### `verifyRelease(bytes, signatures, { steps, logs, checkpoint?, expected?, later?, pending?, candidates?, records? })`

`steps` is the walk; `steps[0]` is the first policy. `pending` and `candidates` come from the walk, and `records` are the records that the walk read (rows 11b and 14 read them for their texts). `later` here is one chain in order, the next release first: `openRelease` finds the chains. The answer gains `policy`, `rotation`, `warnings` and `need`. Signatures are checked over the raw bytes before the record is read, with one exception in row 4.

| #   | Check                                                                                       | Answer                                                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | size, at most 64 signatures, at most 65 steps, each policy, the checkpoint form with `rotation` | `invalid` `The release record is too large.`, `The release has too many signatures.`, `The steps of the walk are not a walk from the first policy.`, `The ownership policy is not valid.` or `The checkpoint of the reader is not valid.` |
| 2   | `steps` empty, or `steps[0]` has a `version`                                                | `invalid` `The steps of the walk must start at the first policy.` A later step that is not in the form that `followPolicy` gives: `invalid` `The steps of the walk are not a walk from the first policy.` |
| 3   | the signatures; an owner is an owner of ANY step                                            | as before                                                                                                                                                                                                                         |
| 4   | no good signature                                                                           | as before; but when a signature names a person with no log and the bytes decode as a release above the top version: `cannot-verify` (the text of row 8). This read only chooses between `invalid` and `cannot-verify`.         |
| 5   | decode, freshness, expected, `resolves`                                                     | as before                                                                                                                                                                                                                         |
| 6   | no step has the `rotation` of the checkpoint                                                | `cannot-verify` `The change of owners of the last accepted release is not on the chain that you hold. Give the changes of owners from the first policy.` with `need` record. The walk answers this case first (step 5), so the caller gives the answer of the walk. |
| 7   | `staleCheckpoint(steps, checkpoint)` gives an answer: the checkpoint is at or past the `from` of the step after its own step | `invalid` with the `reason` of that function, freshness `conflict`: `This reader accepted release <seq> under the policy before, but the owners changed the policy at release <from>. That release is not valid. Run xpscapes verify --reset to go back to release <effectiveAfter>.` |
| 8   | `policyVersion` (default 1) above the top version                                           | `cannot-verify` `The release is under version <rv> of the ownership policy. This reader knows the owners only up to version <top>. It needs the change of owners to version <top+1>, with the key logs that approve it.`       |
| 9   | `policyVersion` below the version of the step of the checkpoint                             | `invalid` `The release rolls back the ownership policy version.`, freshness `rollback`                                                                                                                                            |
| 10  | a release under version `rv` at or past the `from` of version `rv + 1`                     | `invalid` `The owners changed the ownership policy at release <from>. This release is under the policy before.` Also at first contact.                                                                                         |
| 11  | sequence below the `from` of its step                                                       | `invalid` `The release is under version <rv>, but that version starts at release <from>.`                                                                                                                                         |
| 11b | the step `T` of the release has a `follow` warning, and the release names in `policyRotation` a rival of that version that is not the pick, or claims as `policy` the `next` of such a rival (two rivals can make the same next policy: a release that claims the policy of `T` is under the pick) | `invalid` `This release is under the change <Y>. You follow <X> because you chose it. Run xpscapes owners status.` (`because your trust file chooses it.` for a pick of the trust file) |
| 12  | the first release of a step                                                                 | it must name the change (`policyRotation`) and come right after `effectiveAfter`: else `invalid` `The first release under version <rv> must name the change of owners <id>.` or `The first release under version <rv> must come right after release <effectiveAfter>.` |
| 13  | a later release names a change                                                              | `invalid` `Only the first release under a version names the change of owners.`                                                                                                                                                    |
| 14  | `release.policy` is not the policy of its step                                              | `invalid` `The release claims another ownership policy.` When a step up to `T` has a `follow` warning and `release.policy` is the `next` of a rival there that is not the pick, the text of row 11b. A record above 65,536 bytes is skipped before its hash. |
| 15  | source tree, count, `later`, attested                                                       | as before, with the policy of the step of the release                                                                                                                                                                             |
| 16  | verified                                                                                    | `policy`, `rotation`, the warnings of the steps after the checkpoint, the `follow` warning of each step; and when a candidate of the next version starts at or before this release, the warning `A change of owners may start at or before this release. Get the newest key logs of the owners before you trust it.` and `need`. It does not refuse. |

### `staleCheckpoint(steps, checkpoint)`: the one rule of row 7

The checkpoint is on step `c` (the step with its `rotation`), and its `sequence` is at or past the `from` of step `c + 1`. The answer is `{ reason, reset }`: `reason` is the text of row 7, and `reset` is `{ id: effectiveAfter, sequence: from - 1, rotation: <the rotation of step c> }` of the cut of step `c + 1`. `reset` is `null` when that cut starts at release 0; the text then names release `none`. The function gives nothing for no checkpoint, for a checkpoint that is on no step (step 5 of the walk answers it) and for a checkpoint before the next cut. `verifyRelease` row 7, `readTrust` (`stale`) and the creator tool use this one function. A pick with `follow` can make a trust whose walk is valid and whose checkpoint is stale.

### `mergeLogs(trusted, offered)`: rule L1

The caller verifies each copy first. `compareLogs(offered, trusted)` gives `same`, `ahead`, `behind`, `conflict` or `other-person`. The answer is `{ logs, forked }` and does not depend on the order of the offered copies.

| Trusted copy | Offered copies                                      | Answer                                                                                                     |
| ------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| yes          | each one `same`, `behind` or `other-person`         | keep the trusted copy                                                                                      |
| yes          | some `ahead`, on one chain                          | take the longest                                                                                           |
| yes          | one `conflict`                                      | ignore it, keep the trusted copy (or a longer offered copy that continues it); a `forked` text with `kept: true` |
| yes          | two `ahead` copies that differ from entry `n`       | keep entries 0 to `n - 1`; a `forked` text with `kept: true`                                               |
| no           | one copy, or copies on one chain                    | take the longest                                                                                           |
| no           | two copies that differ                              | the person has NO log here: `cannot-verify` wherever it counts; a `forked` text with `kept: false`        |

### `releaseFields(steps, last)`

The fields of the next release on the top step `T`. `last` is the last accepted release `{ id, sequence, rotation }` or `null`. The answer has `policy` (the ID of the policy of `T`) and `policyVersion` from version 2. When `last.rotation` is the rotation of `T`, there is no `policyRotation`. When the next sequence is the `from` of `T` and `last` is its `effectiveAfter`, `policyRotation` is the rotation of `T`. Else it throws `The change of owners starts after release <E>, but the last accepted release is <C>. Make a resolve record that drops the change, then propose it again.`

## The reader of scape-core

### `openRelease(data, proof, trust, pin?, { later?, chosenHere? })`

1. Read the proof `{ bytes, signatures }` (at most 64 signatures) and the trust file. Each log of the trust file is TRUSTED, so `openRelease` does not merge: a caller with offered logs or records calls `mergeTrust` first.
2. Check the limits of `later` before any work (below).
3. Walk with `followPolicy` from the first policy over `changes`, with `follow`, the checkpoint of the trust, and as `trustFollow` each ID of `follow` that is not in `chosenHere`. An answer that is not `valid` throws `<status> — <reason>`.
4. Check the release with `verifyRelease`, with the steps, `pending`, `candidates` and the records of the trust. When `later` is given and a later entry of the log of a signer removed the key of a signature, each chain of `keptChains` is one check, in the order of `keptChains`: the first `verified` check gives the answer, else the first check. Else, or with no chain, the plain check alone.
5. An answer that is not `verified` throws `<status> — <reason>`. The freshness answers `rollback`, `conflict`, `fork` and `jump` and a `pin` that differs also throw. The answer of `openRelease` holds `policy`, `rotation`, `warnings`, `steps` (from the first policy to the step of the release) and `need`.

`later` holds the proof texts of later releases of the branch in ANY order. `keptChains(release, texts, kept)` reads them: `kept` is each `retain` item of each entry of the trusted logs. It walks back from each kept release by `previous` to this release, so a side chain in the list cannot hide the chain of a kept release, and the answer does not depend on the order of the texts. A text that is not a proof of a later release of the same project and branch is ignored. The limits, checked before any work, each with a plain text:

| Limit                          | Text                                                                              |
| ------------------------------ | --------------------------------------------------------------------------------- |
| not a list                     | `The proofs of the later releases are not a list.`                                |
| at most 1,024 texts            | `Give at most 1024 proofs of later releases. This list holds <n>.`                |
| at most 2 MiB for one text     | `A proof of a later release is larger than 2 MiB.`                                |
| at most 32 MiB for all texts   | `The proofs of the later releases are larger than 32 MiB together.`               |
| at most 16 chains              | `The proofs of the later releases hold more than 16 chains to a kept release.`    |

`chosenHere` holds the IDs of `follow` that the person of this computer chose: the creator tool gives the IDs of `follow.json`, a page gives none. The warning of each other pick of the trust says `because your trust file chooses it.`; an ID in both says `because you chose it.`

### `mergeTrust(trust, offered)` and `readTrust(trust, { first?, offered?, chosenHere? })`

The key logs and the records of the trust are TRUSTED: they are its own content. `offered.logs` (`{ log, source }`, `log` in the JSON form of one log of a trust file) and `offered.changes` (`{ record, source }`, `record` in base64) are OFFERED: from a node, a file or a program. Offered material can never stop a reader. Only the trust's own content can break a limit of a trust file.

The limits before any work are plain refusals, because the caller chose that input:

- `offered` is not an object: `The offered logs and changes are not an object.`
- `offered.logs` is not a list: `The offered key logs are not a list.` More than 128 copies: `The list of offered key logs holds more than 128 copies.`
- `offered.changes` is not a list: `The offered changes of owners are not a list.` More than 256 records: `The list of offered changes of owners holds more than 256 records.` One record above 87,384 characters: `An offered change of owners is larger than 87384 characters.`

The work:

1. Key logs. Each offered copy in the right form is checked with `verifyLog` in a fixed order: the copies of the persons of the trust first, then the other persons by their ID, a longer copy first. One copy from two sources is checked one time. At most 2,048 entries of offered copies are checked in one call (`MAX_OFFERED_ENTRIES`): a copy past that bound is ignored. Then `mergeLogs` (L1) with the logs of the trust as the trusted copies.
2. Records. An offered record goes on only when it decodes as a change or a resolve for the project and the branch of the trust, and the trust does not hold it (by ID). Each other one is ignored: junk, another project or branch, a copy.
3. Priority. Offered material is taken by groups, each group in the order of the IDs, up to 64 records, 64 key logs and 2 MiB of JSON text. An item that does not fit is left out, and the next one is tried.
   1. Each longer copy of a trusted log that `mergeLogs` takes. It adds no log.
   2. Each offered record on the path: a log of an owner on the path anchors it (an owner of the first policy, or of the `next` of a change of the trust or of a record of this group), or a resolve of the trust or of this group names it in `drop` or `keep`. Then each other offered record that a merged log anchors or that a held or offered resolve names.
   3. The log of each new person who is an owner of the first policy, or of the `next` of a change of the trust or of a record that group 2 took.
   4. Each other offered record of the branch.
   5. Each other new log.
4. The rest is counted, never refused: `changesAdded` (the offered records that the trust took), `changesIgnored` (each other offered record, junk included) and `logsIgnored` (each offered copy that is not in the form, that `verifyLog` refuses, that is past the bound of entries, or whose person did not fit). A copy that differs from a trusted copy is in `forked`.

`mergeTrust` answers `{ trust, forked, changesAdded, changesIgnored, logsIgnored }`. `trust` is the trust file text with the logs and records that it took: a reader that accepts a release under it trusts them from then on.

`readTrust` gives the walk of a trust as data, with no release. It merges `offered` first, as `mergeTrust` does. It throws only for a trust that does not have the form, for a breach of the limits of `offered` before work, and for a first policy that is not `first`: `The trust file starts at the first policy <id>. You expect the first policy <first>.` The answer holds `walk`; `changes`, a view of the change of each step; `rivals`, each rival at a conflict, or with a valid walk each rival of a pick (`chosen` for the pick); `forked`; the three counts; `stale`, the answer of `staleCheckpoint` for a valid walk, else `null`; and `trust`, the merged trust text. Each view of a change or a resolve has `sources`: `trust` for a record of the trust itself, and the source of each offered copy of the record, sorted, each one time. In a source, each control character and each direction mark becomes `?`, and a source has at most 300 characters (then `…`).

## The three rules in plain words

- **L1, the copy that you trust.** A reader keeps the copy of each key log that it trusts. It takes an offered copy only when that copy continues the trusted copy. A copy that differs is ignored, and the reader shows a warning. With no trusted copy and two copies that differ, the person has no key log at this reader.
- **L2, the first approval counts.** The first anchor of an owner in a slot counts, read from the key log of that owner alone. A second anchor in the same slot never counts, also when the reader does not hold the first record. Two anchors with one slot in one entry: neither counts. The one exception: a resolve that drops the first record, which that owner approved between the two anchors, which is for the same place and valid without the exception, and for which the reader holds each dropped change and the owners of the `next` of each dropped change approved the resolve at their threshold, valid or not. So an owner can stop only their own approval from counting, and each reader with that copy of the log gives the same answer. See [the second approval](#the-second-approval-of-an-owner-rule-l2).
- **L3, the person chooses.** Two valid changes (or resolves) of one version stop each reader at `conflict`. A resolve that the owners of both changes approve decides for each reader. Else the person of each reader, or the operator of a node, chooses one with `follow`. No program and no node chooses by itself.

## Test vectors

- [`policy-rotation-v1.json`](../../../packages/protocol/test-vectors/policy-rotation-v1.json) holds the key logs, records and first policies of each case, and for each case the input of a reader (`trusted`, `offered`, `records`, `follow`, `checkpoint`) and the answers of `mergeLogs`, `followPolicy` and, in some cases, `checkRotation` or `checkResolve`. Entries and records are csexp1 in hex. The cases cover L1, L2, L3, refusals of the change and the resolve, the first policy checks and the limit of 64 records. [`rotation-vectors.test.ts`](../../../packages/protocol/src/modules/release/_domain/rotation-vectors.test.ts) reads it.
- [`release-policy-v1.json`](../../../packages/protocol/test-vectors/release-policy-v1.json) holds the reader walks (`readers.steps`) and cases for rows 2 and 6 to 14 of `verifyRelease`, row 11b included (`policyVersions`).

Make the files again with their tools, never by hand. Run from the root, then format the file with oxfmt:

```sh
node apps/player/tools/policy-rotation-vectors.ts
node apps/player/tools/release-policy-vectors.ts
```

[`policy-rotation-vectors.ts`](../../../apps/player/tools/policy-rotation-vectors.ts) makes new keys on each run. It checks each answer against the outcome of the specification before it writes. So the bytes of the file change on each run, and its tests still hold. A second implementation reads the file and must give the same answers.

## What a reader stores, and what it never does

A reader stores:

- the first policy of each branch, for ever;
- each change and resolve of the branch that decodes, also a rival, as evidence;
- the trusted copy of each key log: for the creator tool, the own key log, the contacts, `logs.json` of the branch and the logs of a trust file, in this order; for the node and the companion app, the copy that it stored first, moved forward by each copy that continues it. The creator tool puts the trusted log of a person whom only an offered record names into the trust while the trust holds fewer than 64 logs and stays within 2 MiB; else it offers that copy;
- the checkpoint with `rotation`, and the choices of its person in `follow`. The creator tool keeps them in `releases/<project>/<branch>/follow.json` of the private folder; the companion app must use the same file.

A reader never:

- takes a policy with a `version` as the first policy, or a `version` in `xpscapes.json`;
- writes its own walk, or accepts a release without `followPolicy` and `verifyRelease`;
- replaces a trusted copy with an offered copy that does not continue it. Only a person or an operator does that, after a check of the head on a channel that they trust;
- writes `follow` by itself, or takes `follow` from an owners file, a node or a trust file that a node serves;
- moves a checkpoint back by itself. Only the person (`verify --reset`) or the operator of a node does that;
- trusts a field of a record before the check of its signatures or approvals.

## The node

The contract:

- `POST /api/v1/repos` and a branch add refuse a policy with a `version`: `A new repository starts with the first policy of a project.` An owner of the TOP step of the root branch approves a branch add.
- `POST /api/v1/repos/:name/owners` takes an owners file of one branch, under the lock of the releases:
  1. A record that the node holds already gets 200, before each other check.
  2. The node verifies the logs of the body and merges them with `mergeLogs` (its stored copy is trusted). It keeps an ignored copy as evidence and never serves it in `logs`.
  3. It walks from the first policy of the branch over the stored records and the new one, with its own `follow` and no checkpoint. `invalid` gives 403 `{ status, reason }`. `cannot-verify` gives 422 `{ status, reason, need }`.
  4. It stores a record that decodes for the project and the branch (201) only when the record is one of these:
     - a step of the walk. A change on the path gives 409 `A release came after the release that the change names. Propose the change again.` only when the node holds a release at `from` that does not name it, or a release at `from - 1` that is not `effectiveAfter`;
     - a valid rival of a conflict: the node stores and serves the conflict;
     - a candidate at the version after the top step whose approval needs only newer key logs, only when at least one owner of its policy before approved it: an anchor with its ID and its slot that counts, in a key log that the node holds or that the request gives. A proposal with no approval goes by Git or another channel, not through a node;
     - a resolve record that an owner of its policy before anchored in a key log that the node holds or that the request gives, when that owner is also an owner of the step in force on the node;
     - a change that a stored resolve record, or a resolve record of the same request, names in `drop` or `keep`, valid or not: a reader counts a second approval of an owner only when it holds the change that the resolve record drops.

     Each other record gets 422 with the reason. So a stranger cannot fill the 64 records of a branch. A limit: one hostile owner of the step in force can still store 64 records with one key log entry (4 resolve records that each drop 16 records).
  5. It refuses a record after which the answer of `GET /owners` would be larger than 2 MiB or hold more than 64 records or 64 key logs: 422 `The changes of owners of this branch do not fit a trust file.`
  6. It keys the stored records by the project ID and the branch ID of the record, not by a Git ref or by the repository name alone.
- `GET /api/v1/repos/:name/owners?branch=<b>` gives `{ changes, logs, forked }`: each stored record of that branch, the logs of each person on the path, and `forked: [{ person, at }]`. The answer is at most 2 MiB of JSON text with at most 64 records and 64 key logs, also when the node serves it: a key log of a person on the path can grow after the node stored a record. Then the node gives each record, leaves out the key logs that do not fit, and names their persons in the field `logsLeftOut`. A reader takes these logs as offered. The creator tool reads at most 2 MiB of this answer.
- A client sends the owners files of each version in the order of the versions, and in one version: the resolve records, then the changes that they drop, then the change of the path.
- `/meta`: `policyId` stays the ID of the first policy. For each branch, `current: { policy, version, rotation, follow }` holds the applied policy, its version and the change that made it, and at a conflict the last step before it and `conflict: { version, ids }`.
- The operator actions of the admin tool of the node, each one in the log of the node: `follow` for a branch, with the rules of `owners follow`, which no route and no rule of the node sets; the replacement of the stored log of a person with a stored evidence copy, with the head check of `contact add --replace`; the move of the index back after row 7 or a `reset` of the walk.
- A release: `followPolicy` and `verifyRelease` with the stored records and logs and the checkpoint of the last index entry. The index entry gains `policy` and `rotation`. `cannot-verify` gives 422 with `need`. `conflict` gives 409 `{ status, version, ids, reason }` `The node's operator must choose one change of owners.` At row 7 or a `reset` of the walk, the node gives 422 until the operator moves the index back.
- The trust file of a release: `{ project, branch, policy: <first>, logs: <each person on the path>, changes: <the records of the branch>, follow: [] }`. The choice of the node is in `/meta`, never in a trust file.
- The Git access of the owners uses the owners of the top step. Federation sends the owners files of a peer first, one POST for each record with the key logs that this record needs (its approvers and its new owners), in the order of the client above, then the releases in order.

The owners routes of the node of this repository (`apps/node/src/modules/owners/`) do not do this yet:

- They answer 200 for a held record only after the walk and the checks. For a change on the path they answer 409 when the node holds any release at `from`, also the release that names the change, and for a change that starts at release 0 when the branch has any release.
- They store a change only when it is a step of the walk or a rival of a conflict. A candidate and a dropped change that is not valid get 403 or 422.
- They store a resolve record only when `checkResolve` finds it valid against the step before it. They do not check that the owner who anchored it is an owner of the step in force.
- They key the stored records by the repository name and the branch ID, not by the project ID.
- They refuse a 65th record of a branch with 422, but they do not check the bound of 2 MiB and 64 key logs at `POST /owners`, and `GET /owners` has no bound and no `logsLeftOut`.
- For `/meta` they give `current: null` at a conflict, with `conflict: { version, ids, reason }`, not the last step before it.

The companion app gets `changes` from `GET /owners`, stores the 8 fields of the checkpoint, uses `releaseFields` to publish, and shares `follow.json` with the creator tool. The site passes the trust form to `openRelease` with `follow` only from the trust file of the visitor, and takes the logs of a node as offered.

## Limits

The numbers, as the code has them:

| What                                                         | Limit                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| entries of one key log (`MAX_LOG_ENTRIES`)                   | 128                                                    |
| anchor items in one entry (`MAX_ANCHORS`)                    | 64                                                     |
| signatures of one entry (trust file, owners file)            | 16                                                     |
| owners of one policy, required suites of one policy          | 16, 4                                                  |
| one change, one resolve record (`MAX_ROTATION_BYTES`)        | 65,536 bytes each                                      |
| joins of one change; the key and the signature of one join   | 64; 32,768 characters each                             |
| version of a policy in a change                              | 2 to 65,536                                            |
| `drop` of one resolve record                                 | 1 to 16 IDs                                            |
| `follow` (`MAX_FOLLOW`)                                      | 16 IDs                                                 |
| records that a walk reads, junk included (`MAX_RECORDS`)     | 256                                                    |
| changes and resolves of one branch after the junk (`MAX_CHANGES`) | 64                                                |
| steps of a walk                                              | 65: the first policy and 64 changes                    |
| one release record; signatures of one release                | 65,536 bytes; 64                                       |
| signatures of one proof file (`openRelease`)                 | 64                                                     |
| one owners file: the file, `record`, `logs`                  | 2 MiB, 87,384 characters, 32 key logs                  |
| one trust file: the text, `logs`, `changes`, one record      | 2 MiB, 64 key logs, 64 records, 87,384 characters      |
| offered to `mergeTrust` and `readTrust`: records, copies, one record | 256, 128, 87,384 characters                    |
| entries of offered copies checked in one call (`MAX_OFFERED_ENTRIES`) | 2,048                                         |
| one source text in an answer of `readTrust`                  | 300 characters                                         |
| `later` of `openRelease`: texts, one text, all texts, chains | 1,024, 2 MiB, 32 MiB, 16                               |
| `mergeLogs`: trusted copies, offered copies                  | 4,096 each                                             |
| answer of `GET /owners`                                      | 2 MiB, 64 records, 64 key logs                         |

What the rules cannot do:

- A reader at first contact trusts the first copy of a key log that it sees, and the first policy that it gets.
- A reader that does not hold a change accepts releases under the policy before until it gets the change. Then row 7 or the walk asks it to go back.
- A thief of the CURRENT recovery key of an owner is that owner for each reader that sees the thief first.
- In 1 of n, a removed owner who did not approve a change can make a rival later. Each reader then stops until its person chooses.
- A forged high `policyVersion` gives `cannot-verify`, never `verified`.
