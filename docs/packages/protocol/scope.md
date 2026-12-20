# Scopes: the records and their forms

This page is the contract for each program that reads or writes the records of a scope: a second implementation of the protocol, the node, the companion app and the site. It gives the records, the form rules of each record in their order, the exact refusal texts, the root file, the slot, the heads that a holder keeps, the needs, the limits and the test vectors. This page does not describe the rows of the walk of a scope or of the check of a release under a scope yet. The shared cases of the walk and the check test them.

The code is the reference:

- [`scope-records.ts`](../../../packages/protocol/src/modules/release/_domain/scope-records.ts) (`@xpscapes/protocol/scope`): the types, `ROOT_BOOTSTRAP`, `decodeBootstrapHex`, `loadBootstrapHex`, `decodeGrant`, `decodeRevoke`, `decodeHead`, `loadBootstrap`, the encoders, `scopeSlot`, `readerOf`, `needKey`, `SCOPE_LIMITS` and `HEAD_NAMESPACE`.
- [`scope-walk.ts`](../../../packages/protocol/src/modules/release/_domain/scope-walk.ts) (`@xpscapes/protocol/scope`): the walk of a scope, `followScope`.
- [`scope-heads.ts`](../../../packages/protocol/src/modules/release/_domain/scope-heads.ts) (`@xpscapes/protocol/scope`): the count, the rank and the keep of the heads.
- [`scope-check.ts`](../../../packages/protocol/src/modules/release/_domain/scope-check.ts) (`@xpscapes/protocol/scope`): the check of a release under a scope, `verifyScoped`.
- [`scope.ts`](../../../packages/protocol/src/modules/release/_domain/scope.ts) (`@xpscapes/protocol/scope`): `roleOf`, the checkpoint and its guard, `folderName`, `parseScopeTime` and `effectiveRegistryDeadline`. It also gives each name of `scope-records.ts`, `scope-walk.ts`, `scope-heads.ts` and `scope-check.ts`.
- [`scope-proof.ts`](../../../packages/scape-core/src/modules/package/_domain/scope-proof.ts) and [`proof.ts`](../../../packages/scape-core/src/modules/package/_domain/proof.ts) (`@xpscapes/scape-core/proof`): `openScoped`, `checkScoped`, `openRelease`, `readEvidence`, `evidenceToJson`, `mergeOffer`, `trustFromRoot`, `officialRegistryTrust` and `acceptedTrust`.
- [A change of owners](policy-change.md): the key log, the anchors, the first policy and the walk of owners. This page uses them.

Each function is pure: no clock, no I/O.

## What a scope is

A scope is one place (a project and a branch) whose project has a role: `software:<name>` or `registry:<name>`. The owners of one root place give the scope to a delegate with a grant: the delegate is the first policy of the team that signs the releases of the scope. The root owners approve each grant and each revoke with an anchor in their key logs, as they approve a change of owners. A revoke or a later grant ends a segment of the releases, and a head, which the head signers of the root sign, tells a reader which records are current. Each app builds in one root file, which pins the root place and its first policy.

## Words and forms

| Word | Meaning |
| --- | --- |
| root | The first policy of one root place, and the walk of owners from it. |
| root place | The project and the branch of the root. Its project has no role prefix. |
| scope | A place whose project is a role project. |
| grant | A record `scope-grant`. |
| revoke | A record `scope-revoke`. |
| delegate | The first policy that a grant names. |
| chain | The grants and revokes of one scope under one root. |
| head | A record `scope-head`, with its signature items in a head file. |
| root file | A record `RootBootstrap`: the root place, its first policy and the first key log entries. |

Forms:

- `STMT` is `stmt1:` and 64 lower-case hex digits. `POLICY` is `policy1:` and 64 lower-case hex digits. `PERSON` is `keylog1:` and 64 lower-case hex digits. `SLOT` is `slot1:` and 64 lower-case hex digits.
- A name is 1 to 512 characters (UTF-16 code units) with no control character (U+0000 to U+001F and U+007F to U+009F). It is the name rule of a release.
- A role project is `software:<name>` or `registry:<name>`, where the name has 1 to 64 characters of `a-z`, `0-9`, `.`, `_` and `-`, and the first is `a-z` or `0-9` (`roleOf`).
- Sorted means strictly ascending by UTF-8 bytes. So each item is in the list one time.
- A time is exactly `YYYY-MM-DDTHH:MM:SSZ` and a real UTC date and time. A time is never normalized: `2027-02-30T00:00:00Z`, `24:00:00` and a second 60 are not times.
- "Exactly these keys" means: each key is there, and no other key is there. This applies at each level of a record.
- Each record is canonical csexp1 (`encodeRecord`, `decodeRecord`). An ID is `recordId('stmt1', bytes)`: `stmt1:` and the hex SHA-256 of the UTF-8 text `xpscapes:stmt1`, one zero byte, and the record bytes.

## The reader of a project

`readerOf(project)` gives one of three answers:

| Answer | Project |
| --- | --- |
| `scope` | A role project (`roleOf` gives a role). |
| `bad` | The prefix `software:` or `registry:` with a name that is not valid, for example `software:Cli`. Also a value that is not a text. |
| `plain` | Each other project. |

The prefix alone decides the reader. A project with the answer `bad` never goes to the plain reader of owners.

## The grant `scope-grant`

A grant has exactly 11 keys:

| Key | Form |
| --- | --- |
| `v` | `1` |
| `kind` | `'scope-grant'` |
| `root` | Exactly `{ project, branch, chain }`: two names and a `POLICY`, the ID of the first policy of the root. The project has no role prefix (`readerOf` gives `plain`). |
| `rootVersion` | A whole number from 1 to 65,536: the version of the root whose owners approve the grant. |
| `project` | A role project. |
| `branch` | A name. |
| `previous` | A `STMT`, the record before on the chain, or `null` for the first record. |
| `validThrough` | `null`, or exactly `{ project, branch, sequence, id }`: the last kept release of the segment before. `project` and `branch` are those of the grant, `sequence` is a whole number of 0 or more, and `id` is a `STMT`. |
| `delegate` | The content of a first policy with no `version`, no `chain` and no `headSigners`. The content has no `id`. It passes `policyProblem`, the one check of a policy. |
| `rotation` | `null`, or exactly `{ minThreshold, allowedOwners }`: 1 to 16 sorted `PERSON`, and `minThreshold` a whole number from 1 to their number. The delegate lies inside the bounds: each owner of the delegate is an allowed owner, and the threshold of the delegate is `minThreshold` or more. |
| `expires` | A time. |

### The form rules of a grant, in order

`decodeGrant(bytes)` reads the bytes and throws the text of the FIRST group that fails. A reader gives the same text when a record breaks two rules.

| Group | Rules | Text |
| --- | --- | --- |
| 1, the fields | The value is bytes. The bytes are at most 65,536. The bytes are canonical csexp1. The record is a map with exactly the 11 keys. `v` is 1. `kind` is `scope-grant`. `root` has exactly 3 keys: two names and a `POLICY`. `branch` is a name. | `The record does not have the fields of a grant.` |
| 2, the role | The project of `root` has no role prefix (`readerOf` gives `plain`). `project` is a role project. | `A grant is for a software: or registry: project, from a root outside those names.` |
| 3, the previous record and the root version | `rootVersion` is a whole number from 1 to 65,536. `previous` is `null` or a `STMT`. | `The previous record or the root version is not valid.` |
| 4, `validThrough` | Each rule of `validThrough` in the table above, its key set included. | `validThrough must name a release of the same project and branch.` |
| 5, the delegate | `delegate` is a map. It has no key `version`, `chain` or `headSigners`. `policyProblem` finds no problem. | `The delegate is not a first policy, or it names head signers.` |
| 6, the bounds | Each rule of `rotation` in the table above, its key set and the delegate inside the bounds included. | `The bounds of the delegate are not valid.` |
| 7, the end date | `expires` is a time. | `The end date is not a time in the form YYYY-MM-DDTHH:MM:SSZ.` |

No grant can have more than 65,536 bytes and a good form, because each list and each name of it has a limit. The size check is a bound on the work: a reader checks the size before it decodes the bytes.

## The revoke `scope-revoke`

A revoke has exactly 8 keys: `v` (`1`), `kind` (`'scope-revoke'`), `root`, `rootVersion`, `project`, `branch`, `previous` and `validThrough`. Each key has the form of the same key of a grant, with one difference: `previous` is a `STMT` and never `null`. `validThrough: null` keeps no release of the segment that the revoke ends. A revoke has no time.

`decodeRevoke(bytes)` throws the text of the first group that fails:

| Group | Rules | Text |
| --- | --- | --- |
| 1, the fields and the role | The rules of group 1 of a grant with the 8 keys and the kind `scope-revoke`, and the rules of group 2 of a grant. | `The record does not have the fields of a revoke.` |
| 2, the previous record and the root version | `rootVersion` is a whole number from 1 to 65,536. `previous` is a `STMT`. | `The previous record or the root version is not valid.` |
| 3, `validThrough` | As group 4 of a grant. | `validThrough must name a release of the same project and branch.` |

A revoke has no text of its own for the role: the role text names a grant. So a revoke with a project that is not a role project gets the text of the fields.

## The slot of a grant or a revoke

`scopeSlot(record)` is `slot1:` and the hex SHA-256 of the canonical bytes of this map:

```
{ kind: 'scope', root: { project, branch, chain }, rootVersion, project, branch, after: previous }
```

A grant and a revoke use the same kind `scope`. So a grant and a revoke with the same root, root version, place and `previous` are rivals at one position of the chain. A root owner approves a record with an anchor `{ id, slot }` in an entry of their key log. The first anchor of an owner in a slot counts, as for a change of owners ([the second approval](policy-change.md#the-second-approval-of-an-owner-rule-l2)).

## The head `scope-head` and its file

A head has exactly 7 keys:

| Key | Form |
| --- | --- |
| `v` | `1` |
| `kind` | `'scope-head'` |
| `root` | Exactly `{ project, branch, chain }`, as in a grant. The project has no role prefix. |
| `rootTop` | `null` or a `STMT`: the change of owners of the top step of the root walk of the signer. `null` is version 1. |
| `scopes` | 1 to 64 items of exactly `{ project, branch, tip, delegateTop }`: a role project, a name, a `STMT` (the newest record of the chain) and `null` or a `STMT` (the top of the walk of the delegate of the segment of `tip`). The items are strictly ascending by `project`, then by `branch`, as UTF-8 bytes. |
| `expires` | A time. |
| `signers` | 1 to 16 sorted `PERSON`: the head signers who sign this head. |

A head file is exactly `{ bytes, signatures }`. `bytes` are the record bytes. `signatures` holds 1 to 16 items of exactly `{ person, key, signature }`, three texts. The person of each item is in `signers`. The key of each item is in its one form: the `.pub` line with no comment that `keyLine` gives. Each signature text has at most 32,768 characters. The SSHSIG namespace of a head is `xpscapes-scope-head@1` (`HEAD_NAMESPACE`).

### The form rules of a head, in order

`decodeHead(file)` checks the form only. It verifies no signature, and it does not compare `root` with a pin. It throws the text of the first step that fails:

| Step | Rules | Text |
| --- | --- | --- |
| 1, the file | The file has exactly `bytes` and `signatures`. `signatures` is a list of 1 to 16 items. Each item has exactly `person`, `key` and `signature`, and each is a text. Each signature has at most 32,768 characters. | `The record does not have the fields of a head.` |
| 2, the record | The bytes are at most 65,536 and canonical. The record has exactly the 7 keys. `v` is 1. `kind` is `scope-head`. `root` has its form and no role prefix. `rootTop` is `null` or a `STMT`. `expires` is a time. `signers` holds 1 to 16 sorted `PERSON`. | `The record does not have the fields of a head.` |
| 3, the items | The person of each item is in `signers`. The key of each item is in its one form. | `The record does not have the fields of a head.` |
| 4, the scopes | Each rule of `scopes` in the table above. | `The scopes of the head are not valid.` |

The form allows these files: a signer with no item; two items of one person (two devices); two copies of the same item; items in any order; a signature text in any form, up to 32,768 characters. The walk decides which items count. A signature that is not in the one form never counts there.

A head with an end date that is not a time gets the text of a head, not the text of the end date of a grant.

## The heads that count and the heads that a holder keeps

`scope-heads.ts` holds one set of functions for each holder of heads: a node, a reader, the creator tool and the companion app. So each holder decides in the same way. The functions are pure. A time comes in as an argument.

### The pool

Files with the same head bytes are copies of one head. `poolHeads(files, root)` drops each file that is not a head in exact form, and each head of another root. Then it pools the signature items of the copies of one head: each distinct item (the same person, key and signature text) one time. The limit of 16 items is the limit of one file. A pool can have more items.

### The count

`countedSigners(head, signatures, logs, headSigners)` counts the pool as one list. `headSigners` are the head signers of the TOP step of the root walk of the holder. With no head signers, nothing counts.

1. An item takes part when its person is a head signer of that step and is in `signers` of the head.
2. With the key log of the person, the item is good when its key is a device of the NEWEST entry of the log, and its signature is good. A later removal of the device voids the item.
3. With no key log of the person, the item takes part with its key when its signature is good under that key. The person is in `missing`. It never counts.
4. One device key, one person: a key with items for two or more persons (rules 2 and 3) counts for none of them.
5. A person counts when one good item has a key that counts. The SET of the head is the sorted persons who count.
6. For each counted person, the holder keeps ONE item: the item with the smallest key text, then the smallest signature text, as UTF-8 bytes. The kept items are in ascending order of the person.

A head is not a human act: a head signer can be an always-on computer. So a signature of a hardware key counts for a head with or without its touch flag and its PIN flag. The namespace, the key and the signature still decide. A signature of a release still needs both flags.

A head counts at a holder when its set reaches the threshold of the head signers, and `now < expires ≤ now + 30 days + 15 minutes` (`headLive`).

### The owners of a delegate

A head signer who is an owner of the delegate of a scope, or an allowed owner in the bounds of its live grant, does not count for that scope (`delegateTeam`, `coversScope`). Only the check of that scope uses this rule. It decides only if the head COVERS the scope. It does not change the count, the set, the rank or the keep of a head.

### The rank

`headRank(holder)` gives the rank of a head at a holder. A holder FOLLOWS a set of scopes. A reader (the creator tool, the companion app, the site) follows the one scope that it reads. A node follows every scope of the root. The holder gives its walks: the steps of the root walk, the walk of each scope that it follows, and the raw walk of owners of the delegate of each segment. `holderOf(input, places)` builds them: a reader gives its one scope as `places`, a node gives every place that its heads list (`headPlaces`). The root part comes first:

1. `rootTop` is not on the root walk (`null` is version 1, always on it): UNMET (2).
2. `rootTop` is on the walk below the top: STALE (0). The holder does not read the scopes of the head.
3. `rootTop` is the top: the listed scopes that the holder follows decide. Such a scope is unmet when its walk is not valid, when `tip` is not on the chain, when the raw walk of the delegate of the segment of `tip` is not valid (also when `delegateTop` is `null`), or when `delegateTop` is not a step of that raw walk. One unmet scope makes the head UNMET. Else the head is CURRENT (1) when each of these scopes names the chain tip and the top of the raw walk of its delegate. Else it is STALE.

A listed scope that the holder does not follow plays no part. The reason: a reader of one scope holds no records of the other scopes. If their items counted, each head of a root with two scopes would be unmet at each reader. Then the later end would decide, and two old heads with a long life would push out a newer head that names a revoke. So the rank at a reader reads the same parts of a head as the last live row of its check: the root part and the item of its scope. A scope that the head does not list plays no part. A head that lists fewer scopes, or none of the scopes that the holder follows, can be current.

A node follows each scope that its heads list. When it holds no record of a listed scope, its walk of that scope has no chain: the `tip` of the item is not on the chain, so the head is unmet.

### The keep

`holdHeads(files, holder, logs, now)` keeps the heads that count now, in the order of service:

1. Heads with the same set form one set. Inside a set the order is: the rank (unmet, current, stale), then the later `expires`, then the smaller ID. Each set keeps its first 2 heads.
2. The sets are in the order of their first head, with the same three keys.
3. Round one takes the first head of each set. Round two takes the second head of each set, in the same order of the sets. The holder stops at 16 heads.

Each kept file holds the kept items of its head.

### An offer

`takeOfferedHeads` first drops each offered file that is not a head of the root in exact form. If more than 16 heads remain, it refuses the whole offer: `The offer of <source> is over a limit. It is ignored.` The holder then keeps what it held. Else the holder keeps its heads and the offered heads together, by `holdHeads`.

### The head post of a node

`nodeTakeHead` decides a post to a node after the node took the records of the post and merged its logs. It pools the posted items with the stored copy of the same bytes. A head with no stored copy must count by itself. The node checked the signature of each stored item when it stored it. So it checks only the posted items that are not in its store: at most 16 signature checks for a post. The key of a stored item must still be a device of the newest entry of the log. The answers, in this order:

| Result | Status | When |
| --- | --- | --- |
| `form` | 400 | The head is not in exact form. |
| `root` | 422 | The head is of another root. |
| `short` | 403 | The pool does not reach the threshold of the head signers of the top step. |
| `time` | 422 | The head ended, or ends more than 30 days and 15 minutes after the time of the node. |
| `unmet` | 422 | The walks of the node do not meet the head. |
| `taken` | 200 | The node took the head. `kept` tells if the store keeps it. |

After a taken post the store is `holdHeads` of the stored heads and the post. So the node counts each stored head again with the logs of now, and it keeps only the kept items. A refused post does not change the store.

## The root file `RootBootstrap`

The root file is one canonical record of exactly 5 keys: `{ v: 1, project, branch, first, logs }`. Each app builds in the same bytes.

| Key | Form |
| --- | --- |
| `v` | `1` |
| `project`, `branch` | The root place: two names. The project has no role prefix. |
| `first` | The full content of the first policy of the root: no `id`, no `version`, no `chain`. It names `headSigners`. It passes `policyProblem`. |
| `logs` | At most 32 items of exactly `{ bytes, signatures }`: the first entry of the key log of each owner and of each head signer of `first`, one item for each person. `bytes` is the standard base64 text (with padding) of the entry bytes, in its one form. `signatures` is the list of the signature texts of the entry, each in the one form of a signature (`signatureForm`). The signature texts of an item are strictly ascending by their UTF-8 bytes, so each text is there one time and one root has one byte string. The items are strictly ascending by the person ID of their entry. |

No field names the chain. The chain of the root is `policyId(first)`.

`loadBootstrap(bytes)` throws the text of the first group that fails:

| Group | Rules | Text |
| --- | --- | --- |
| 1, the fields | The bytes are canonical. The record has exactly the 5 keys. `v` is 1. `project` and `branch` are names. `first` is a map with no key `version` or `chain`, and `policyProblem` finds no problem (so also no `id`). | `The root file does not have the fields v, project, branch, first and logs, or first is not a first policy.` |
| 2, the role | The project has no role prefix (`readerOf` gives `plain`). | `A grant is for a software: or registry: project, from a root outside those names.` |
| 3, the head signers | `first` names `headSigners`. | `The first policy of the root must name head signers.` |
| 4, the logs | `logs` is a list of at most 32 items. Each item has exactly `bytes` and `signatures`. `bytes` is base64 in its one form (at most 87,384 characters). `signatures` is a list of at most 16 texts, each at most 32,768 characters and in the one form of a signature, strictly ascending by their UTF-8 bytes. The number of items is the number of owners plus the number of head signers. Each item is a valid key log of one entry (`verifyLog([entry])`). The person of item `i` is the person `i` of the sorted list of the owners and the head signers. | `The root file must hold the first entry of the key log of each owner and each head signer, once each, sorted.` |

The checks of group 4 run in this order: the limit of 32, the form of each item, the number of items, then `verifyLog` of each item. So a file over a limit costs no signature check. A key log entry that this computer cannot verify (a key type with no support here) also gets the text of group 4.

The answer is `{ pin: { project, branch, first }, logs }`. `first` is the policy with its ID (`readOwnerPolicy`). `logs` holds the verified state of each key log, in the order of the file. A program merges later entries with `mergeLogs`, as for each other key log.

## Needs

A walk of a scope can need two more things than the walk of owners:

| Need | Meaning |
| --- | --- |
| `{ kind: 'head', root }` | A head of this root. |
| `{ kind: 'grant', root, project, branch, after }` | The grant of this scope after the chain tip `after` (`null` on an empty chain). |

`root` is `{ project, branch, chain }` of the pin. A need says what to fetch with no other context.

`needKey(need)` gives the key of a need. A list of needs holds each key one time and is sorted by the UTF-8 bytes of the key. The key is the kind, then each field in this order, each after one TAB character (U+0009). An absent field and `null` give the empty text.

| Kind | Fields in the key |
| --- | --- |
| `keylog` | `person`, `after` |
| `change` | `version` (decimal) |
| `record` | `id` |
| `head` | `root.project`, `root.branch`, `root.chain` |
| `grant` | `root.project`, `root.branch`, `root.chain`, `project`, `branch`, `after` |

No field can hold a TAB, so two needs with the same key are the same need. For the kinds `keylog`, `change` and `record` this order is the order of the walk of owners.

## Limits

`SCOPE_LIMITS` holds the limits of the scopes. This page uses these ones:

| Limit | Value | Where |
| --- | --- | --- |
| `recordBytes` | 65,536 | The bytes of one grant, revoke or head. |
| `rootVersionMax` | 65,536 | The highest `rootVersion`. |
| `headScopes` | 64 | Items of `scopes` of one head. |
| `headSignatures` | 16 | Items of one head file, and `signers` of one head. |
| `signatureChars` | 32,768 | Characters of one signature text. |
| `rootLogs` | 32 | Items of `logs` of one root file. |

The other values of `SCOPE_LIMITS` are for the walk and the check of a release: `records` 64, `headsRead` 64, `headsOffered` 16, `headsPerSet` 2, `headsPerRoot` 16, `carry` 64, `carryPath` 64, `later` 1,024, `held` 1,025, `headLifeMs` 30 days, `headLifeToolMs` 29 days, `grantLifeMs` 400 days, `grantLifeToolMs` 399 days, `skewMs` 15 minutes, `evidenceBytes` 2 MiB and `postRecords` 256.

Two of these limits are about the other releases of a place:

- `later` (1,024) is the greatest distance in release numbers between a cut and a release or a checkpoint that a walk follows down from the cut.
- `held` (1,025) is the greatest number of other release records that one check takes: 1,024 for the distance, and one more for a reset (the release at the height of the checkpoint).

An agent can never sign a grant, a revoke or a head: the three kinds are in `NEVER_FOR_AGENTS`.

## Test vectors

[`scope-v1.json`](../../../packages/protocol/test-vectors/scope-v1.json) holds four lists of record forms: `grants`, `revokes`, `heads` and `bootstraps`. Its tool is [`scope-vectors.ts`](../../../apps/player/tools/scope-vectors.ts) with [`scope-record-rows.ts`](../../../apps/player/tools/scope-record-rows.ts). The keys come from fixed seed texts, so two runs give the same file. [`scope-records.test.ts`](../../../packages/protocol/src/modules/release/_domain/scope-records.test.ts) reads the lists.

Each row has these keys, in this order:

| List | Keys of a refused row | More keys of a good row |
| --- | --- | --- |
| `grants`, `revokes` | `name`, `bytes`, `refusal` | `id`, `slot` |
| `heads` | `name`, `bytes`, `signatures`, `refusal` | `id` |
| `bootstraps` | `name`, `bytes`, `refusal` | `chain` |

- `bytes` is the hex of the record bytes.
- `signatures` is the list of the items of the head file, as the file holds them. A refused row can hold an item that is not in the form of an item, for example a number as a signature.
- `refusal` is the exact text of the refusal, or `null` when the form is good.
- `id` is the `STMT` of the bytes. `slot` is `scopeSlot` of the record. `chain` is the policy ID of `first`.

How a reader runs a row:

1. Decode `bytes` from hex.
2. Give the bytes to the decoder of the list: `decodeGrant`, `decodeRevoke`, `decodeHead({ bytes, signatures })` or `loadBootstrap`.
3. When the decoder refuses, compare its text with `refusal`. When it gives an answer, `refusal` must be `null`.
4. For a good row, compare `id`, `slot` or `chain`. Also encode the decoded record again: the bytes must be the same.

The lists hold good forms (the smallest, the largest and each optional part) and one refused row for each way that a form can be wrong. Rows whose name ends in "first" have two faults and show which text comes first. In `grants`, `revokes` and `heads`, two rows show the size limit: a record of 65,536 bytes gets the text of its other fault, and the same fault in 65,537 bytes gets the text of the fields. A row tests the form only: whether the signatures of a head count is a matter of the walk.

## The shared cases of the walk and the check

[`scope-walk-v1.json`](../../../packages/protocol/test-vectors/scope-walk-v1.json) holds cases of the walk of a scope (`followScope`) and of the check of a release under it (`verifyScoped`). Each case gives what one reader holds, with real records, real key logs and real signatures, and three answers: the walk, the heads that a holder keeps, and the check. Each reader of scopes runs each case and compares each answer.

Each case is defined one time, in [`scope.cases.ts`](../../../packages/protocol/src/modules/release/_domain/scope.cases.ts) (`@xpscapes/protocol/scope/cases`). A case has a name, the rule that it checks, a function that builds the world with the kit of tests, and the assertions of the rule. Two programs run the same list: the test of the rules ([`scope.cases.test.ts`](../../../packages/protocol/src/modules/release/_domain/scope.cases.test.ts)) and the tool [`scope-walk-vectors.ts`](../../../apps/player/tools/scope-walk-vectors.ts), which writes the file. So a case of the file and the test of its rule cannot drift apart. More cases come in more files (`scope.cases.<part>.ts`, one writer for each file), and `SCOPE_CASES` adds their lists.

The tool checks each answer with the assertions of its case before it writes the file. Each key comes from a fixed seed text, each time comes from a day number, and an Ed25519 signature has no random part. So two runs give the same bytes. Run it from the root: `node apps/player/tools/scope-walk-vectors.ts`. With `test`, it makes the file again in memory and compares it with the file on disk. [`scope-walk-vectors.test.ts`](../../../packages/protocol/src/modules/release/_domain/scope-walk-vectors.test.ts) is the reference run: it uses only the bytes of the file and the public functions of the package, in the steps below.

### The form of the file

The file has exactly 4 keys: `version` (`1`), `about` (the steps of a run in plain words), `people` and `cases`.

`people` holds each copy of a key log one time. The key of a copy is its label: its person, one space, and the ID of its newest entry. So two copies of one log have two labels, and one copy has the same label in each case. A copy is `{ person, entries }`, and each entry is `{ bytes, signatures }`: the hex of the entry bytes and its signature texts. The entries start at the first entry.

Each case has these keys:

| Key | Form |
| --- | --- |
| `name` | A plain sentence that says the rule. Each name is in the list one time. |
| `about` | The rule that the case checks. When the answer is a need, it names the item whose fetch ends it. |
| `pin` | The hex of the bytes of the root file, or `null`: a build of the program with no root. |
| `project`, `branch` | The scope that the reader reads. |
| `logs` | The labels of the copies of key logs that the reader holds, in order. |
| `records` | The hex of each record that the reader holds, in order: grants, revokes, changes of owners, resolves and junk. |
| `heads` | The head files that the reader holds, in order: `{ bytes, signatures }`, with the bytes in hex. |
| `follow` | The list `follow` of the reader. |
| `release` | The release that the reader checks: `{ record, signatures }`, with the record in hex. |
| `held` | The hex of the other releases that the reader holds, in any order. |
| `later` | The hex of an ordered chain of later releases, for the rule of a kept release. It is empty when there is none. |
| `checkpoint` | The checkpoint of the reader as the reader gives it: `null` or `{ id, sequence, rotation, segment }`. In a case of the form of a checkpoint it can be any other JSON value. |
| `now` | The time of the reader: `YYYY-MM-DDTHH:MM:SSZ`. |
| `expected` | What the reader expects of the release. Only a case that has it has this key. |
| `holder` | `"node"`, or no key. See below. |
| `walk` | The answer of the walk. |
| `keptHeads` | The head files that the holder keeps after the walk, in the order of service: `{ bytes, signatures }`, with the kept items. |
| `check` | The answer of the check, exactly. |

`holder` tells which holder keeps the heads of `keptHeads`:

- No key `holder`: a reader of the scope of the case. It follows that one scope.
- `"holder": "node"`: a node. It follows each scope that the heads of the case list.

### How a reader runs a case

1. The pin. Decode the hex of `pin` and load it with `loadBootstrap`. The pin of the walk is its `{ project, branch, first }`. Do not add the logs of the root file. With `pin: null` the pin of the walk is `null`.
2. The logs. For each label of `logs`, in that order, take the copy `people[label]`. Verify its entries as one key log with `verifyLog`. Merge the verified copies with `mergeLogs` and no trusted copy. The reader holds these logs and no other.
3. The walk. Call `followScope({ pin, records, heads, logs, project, branch, follow })`. Give the bytes of `records` and the files of `heads` in the order of the file.
4. Compare the walk with `walk`. A valid walk gives `status`, `chain`, `kept` (the IDs in ascending order), `ended`, `dropped` and `pending`. `dropped` holds each record ID that a change of the root voided, with the ID of the last change that left the scope out. A walk that is not valid gives `status`, `code` and `reason`, and also `need` for `cannot-verify` and `ids` for `conflict`.
5. The kept heads. Find the places that the holder follows. A reader gives `[{ project, branch }]`. A node gives `headPlaces` of the heads of the root among `heads` (`poolHeads` with the root of the pin). Build the walks of the holder with `holderOf({ pin, records, logs, follow }, places)`. Then keep the heads with `holdHeads(heads, holder, logs, now)`. Compare the files, in order, with `keptHeads`. With `pin: null`, `keptHeads` is empty. The holder builds its own walks, so a case with a walk that is not valid has a list too.
6. The check. Call `verifyScoped(release.record, release.signatures, walk, { checkpoint, now, held, later })` with the walk of step 3. Give `checkpoint` as the value of the case, `now` as a time, and the bytes of `held` and `later` in the order of the file. Give `expected` only when the case has it.
7. Compare the whole answer with `check`. The answer has exactly the keys of its status. A verified answer has `status`, `freshness`, `checkpoint`, `usableUntil`, `policy` (the full policy object) and `warnings`. An invalid answer has `status`, `code` and `reason`, and `reset` only when the answer has one. A `cannot-verify` answer has `status`, `code`, `reason` and `need`, and `reset` and `expiry` only when the answer has them. A conflict has `status`, `code`, `reason` and `ids`. A `reset` that the answer does not have is absent, and a `reset` of `null` is `null`. Each time is a text `YYYY-MM-DDTHH:MM:SSZ`.

The `about` of the file also names the cases whose `cannot-verify` answer has a `reset`. Only the row of the walk of owners of the delegate can give such an answer.

## Open a release of a role project

`@xpscapes/scape-core/proof` opens and checks releases of role projects (`software:<name>` and `registry:<name>`). Every function is pure. Pass `now` as a `Date` argument. No function reads a clock or performs I/O.

### The built-in root file constant

`ROOT_BOOTSTRAP` in `@xpscapes/protocol/scope` holds the lower-case hex text of the canonical root file bytes, or `null` until the owner makes the real root. It is an immutable text so no caller can mutate shared bytes.

`decodeBootstrapHex(text)` decodes a non-empty lower-case hex text of even length into a fresh `Uint8Array` on every call. It throws `ROOT_BOOTSTRAP_HEX` (`The root file must be lower-case hexadecimal text of even length.`) for any other input. `loadBootstrapHex(text)` calls `decodeBootstrapHex` and then `loadBootstrap`.

### Order of `openScoped` and `checkScoped`

`openScoped(data, proofJSON, trustJSON, { now, later?, evidence?, bootstrap?, pin?, expected? })` returns `{ check, opened?, evidence? }`. It never throws for a verification answer. It throws `SCOPE_NOW_REQUIRED` only when `now` is missing or invalid.

`openScoped` runs these steps in order:

1. Load `bootstrap` with `loadBootstrapHex`. `bootstrap` defaults to `ROOT_BOOTSTRAP`. When `bootstrap` is `null`, the root pin is absent.
2. Read the optional `evidence` text when the caller gave that option. Measure its UTF-8 byte length before calling `JSON.parse`. Refuse any text over 2 MiB with `EVIDENCE_TOO_LARGE`. Then check the exact 9-key evidence form and the root pin. A refused evidence file does not stop the check. `openScoped` records the refusal text in `evidence.refused` and checks the held material alone. Omit the `evidence` option to omit `evidence` from the result.
3. Read `trustJSON` with `trustFromJson`. Measure its UTF-8 byte length (at most 2 MiB) before calling `JSON.parse`. Check the role of `trust.project` (`D-ROLE`). When the root pin is absent, return `cannot-verify` with `D-NO-ROOT` and an empty `need` list. Then check that `trust.root` matches the pinned root (`project`, `branch`, `chain`) and that `trust.policy` matches the root's first policy (`D-ROOT`).
4. Read `proofJSON` (at most 2 MiB UTF-8 bytes before `JSON.parse`) and the optional `later` proof texts (at most 1,025 texts, 2 MiB each, 32 MiB total).
5. Merge a valid evidence file once through `mergeOffer`. If `mergeOffer` refuses the offer, record the refusal in `evidence.refused` and keep the held material unchanged.
6. Run `followScope` on the merged records, heads, logs, and `follow` list.
7. Run `verifyScoped` with all held release bytes as `held`. When a signer's key was removed in a later log entry, select the ordered `later` chain with the same kept-chain rule as the plain reader (`keptChainsFromBytes`).
8. Include `opened` only when `check.status` is `verified` and `data` is a package byte array. Verify `pin` when given, unpack `data` against the signed manifest digest, and read public ideas. Bind `opened` privately to the exact `trustJSON`, checkpoint, `usableUntil`, and (when an evidence file was merged) the merged material trimmed to the trust file limits for `acceptedTrust`.

`checkScoped(...)` runs `openScoped(...)` and returns only `check` as plain `postMessage`-safe data.

### `openRelease` dispatch

For a plain project with `root: null`, `openRelease` keeps its plain signature and behavior.

For a role project (valid or malformed role prefix) or any trust file with a non-null `root`, `openRelease`, `readTrust`, and `mergeTrust` never fall back to the plain reader. `readTrust` and `mergeTrust` refuse a trust file with a non-null `root` or a role project prefix. `openRelease` checks the role (`D-ROLE`), checks `bootstrap` (default `ROOT_BOOTSTRAP`; `null` throws `cannot-verify — <D-NO-ROOT text>`), requires `options.now`, calls `openScoped`, and throws `<status> — <reason>` for every answer except `verified`.

### The evidence file

A portable evidence file is a UTF-8 JSON object of at most 2 MiB (2,097,152 UTF-8 bytes) with no leading byte-order mark. It holds exactly 9 keys:

| Key | Form |
| --- | --- |
| `v` | `1` |
| `kind` | `'xpscapes-scope-evidence'` |
| `root` | Exactly `{ project, branch, chain }` of a root place with no role prefix. |
| `project` | A role project. |
| `branch` | A branch name. |
| `records` | Base64 texts of scope records, owner changes, or resolves. |
| `heads` | Head objects `{ bytes, signatures }`, each with 1 to 16 signature items. |
| `logs` | Key logs in trust form: lists of signed entries `{ bytes, signatures }`. |
| `later` | Release proof objects `{ bytes, signatures }`, each with 0 to 64 signature items. |

`readEvidence(text, expectedRoot?)` checks the 2 MiB UTF-8 byte cap before `JSON.parse`, parses JSON, checks the exact 9-key form, and compares `root` with `expectedRoot` when given. Exact refusal texts:

- Over 2 MiB UTF-8 bytes: `The evidence file is larger than 2 MiB.`
- Invalid JSON or leading BOM: `The evidence file is not valid JSON.`
- Wrong keys or item form: `The evidence file must have the fields v, kind, root, project, branch, records, heads, logs and later.`
- Wrong root: `The evidence file is for the root <project> <branch> <chain>, not for the root that you pinned.`

`evidenceToJson(evidence)` writes the 9 keys in canonical order and checks the result with `readEvidence`.

### Merging an offer (`mergeOffer`)

`mergeOffer(held, offer, pin, now)` merges one offer (from a node, a fetch, or an evidence file) into `held` and returns `{ merged, refused }`. It runs these steps in order:

1. Check the 2 MiB UTF-8 byte cap before any decoding or `JSON.parse`. Decode raw bytes with `{ fatal: true, ignoreBOM: true }`.
2. Drop offered items that do not belong to this root as junk before counting limits. Drop scope records of another root or another scope. Drop owner changes and resolves that are neither of the root place and chain nor of the scope place. Drop heads that are not exact-form heads of this root.
3. Check the four offer limits: at most 256 records, 16 heads, 64 logs, and 1,025 later releases. If the offer exceeds any limit, refuse the whole offer with `The offer of <source> is over a limit. It is ignored.` and return `held` unchanged.
4. Merge key logs with `mergeLogs`. Keep every held log and every held entry. Add new logs up to 64, starting with root owners, head signers, and delegate owners.
5. Add new records up to 256 in priority order, each group sorted by record ID: anchored root records, scope records anchored by a root owner, delegate records anchored by a delegate owner, unanchored root records, and then the rest. Keep every held record.
6. Merge offered heads through `takeOfferedHeads` (`keepHeads`: at most 2 per signer set and 16 per root). When the holder's root walk is not valid, when the offer holds no valid heads of this root, or when no head counts right now, keep held heads unchanged.
7. Add valid release records of this scope from `later` up to 1,025. Keep every held release.

`mergeOffer` never removes a held item and never moves `checkpoint`.

### Trust from the root file and the official registry guard

`trustFromRoot(bootstrapHex, project, branch)` builds the minimal trust JSON text for a role project from a root file alone. The trust holds the place, `root`, the root's first `policy`, the root file's first key log entries as `logs`, empty `changes`, `follow`, and `heads`, and no `checkpoint`.

`officialRegistryTrust(savedTrustJSON, bootstrapHex?)` guards the official node registry (`registry:xpscapes`, branch `main`). `bootstrapHex` defaults to `ROOT_BOOTSTRAP` and throws the `D-NO-ROOT` text when `null`. The guard returns the saved trust text only when `trustFromJson` succeeds and the saved trust matches all three checks:

1. Place equals `registry:xpscapes` and `main`.
2. `root` equals the root file's `{ project, branch, chain }`.
3. `policy` equals the root file's first policy.

Otherwise it returns the trust from the root file alone together with the exact `ignored` text explaining why it ignored the saved trust.

### Accepting a scoped answer (`acceptedTrust`)

`acceptedTrust(trustJSON, answer, now?)` writes the verified checkpoint forward into `trustJSON`.

- It accepts only an `opened` object privately bound by `openRelease` or `openScoped` for that exact `trustJSON`.
- For a scoped answer, `now` is required. When `usableUntil` is set and `now >= usableUntil`, it refuses with `usableText` (`D-USABLE`): `This result rests on a grant or a head that ended at <t>. Verify again before you keep it.`
- It checks `checkpointMoves(stored, next)` before writing the next trust JSON text.
- When `openScoped` verified the release with a merged evidence file, `acceptedTrust` also writes the merged records (at most 192, keeping every record of the verified walk first in priority order), kept heads (at most 16; uncounted diagnostic heads are not saved), and merged key logs (at most 64) within the 2 MiB trust file limit. The saved trust file then re-verifies the accepted release on its own without the evidence file.

