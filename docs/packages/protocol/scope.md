# Scopes: records, walk, heads and check

This page is the contract for each program that reads or writes a scope: a second implementation of the protocol, the node, the companion app and the site. It gives the records, the form rules of each record in their order, the walk of a scope, the head rules, the check of a release under a scope, the live checks, every answer code with its exact refusal text, the root file, the slot, the needs, the limits, the test vectors and the shared cases.

The code is the reference:

- [`scope-records.ts`](../../../packages/protocol/src/modules/release/_domain/scope-records.ts) (`@xpscapes/protocol/scope`): the types, `ROOT_BOOTSTRAP`, `decodeBootstrapHex`, `loadBootstrapHex`, `decodeGrant`, `decodeRevoke`, `decodeHead`, `loadBootstrap`, the encoders, `scopeSlot`, `readerOf`, `needKey`, `SCOPE_LIMITS` and `HEAD_NAMESPACE`.
- [`scope-walk.ts`](../../../packages/protocol/src/modules/release/_domain/scope-walk.ts) (`@xpscapes/protocol/scope`): the walk of a scope, `followScope`.
- [`scope-head-needs.ts`](../../../packages/protocol/src/modules/release/_domain/scope-head-needs.ts): the shared head-need outcomes for `verifyScoped` and `nodeTakeHead`.
- [`scope-heads.ts`](../../../packages/protocol/src/modules/release/_domain/scope-heads.ts) (`@xpscapes/protocol/scope`): the pool, the count, the rank, the keep, offers and the node head post.
- [`scope-check.ts`](../../../packages/protocol/src/modules/release/_domain/scope-check.ts) (`@xpscapes/protocol/scope`): the check of a release under a scope, `verifyScoped` and `mayKeep`.
- [`scope.ts`](../../../packages/protocol/src/modules/release/_domain/scope.ts) (`@xpscapes/protocol/scope`): `roleOf`, the checkpoint and its guard, `folderName`, `parseScopeTime` and `effectiveRegistryDeadline`. It also exports each name from `scope-records.ts`, `scope-walk.ts`, `scope-heads.ts` and `scope-check.ts`.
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
| `scopes` | 1 to 64 items of exactly `{ project, branch, tip, delegateTop }`: a role project, a name, a `STMT` (the newest record of the chain) and `null` or a `STMT` (the top of the raw walk of the delegate of the segment of `tip`, or `null` when `tip` is a revoke). The items are strictly ascending by `project`, then by `branch`, as UTF-8 bytes. |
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

## The walk of a scope

`followScope({ pin, records, heads, logs, project, branch, follow })` builds the chain of grants and revokes for one scope under its pinned root. It never throws for a verification answer. The caller verifies each key log and merges copies with `mergeLogs` before the call.

The walk runs six steps in this order. The first step that refuses ends the walk.

1. **Role and root pin.** Check `readerOf(project)`. Answer `invalid` `D-ROLE` when `project` has no role prefix (`plain`) or has a malformed role name (`bad`). When `pin` is `null`, answer `cannot-verify` `D-NO-ROOT` with no need. When `readerOf(pin.project)` is not `plain`, answer `invalid` `D-ROLE`.
2. **Input limits.** Check the input counts before decoding records or verifying signatures. If `records` holds more than 256 items (junk included), answer `cannot-verify` `D-LIMIT`. If `heads` holds more than 64 files, answer `cannot-verify` `D-LIMIT`.
3. **Root walk.** Run `followPolicy` for `pin.project`, `pin.branch` and `pin.first` on `records`, `logs` and `follow`. If the root walk is not `valid`, return its status (`invalid`, `cannot-verify` or `conflict`), code `D-ROOT`, text `The root: <reason>`, and its `need` or `ids`. Otherwise, the last step of the root walk is the `top` step, and `top` is its version.
4. **Forms, top-version limit and head pool.** Hash every byte array in `records` into `recordIds`. Decode exact-form grants and revokes of this root and scope into `records`, sorted by ID. Decode exact-form owner changes of this root place and chain into `rootChanges` (ID to version), sorted by ID. Ignore all other bytes as junk. Select the IDs in `records` whose `rootVersion` equals `top`. If more than 64 exist, keep only those that at least one owner of the top step counts by the first-item-in-slot rule. If more than 64 still remain, answer `cannot-verify` `D-LIMIT` with `rootWalk.pending` followed by `{ kind: 'change', version: top + 1 }` (each need once). Pool the exact-form heads of this root with `poolHeads`.
5. **Omissions and carry paths.** Scan each root change `v` to `v + 1` (`1 <= v < top`). If `carryDelegations` omits `(project, branch)`, record `v` as the last omission and map every record in `records` with `rootVersion <= v` in `dropped` to that change ID. Start an empty chain at root version `lastOmission + 1`. For each `v` from `lastOmission + 1` to `top - 1`, read the carried `tip`. If `tip` equals the current chain tip, go on. Otherwise, walk back from `tip` by `previous` until the current chain tip (`null` on an empty chain):
   - Test the 64-record path limit (`SCOPE_LIMITS.carryPath`) BEFORE any lookup. Exceeding 64 records sets `ended` to that root change ID and stops.
   - If the ID is not in `records`: when the reader holds bytes for that ID (`recordIds`), set `ended` and stop; when the reader holds no bytes for it, answer `cannot-verify` `D-CARRY-NEED` with need `{ kind: 'record', id }`.
   - If the record's `rootVersion` does not equal `v`, or if the path reaches `null` while the chain already has a tip, set `ended` and stop.
   - Walk the collected path forward from oldest to newest. Each record must follow the chain rules: after a revoke, only a grant with `validThrough: null` may follow; when a segment is open, a non-null `validThrough` must have `sequence >= open.start`. Breaking a chain rule sets `ended` and stops.
   - Check root approval at version `v` by the first-item-in-slot rule. If `count < threshold`: when `count + missing.length < threshold`, no fetch can complete approval, so set `ended` and stop; otherwise answer `cannot-verify` `D-CARRY-NEED` with sorted `keylog` needs for `missing`.
   - Append each approved record to `chain` and update `segments`.
6. **Top version, segments and advice.** When `ended` is `null`, repeat until no candidate remains: find every kept top-version record whose `previous` equals the chain tip and that passes the chain rules. Check approval by the owners of the top step. Collect each `approved` record; for each short record, add `keylog` needs for its `missing` owners to `pending`. If one record is approved, append it. If two or more records are approved and `follow` selects one of them, append that record; otherwise answer `conflict` `D-CONFLICT` with the sorted competing IDs. After the loop, if `records` holds any record with `rootVersion > top`, add `{ kind: 'change', version: top + 1 }` to `pending`.

Each appended record updates `segments`:

- A **revoke** closes the open segment.
- A **renewal** (a grant when a segment is open, with `validThrough: null`, the same delegate policy ID as the open segment, and the same or wider `rotation` bounds) replaces `live` and `rotation` of the open segment without closing it. `null` bounds are the narrowest; wider bounds keep every previously allowed owner and have `minThreshold <= previous minThreshold`.
- Any other **grant** closes any open segment and opens a new segment. Its `start` is `last.end + 1` (after a previous segment), `validThrough.sequence + 1` (first segment with non-null `validThrough`), or `0` (first segment with `validThrough: null`). Its `after` is the previous segment's `endId` or the first grant's `validThrough.id` (`null` when none).
- Closing a segment with `validThrough: null` keeps no release of that segment: `end` becomes `start - 1` and `endId` becomes `after`. Closing with a non-null `validThrough` sets `end = validThrough.sequence` and `endId = validThrough.id`.

A valid walk returns `{ status: 'valid', rootSteps, chain, records, kept, segments, dropped, ended, pending, heads, root, rootPending, rootChanges, recordIds, input }`. `pending` is advice for status tools only; no verification check reads it.

## The heads that count and the heads that a holder keeps

`scope-heads.ts` holds one set of functions for each holder of heads: a node, a reader, the creator tool and the companion app. So each holder decides in the same way. The functions are pure. A time comes in as an argument.

### The pool

If `files` holds more than 64 head files (`SCOPE_LIMITS.headsRead`), `poolHeads(files, root)` returns an empty list immediately before decoding, pooling or checking any signature. Files with the same head bytes are copies of one head. Otherwise `poolHeads(files, root)` drops each file that is not a head in exact form, and each head of another root. Then it pools the signature items of the copies of one head: each distinct item (the same person, key and signature text) one time, sorted by person, then key, then signature. The limit of 16 items is the limit of one file. A pool can have more items.

### The count

`countedSigners(head, signatures, logs, headSigners)` counts the pool as one list. `headSigners` are the head signers of the TOP step of the root walk of the holder. With no head signers, nothing counts.

1. An item takes part when its person is a head signer of that step and is in `signers` of the head.
2. With the key log of the person, the item is good when its key is a device of the NEWEST entry of the log, and its signature is good. A later removal of the device voids the item.
3. With no key log of the person, the item takes part with its key when its signature is good under that key. The person is in `missing`. It never counts.
4. One device key, one person: a key with items for two or more persons (rules 2 and 3) counts for none of them.
5. A person counts when one good item has a key that counts. The SET of the head is the sorted persons who count.
6. For each counted person, the holder keeps ONE item: the item with the smallest key text, then the smallest signature text, as UTF-8 bytes. The kept items are in ascending order of the person.

A head is not a human act: a head signer can be an always-on computer. So a signature of a hardware key counts for a head with or without its touch flag and its PIN flag. The namespace, the key and the signature still decide. A signature of a release still needs both flags.

A head counts at a holder when its set reaches the threshold of the head signers, and `now < expires <= now + 30 days + 15 minutes` (`headLive`).

### The owners of a delegate

A head signer who is an owner of the delegate of a scope, or an allowed owner in the bounds of its live grant, does not count for that scope (`delegateTeam`, `coversScope`). Only the check of that scope uses this rule. It decides only if the head COVERS the scope. It does not change the count, the set, the rank or the keep of a head.

### The rank

`headRank(holder)` gives the rank of a head at a holder. A holder FOLLOWS a set of scopes. A reader (the creator tool, the companion app, the site) follows the one scope that it reads. A node follows every scope of the root. The holder gives its walks: the steps of the root walk, the walk of each scope that it follows, and the raw walk of owners of the delegate of each segment. `holderOf(input, places)` builds them: a reader gives its one scope as `places`, a node gives every place that its heads list (`headPlaces`). The root part comes first:

1. `rootTop` is not on the root walk (`null` is version 1, always on it): UNMET (2).
2. `rootTop` is on the walk below the top: STALE (0). The holder does not read the scopes of the head.
3. `rootTop` is the top: the listed scopes that the holder follows decide. For each such scope:
   - If the scope walk is not valid, or `tip` is not on the chain: UNMET.
   - If `tip` is a `scope-revoke`, it has no segment: `delegateTop` must be `null`. Any non-null `delegateTop` is UNMET. With `delegateTop: null`, the item is current when `tip` is the chain tip and stale when earlier on the chain; later delegate changes or conflicts on the closed segment do not affect it.
   - If `tip` is a `scope-grant`, take the segment of `tip`: if the raw walk of its delegate is not valid (also when `delegateTop` is `null`), or `delegateTop` is not a step of that raw walk, the scope is UNMET.
   - One unmet scope makes the head UNMET. Else the head is CURRENT (1) when each followed scope names the chain tip and (for a grant tip) the top of the raw walk of its delegate (or `null` for a revoke tip). Else it is STALE.

A listed scope that the holder does not follow plays no part. The reason: a reader of one scope holds no records of the other scopes. If their items counted, each head of a root with two scopes would be unmet at each reader. Then the later end would decide, and two old heads with a long life would push out a newer head that names a revoke. So the rank at a reader reads the same parts of a head as the last live row of its check: the root part and the item of its scope. A scope that the head does not list plays no part. A head that lists fewer scopes, or none of the scopes that the holder follows, can be current.

A node follows each scope that its heads list. When it holds no record of a listed scope, its walk of that scope has no chain: the `tip` of the item is not on the chain, so the head is unmet.

### The keep

`holdHeads(files, holder, logs, now)` keeps the heads that count now, in the order of service:

1. If `files` holds more than 64 head files (`SCOPE_LIMITS.headsRead`), return an empty list immediately before pooling or checking any signature.
2. If the holder's own root walk is not valid (`holder.rootSteps` is empty), keep `files` unchanged.
3. Heads with the same counted set form one set. Inside a set the order is: the rank (unmet, current, stale), then the later `expires`, then the smaller ID. Each set keeps its first 2 heads.
4. The sets are in the order of their first head, with the same three keys.
5. Round one takes the first head of each set. Round two takes the second head of each set, in the same order of the sets. The holder stops at 16 heads.

Each kept file holds the kept items of its head.

### An offer

`takeOfferedHeads` checks the 64-file cap first: if `offered` or `held` has more than 64 files, it refuses the whole offer before pooling or checking any signature, with `The offer of <source> is over a limit. It is ignored.`, and keeps `held` unchanged. Next it drops each offered file that is not a head of the root in exact form. If more than 16 heads remain, it refuses the whole offer with the same text (and keeps `held` unchanged when the holder's root walk is not valid, or re-counted by `holdHeads` when valid). If the holder's own root walk is not valid, it keeps `held` unchanged and takes no new head. If `held` plus the valid offered heads exceeds 64 files, it refuses the offer and keeps `held` unchanged. Else the holder keeps `held` and the valid offered heads together by `holdHeads`.

### The head post of a node

`nodeTakeHead` decides a post to a node after the node took the records of the post and merged its logs. Before decoding, pooling or checking any signature, if `stored` already holds 64 or more head files (`stored.length + 1 > 64`), it refuses with `limit` (422, `D-LIMIT`) and leaves `stored` unchanged. It pools the posted items with the stored copy of the same bytes. A head with no stored copy must count by itself. The node checked the signature of each stored item when it stored it. So it checks only the posted items that are not in its store: at most 16 signature checks for a post. The key of a stored item must still be a device of the newest entry of the log. The answers, in this order:

| Result | Status | When |
| --- | --- | --- |
| `limit` | 422 | `stored` plus the posted head exceeds 64 head files (`code: 'D-LIMIT'`, checked before decoding, pooling or verifying). |
| `form` | 400 | The head is not in exact form. |
| `root` | 422 | The head is of another root. |
| `unmet` | 422 | The node's own root walk is not valid (`code: 'D-HEAD-NEED'`, `need` from root walk when present). |
| `short` | 403 | The pool does not reach the threshold of the head signers of the top step. |
| `time` | 422 | The head ended, or ends more than 30 days and 15 minutes after the time of the node. |
| `unmet` | 422 | The walks of the node do not meet the head (`code: 'D-HEAD-NEED'`, `need` = sorted deduplicated union of needs of the root part and every followed scope). |
| `taken` | 200 | The node took the head. `kept` tells if the store keeps it. |

After a taken post the store is `holdHeads` of the stored heads and the post. So the node counts each stored head again with the logs of now, and it keeps only the kept items. A refused post does not change the store.

## The check of a release under a scope

`verifyScoped(bytes, signatures, walk, { checkpoint, now, held, later, expected? })` checks one release of a role project against the walk of its scope (`followScope`). It never throws for a verification answer.

### Walks through held releases and resets

- The check indexes at most the first 1,025 items of `held` (`SCOPE_LIMITS.held`) plus the release itself.
- A walk through releases follows `previous` down from a higher release number to a lower number. The check tests the distance limit (`1,024`, `SCOPE_LIMITS.later`) BEFORE following links.
- An ID whose bytes the reader does not hold stops the walk and gives a `record` need.
- Held bytes at an ID that are not an exact-form release of this `(project, branch)` with the expected sequence number are unusable: no need and no reset. The end of a walk is a link like every other: if the reader holds bytes for the ID where the walk arrives, those bytes must be that release.
- Every reset checkpoint `{ id, sequence, rotation, segment }` names the segment that covers `sequence` (`segment = opener`) and the step of the bounded delegate walk of that segment at `sequence` (`rotation`). If no segment covers `sequence`, the reset is `null`. If that bounded delegate walk is not valid, the check returns that delegate walk's answer (status, `D-RELEASE`, `The delegate: <reason>`, with its needs or IDs) and NO reset.

### Check rows in exact order

The check runs these 13 rows in order. The first row that answers ends the check. For a software scope (`software:<name>`), re-checking the already-accepted release (`releaseId === checkpoint.id`) skips ONLY rows 7 and 8. A registry scope (`registry:<name>`) skips nothing.

1. **Role, release form and place.** If the walk failed with `D-ROLE`, return it. Decode the release bytes (size limit first, then exact form and unique signers): on failure, answer `invalid` `D-RELEASE` with the plain reader's exact text. If `release.project` or `release.branch` differs from the scope, answer `invalid` `D-PLACE`.
2. **Walk answer.** If `walk.status` is not `valid`, return its status, `code`, `reason`, and `need` or `ids`.
3. **Checkpoint form and checkpoint grant.** When `checkpoint` is not `null`, check its form first: an object with exactly `{ id, sequence, rotation, segment }`, where `id` and `segment` are `STMT`, `sequence` is a safe integer `>= 0`, and `rotation` is `null` or `STMT`. Any other value gives `invalid` `D-RELEASE` (`The checkpoint of the reader is not valid.`), with no reset. Then look up `checkpoint.segment`:
   - If it opened a segment on `walk.segments`, continue to row 4.
   - If it is in `walk.records` and `record.rootVersion > top`, answer `cannot-verify` `D-NONE` (no reset) with `walk.rootPending` if non-empty, else `{ kind: 'change', version: top + 1 }`.
   - If it is in `walk.records` and its root approval is short, while `count + missing.length >= threshold`, answer `cannot-verify` `D-NONE` with sorted `keylog` needs for `missing` (no reset).
   - If it is any other record in `walk.records` (a dropped grant, a renewal or a held revoke), compute a void reset: gather every cut of `walk.segments` (`after` at `start - 1`, and closed `endId` at `end`) at or below `checkpoint.sequence` within 1,024 releases whose held bytes (if any) are usable; walk back from `checkpoint.id` from the highest cut down. A missing release gives `cannot-verify` `D-CUT-CHAIN` with need `{ kind: 'record', id }` (no reset). Unusable held bytes yield `reset: null`. The first reached cut becomes the reset (`resetTo`); if none matches, `reset: null`. Answer `invalid` `D-DROPPED` with that reset.
   - If the reader holds no bytes for `checkpoint.segment`, answer `cannot-verify` `D-NONE` with need `{ kind: 'record', id: checkpoint.segment }` (no reset).
   - If the reader holds bytes for `checkpoint.segment` that are not in `walk.records`, answer `invalid` `D-RELEASE` (`The checkpoint of the reader is not valid.`), with no reset.
4. **Cuts above the checkpoint.**
   - **Root cut.** If the checkpoint's segment is closed (`segment.end !== null`): if held bytes at `segment.endId` are a release of this place with another number, answer `invalid` `D-CUT` (wrong number). If held bytes at `segment.endId` are unusable, answer `invalid` `D-CUT` (wrong link). Then run the staleness test against `(segment.endId, segment.end)`. If stale, answer `invalid` `D-STALE` with the reset (using the kept-cut text when `segment.end >= segment.start`, else the none-kept text).
   - **Delegate cuts.** Skip when `segment.end !== null` and BOTH `checkpoint.id === segment.endId` AND `checkpoint.sequence === segment.end`. Otherwise run the bounded delegate walk of the checkpoint's segment (without checkpoint). If that walk is not valid or does not contain `checkpoint.rotation`, skip here (rows 10 and 12 answer). Else check each later step's cut (`effectiveAfter`, `from - 1`) in ascending order of `from`: unusable held bytes at `effectiveAfter` give `invalid` `D-CUT` (wrong link); then run the staleness test and answer `invalid` `D-STALE` with reset when stale.
   - **Staleness test against `(cut, cutNumber)`.** A checkpoint matches a cut ONLY when BOTH `checkpoint.id === cut` AND `checkpoint.sequence === cutNumber`.
     - If `checkpoint.sequence >= cutNumber`: when both ID and sequence match, not stale; otherwise stale with reset to `(cut, cutNumber)`.
     - If `checkpoint.sequence < cutNumber`: check distance `cutNumber - checkpoint.sequence <= 1024` (`D-CUT-CHAIN` if over). Walk down from `cut` to `checkpoint.sequence`: missing gives `D-CUT-CHAIN` (`{ kind: 'record', id }`), unusable held bytes give `D-CUT` (wrong link), reaching `checkpoint.id` is not stale. Reaching another ID `rivalId` is a fork:
       - If `checkpoint.sequence === 0`, reset is `null`.
       - Else read `rivalId` at `checkpoint.sequence`: missing gives `cannot-verify` `D-CUT-CHAIN` (`{ kind: 'record', id: rivalId }`), unusable held bytes give `invalid` `D-CUT` (wrong link).
       - Read its predecessor `prev = rival.previous`: if the reader holds unusable bytes for `prev` at `checkpoint.sequence - 1`, answer `invalid` `D-CUT` (wrong link, NO reset). Otherwise reset to `(prev, checkpoint.sequence - 1)`.
5. **Covering segment.** Find the segment where `start <= release.sequence` and (`end === null` or `release.sequence <= end`). If this is a registry scope and the segment is closed, answer `invalid` `D-ENDED`. If no segment covers `release.sequence`, answer in this order:
   - `walk.ended !== null`: `invalid` `D-DROPPED`.
   - `walk.segments` is empty: `cannot-verify` `D-NONE` with `{ kind: 'grant', root, project, branch, after: null }`, followed by sorted deduplicated needs: `keylog` needs for missing top-step owners of any short top-version record in `walk.records` starting at the chain tip, plus `{ kind: 'change', version: top + 1 }` if `walk.records` holds any record above `top`.
   - Last segment closed by a revoke and `release.sequence > last.end`: `invalid` `D-NOT-COVERED` (ended text).
   - `release.sequence < segments[0].start` and `walk.dropped` is non-empty: `invalid` `D-DROPPED` (naming the highest-version root change that omitted the scope).
   - Otherwise: `invalid` `D-NOT-COVERED`.
6. **Closed segment cut chain.** If `segment.end !== null`, check held cut number (`D-CUT`), distance `<= 1,024` (`D-CUT-CHAIN`), and walk down from `segment.endId` to `release.sequence`: missing gives `D-CUT-CHAIN`, unusable held bytes give `D-CUT`, arriving at another ID gives `invalid` `D-OFF-CUT`.
7. **Open segment ended chain.** (Skipped on software re-check.) If `segment.end === null` and `walk.ended !== null`, answer `invalid` `D-DROPPED`.
8. **Open segment live checks.** (Skipped on software re-check.) Run the live checks below to obtain `usableUntil`.
9. **First release of a segment.** When `release.sequence === segment.start`: if held bytes at `segment.after` have a number other than `segment.start - 1`, answer `invalid` `D-CUT` (wrong number); if `release.previous !== segment.after`, answer `invalid` `D-CUT` (must follow); if `segment.after !== null` and held bytes for it are unusable, answer `invalid` `D-CUT` (wrong link).
10. **Bounded delegate walk.** Run `followPolicy` from `segment.delegate` for `(project, branch)`. Pass `checkpoint` (with `segment: null`) ONLY when `checkpoint.segment === segment.opener`. If the walk is not valid, answer with its status, code `D-RELEASE`, text `The delegate: <reason>`, and its `need` or `ids`; if a `cannot-verify` delegate walk carries `reset`, keep `null` as `null` and add the covering `segment` opener when set. Bound the steps of the walk:
    - In a closed segment, if the cut release is held and claims a version on the walk, stop after that step; mark the next raw step as `unkept`.
    - Enforce `segment.rotation`: every step after version 1 requires non-null bounds, `step.cut.from >= segment.start`, `step.cut.from <= segment.end` (when closed), every owner in `allowedOwners`, `threshold >= minThreshold`, no `headSigners` and empty `carryDelegations`. Stop at the first out-of-bounds step (`banned`).
    - If `banned` exists and `release.sequence >= banned.cut.from`, answer `invalid` `D-BOUNDS`.
    - If `unkept` exists and the release claims a version `>= unkept.version` present on the raw delegate walk, answer `invalid` `D-BOUNDS`.
11. **Later delegate cuts.** For each step of the bounded delegate walk with `step.cut.from > release.sequence` and non-null `effectiveAfter`, in ascending order of `from`, walk down from `effectiveAfter` (`from - 1`) to `release.sequence`: distance over 1,024 gives `D-CUT-CHAIN`, missing gives `D-CUT-CHAIN`, unusable held bytes give `D-CUT`, and another ID gives `invalid` `D-OFF-CUT`.
12. **Plain release check.** Run `verifyRelease` with `delegate.steps`, `later`, `expected`, `pending`, `candidates`, `walk.input.records`, and the same-segment checkpoint (`segment: null`) when applicable. On `invalid`, answer `invalid` `D-RELEASE` with the plain text. On `cannot-verify`, answer `cannot-verify` `D-RELEASE` with `checked.need` followed by sorted `keylog` needs for each signer named in `release.signers` who is an owner of the bounded step of `release.policyVersion ?? 1` and whose log or named entry is missing.
13. **Freshness against checkpoint.**
    - `checkpoint === null`: `verified` with `freshness: 'unknown'`, `checkpoint: next`, `usableUntil`, `policy`, `warnings`.
    - `checkpoint.id === releaseId`: if `checkpoint.sequence !== next.sequence` or `checkpoint.segment !== next.segment`, answer `invalid` `D-RELEASE` (`The checkpoint of the reader is not valid.`). Else `verified` with `freshness: 'same'` and `checkpoint`.
    - `release.sequence < checkpoint.sequence`: `invalid` `D-FORK` (older).
    - `release.sequence === checkpoint.sequence`: `invalid` `D-FORK` (two releases with one number).
    - `release.sequence - checkpoint.sequence > 1,024`: `cannot-verify` `D-JUMP` (no need).
    - Walk down from `release.previous` to `checkpoint.sequence`: missing gives `cannot-verify` `D-JUMP` (`{ kind: 'record', id }`), unusable held bytes give `invalid` `D-FORK` (wrong link), another ID gives `invalid` `D-FORK` (does not follow checkpoint), and `checkpoint.id` gives `verified` with `freshness: 'next'`.

### Live checks

Live checks run in row 8 for every new acceptance in an open segment and for every check of a registry scope:

1. **Grant end.** Read `expires` of `segment.live`. If `expires > now + 400 days + 15 minutes`, answer `cannot-verify` `D-CLOCK` with no need. If `now >= expires`, answer `cannot-verify` `D-EXPIRED` with need `{ kind: 'grant', root, project, branch, after: tip }` and `expiry` (`expiredAt = live.expires`).
2. **Root alarm.** In the slot of the next root change after `top`, if top root owners at threshold anchored an unheld ID as their first item, answer `cannot-verify` `D-ANCHORED` for the smallest such ID with need `{ kind: 'record', id }`.
3. **Scope alarm.** In the slot of the next scope record after `tip`, apply the same threshold rule and answer `cannot-verify` `D-ANCHORED` with need `{ kind: 'record', id }`.
4. **Covering head.** Count every head in `walk.heads` under the top step's `headSigners`. A head covers this scope when it is alive (`now < expires <= now + 30 days + 15 minutes`), reaches threshold, lists this scope, and still reaches threshold after removing owners of `segment.delegate` and allowed owners of `segment.rotation`. When no head covers the scope, answer `cannot-verify` `D-NO-HEAD` with `expiry` (`expiredAt` is `null` except in (d)) by the first rule that applies:
   - (a) Top root step names no `headSigners`: no need.
   - (b) A head listing this scope falls short while one or more top-step head signers have good signature items whose key logs are missing: needs `head` plus sorted `keylog` needs.
   - (c) A counted head ends more than 30 days + 15 minutes after `now` and no ended covering candidate exists: need `head`.
   - (d) An ended covering candidate exists (lists scope, passes threshold and delegate exclusion, `expires <= now`): need `head`, `expiry.expiredAt` = latest ended `expires`.
   - (e) An alive head listing this scope reaches threshold only with owners or allowed owners of the delegate: need `head`.
   - (f) Otherwise: need `head`.
5. **Every counted head is met.** Inspect every alive counted head (any scope, threshold without delegate exclusion) in ascending order of head ID:
   - **Root part (every counted head).** If `rootTop` is not on `walk.rootSteps`: a held root change with `version <= top` gives `conflict` `D-ROOT` (sorted `[rootTop, ours]`); a held root change with `version > top` gives unmet `D-HEAD-NEED` with `{ kind: 'change', version: top + 1 }`, `keylog` needs for top owners with no item in the next root slot, and any remaining `walk.rootPending` needs; held bytes that are not a root change give unmet `D-HEAD-NEED` (no-fetch) with need `head`; unheld `rootTop` gives unmet `D-HEAD-NEED` with `{ kind: 'record', id: rootTop }`.
   - **Scope item (only covering heads whose `rootTop` equals `top`).**
     - If `tip` is not on `walk.chain`: walk back by `previous` through held scope records off the chain. Check the 64-step limit BEFORE any missing-ID lookup. Missing ID gives unmet `D-HEAD-NEED` (`{ kind: 'record', id }`). For the first off-chain record: it must have `rootVersion === top` and pass chain rules; if approved at `top` where the chain holds another record chosen by `follow`, give `conflict` `D-CONFLICT`; if short and `count + missing.length >= threshold`, give unmet `D-HEAD-NEED` with sorted `keylog` needs; otherwise give unmet `D-HEAD-NEED` (no-fetch) with need `head`.
     - If `delegateTop` is non-null: when `tip` is a `scope-revoke`, no segment exists, so give unmet `D-HEAD-NEED` (no-fetch) with need `head`. Otherwise take the segment of `tip` and run its raw delegate walk. Judge `delegateTop` ONLY when that raw delegate walk is `valid` (otherwise this part is met and row 10 answers). When `delegateTop` is not on the valid raw delegate walk: unheld gives unmet `D-HEAD-NEED` (`{ kind: 'record', id: delegateTop }`); held walks back by `previousRotation` at most 64 steps to a step on the raw walk (missing ID gives `{ kind: 'record', id }`, then `checkRotation` on the pending change gives `keylog` needs when missing delegate owners can reach threshold, or other needs, or no-fetch with need `head`).
   - **Combined outcome.** The first conflict in ascending head ID order wins. Else if any head is unmet, answer `cannot-verify` `D-HEAD-NEED` with the first unmet head's `reason` and the deduplicated union of needs (sorted root needs first, then sorted scope needs).
   - **Usable time.** When every counted head is met, `usableUntil` is the earlier of the live grant's `expires` and the latest covering head's `expires`.

`mayKeep(check, now)` returns `true` only when `check.status === 'verified'` and either `check.usableUntil === null` or `now < usableUntil`.

## Answer codes and exact texts

Every `ScopeCode` has exact refusal texts. In a text, a `null` ID prints as `none`.

| Code | Status | Exact text | Need | Reset / Expiry |
| --- | --- | --- | --- | --- |
| `D-ROLE` | `invalid` | `The project <project> has no role. Only software:<name> and registry:<name> have grants.` | none | none |
| `D-ROLE` | `invalid` | `The project <project> has a role prefix but not a valid name. A name has 1 to 64 of a-z, 0-9, '.', '_' and '-'.` | none | none |
| `D-ROLE` | `invalid` | `The root cannot be a project with a role.` | none | none |
| `D-NO-ROOT` | `cannot-verify` | `This program holds no root for <project>. Use a build of the program that holds the root.` | none | none |
| `D-LIMIT` | `cannot-verify` | `The reader got more than 256 records. This is the limit. Remove the files that do not belong.` | none | none |
| `D-LIMIT` | `cannot-verify` | `The reader got more than 64 heads. This is the limit. Remove the files that do not belong.` | none | none |
| `D-LIMIT` | `cannot-verify` | `The root owners approved more than 64 records of <project> <branch> in one version of the root. If this reader holds an old copy of the root, get its newer changes: xpscapes verify --fetch. Else tell the root owners: only a change of owners of the root can move past this.` | `rootWalk.pending`, then `{ change, version: top + 1 }` | none |
| `D-ROOT` | walk status | `The root: <root walk reason>` | root walk needs (when `cannot-verify`) | none (`ids` when `conflict`) |
| `D-ROOT` | `conflict` | `The head signer of the root follows the change of owners <theirs>. You follow <yours>. Ask the root owners for a resolve record, or choose: xpscapes owners follow <id>.` | none | `ids`: sorted `[theirs, yours]` |
| `D-CARRY-NEED` | `cannot-verify` | `The change <change> of the root carries <tip>. This reader does not hold <id>.` | `{ record, id }` | none |
| `D-CARRY-NEED` | `cannot-verify` | `<count> of <threshold> owners of the root approved <id>. This reader needs a newer key log of <persons>. Get them: xpscapes verify --fetch.` | sorted `keylog` needs | none |
| `D-CONFLICT` | `conflict` | `<n> records of the root take the same position of <project> <branch>: <ids>. Choose the one you accept: xpscapes owners follow <id>. Do not trust a release of this scope until then.` | none | `ids`: sorted competing IDs |
| `D-PLACE` | `invalid` | `The release is for <releaseProject> <releaseBranch>, not for <project> <branch>.` | none | none |
| `D-DROPPED` | `invalid` | `The root owners changed the owners of the root in <change> and did not keep the grants of <project> <branch> that cover release <sequence>. Ask the root owners for a new grant.` | none | none |
| `D-DROPPED` | `invalid` | `The grant <grant> of your last accepted release is not on the chain of the root any more. A change of owners of the root or a resolve record did not keep it. Run xpscapes verify --reset to go back to release <n>.` / `The grant <grant> of your last accepted release is not on the chain of the root any more. A change of owners of the root or a resolve record did not keep it. Run xpscapes verify --reset to remove the checkpoint.` | none | `reset` (checkpoint or `null`) |
| `D-DROPPED` | `invalid` | `The change of owners <change> of the root carries grants of <project> <branch> that do not follow the chain. No new release of <project> <branch> is valid. Ask the root owners for a change of owners of the root that leaves out <project> <branch>, and then a new grant.` | none | none |
| `D-ENDED` | `invalid` | `The grant <grant> of <project> <branch> ended at release <end>. A registry counts only under the live grant. Get the newest registry: xpscapes verify --fetch.` | none | none |
| `D-STALE` | `invalid` | `The root owners ended grant <grant> at release <end> (<cut>). You accepted release <accepted> (<checkpoint>) under it, which is not that release or before it. Run xpscapes verify --reset to go back to release <n>.` / `The root owners ended grant <grant> at release <end> (<cut>). You accepted release <accepted> (<checkpoint>) under it, which is not that release or before it. Run xpscapes verify --reset to remove the checkpoint.` | none | `reset` (checkpoint or `null`) |
| `D-STALE` | `invalid` | `The root owners ended grant <grant> and kept none of its releases. You accepted release <accepted> (<checkpoint>) under it. Run xpscapes verify --reset to go back to release <n>.` / `The root owners ended grant <grant> and kept none of its releases. You accepted release <accepted> (<checkpoint>) under it. Run xpscapes verify --reset to remove the checkpoint.` | none | `reset` (checkpoint or `null`) |
| `D-STALE` | `invalid` | `The owners of the delegate changed the policy at release <from>. You accepted release <accepted> (<checkpoint>), which is not on the chain to that change. Run xpscapes verify --reset to go back to release <n>.` / `The owners of the delegate changed the policy at release <from>. You accepted release <accepted> (<checkpoint>), which is not on the chain to that change. Run xpscapes verify --reset to remove the checkpoint.` | none | `reset` (checkpoint or `null`) |
| `D-NONE` | `cannot-verify` | `This reader holds no grant of <project> <branch> under the root <rootProject> <rootBranch> <rootChain>. Get it: xpscapes verify --fetch.` | `{ grant, ..., after: null }`, then sorted missing `keylog` / next root `change` | none |
| `D-NONE` | `cannot-verify` | `The grant <grant> of your last accepted release is not on the chain that you hold. Get it: xpscapes verify --fetch.` | `{ record, id: grant }` | none |
| `D-NONE` | `cannot-verify` | `The grant <grant> of your last accepted release is not approved in the key logs that this reader holds. This reader needs a newer key log of <persons>. Get them: xpscapes verify --fetch.` | sorted `keylog` needs | none |
| `D-NONE` | `cannot-verify` | `The grant <grant> of your last accepted release is under a change of owners of the root that this reader does not hold. Get it: xpscapes verify --fetch.` | `rootPending` or `{ change, version: top + 1 }` | none |
| `D-NOT-COVERED` | `invalid` | `The root owners ended the grant for <project> <branch> at release <end> (<cut>). No release after it is valid until they make a new grant.` | none | none |
| `D-NOT-COVERED` | `invalid` | `No grant of the root covers release <sequence> of <project> <branch>. Ask the root owners for a grant.` | none | none |
| `D-OFF-CUT` | `invalid` | `Release <sequence> is not on the chain that ends in <cut>, the last valid release of grant <grant>.` | none | none |
| `D-OFF-CUT` | `invalid` | `Release <sequence> is not on the chain that ends in <cut>, where the owners of the delegate changed.` | none | none |
| `D-CUT-CHAIN` | `cannot-verify` | `Get the releases from <sequence+1> to <cutNumber> of <project> <branch>. They show if this release comes before <cut>.` | `{ record, id }` | none |
| `D-CUT-CHAIN` | `cannot-verify` | `Get the releases from <accepted+1> to <cutNumber> of <project> <branch>. They show if your last accepted release comes before <cut>.` | `{ record, id }` | none |
| `D-CUT-CHAIN` | `cannot-verify` | `Release <sequence> is more than 1,024 releases before <cut>, the last valid release of grant <grant>. No reader can verify it. Use a newer release of <project> <branch>.` / `Release <sequence> is more than 1,024 releases before <cut>, where the owners of the delegate changed. No reader can verify it. Use a newer release of <project> <branch>.` | none | none |
| `D-CUT-CHAIN` | `cannot-verify` | `Your last accepted release <accepted> is more than 1,024 releases before <cut>, the last valid release of grant <grant>. No reader can verify it. Move the folder of <project> <branch> aside and keep a copy. Then accept a release again.` / `Your last accepted release <accepted> is more than 1,024 releases before <cut>, where the owners of the delegate changed. No reader can verify it. Move the folder of <project> <branch> aside and keep a copy. Then accept a release again.` | none | none |
| `D-CUT-CHAIN` | `cannot-verify` | `Get the releases from <cutNumber+1> to <accepted> of <project> <branch>.` | `{ record, id }` | none |
| `D-CUT-CHAIN` | `cannot-verify` | `Get release <accepted> (<id>) of <project> <branch>. It shows the release to go back to.` | `{ record, id }` | none |
| `D-CLOCK` | `cannot-verify` | `The grant <grant> ends more than 400 days after the time of this computer (<now>). The clock of this computer or of the root owner who wrote it is wrong. Check the clock of this computer, then ask the root owners.` | none | none |
| `D-EXPIRED` | `cannot-verify` | `The grant for <project> <branch> ended on <end>. Get a newer grant from a node and verify it under the root that you pinned: xpscapes verify --fetch. Only the root owners can make one. This check accepts nothing.` | `{ grant, ..., after: tip }` | `expiry` (`expiredAt = end`) |
| `D-ANCHORED` | `cannot-verify` | `The root owners approved a change of owners of the root <id> that this reader does not hold. It can end or change the grant. Get it: xpscapes verify --fetch.` | `{ record, id }` | none |
| `D-ANCHORED` | `cannot-verify` | `The root owners approved a record for <project> <branch> <id> that this reader does not hold. It can end or change the grant. Get it: xpscapes verify --fetch.` | `{ record, id }` | none |
| `D-NO-HEAD` | `cannot-verify` | `This reader has no head for <project> <branch>. Get one: xpscapes verify --fetch.` | `{ head, root }` | `expiry` (`expiredAt: null`) |
| `D-NO-HEAD` | `cannot-verify` | `There is no fresh head for <project> <branch>. The newest head that you hold ended on <end>. This computer cannot know if the root owners ended the grant since then. Get a new head: xpscapes verify --fetch.` | `{ head, root }` | `expiry` (`expiredAt = end`) |
| `D-NO-HEAD` | `cannot-verify` | `A head of the root ends more than 30 days after the time of this computer (<now>). The clock of this computer or of the head signer is wrong. Check the clock of this computer, then ask the head signer for a new head.` | `{ head, root }` | `expiry` (`expiredAt: null`) |
| `D-NO-HEAD` | `cannot-verify` | `The change of owners <change> of the root names no head signers. No head can count. Ask the root owners for a change of owners of the root that names head signers.` | none | `expiry` (`expiredAt: null`) |
| `D-NO-HEAD` | `cannot-verify` | `A head for <project> <branch> names head signers whose key logs this reader does not have: <persons>. Get them: xpscapes verify --fetch.` | `{ head, root }` + sorted `keylog` needs | `expiry` (`expiredAt: null`) |
| `D-NO-HEAD` | `cannot-verify` | `The head for <project> <branch> is signed only by an owner of its delegate. It does not count.` | `{ head, root }` | `expiry` (`expiredAt: null`) |
| `D-HEAD-NEED` | `cannot-verify` | `A head names the change of owners of the root <id>. This reader does not have it on its walk. Get it: xpscapes verify --fetch.` / `A head names the record of the grants <id>. This reader does not have it on its chain. Get it: xpscapes verify --fetch.` / `A head names the change of owners of the delegate <id>. This reader does not have it on its walk. Get it: xpscapes verify --fetch.` | union of unmet head needs (root first, then scope) | none |
| `D-HEAD-NEED` | `cannot-verify` | `A head names the record of the grants <id>. This reader needs a newer key log of <persons>. Get them: xpscapes verify --fetch.` / `A head names the change of owners of the delegate <id>. This reader needs a newer key log of <persons>. Get them: xpscapes verify --fetch.` | union of unmet head needs | none |
| `D-HEAD-NEED` | `cannot-verify` | `A head names <id>, which no fetch can put on the walk of this reader. Get a newer head: xpscapes verify --fetch.` / `A head names <id>, which no fetch can put on the chain of this reader. Get a newer head: xpscapes verify --fetch.` | union of unmet head needs (includes `{ head, root }`) | none |
| `D-CUT` | `invalid` | `The first release under grant <grant> must follow release <after>.` | none | none |
| `D-CUT` | `invalid` | `The grants of <project> <branch> name release <id> as number <stated>, but that release has number <real>. Tell the root owners. Only a change of owners of the root that carries the record before it can replace it.` | none | none |
| `D-CUT` | `invalid` | `The record <record> names <link> as release <sequence> of <project> <branch>, but <link> is not that release. Tell the root owners.` | none | none |
| `D-BOUNDS` | `invalid` | `The release is under the change of owners <change> of the delegate, which grant <grant> does not allow.` | none | none |
| `D-RELEASE` | plain status | `<plain release check reason>` (including `The release record is too large.`, `The record does not have the fields of a release.`, and `The release names one signer twice.`) | plain check needs + claimed-step `keylog` needs (when `cannot-verify`) | none |
| `D-RELEASE` | delegate walk status | `The delegate: <delegate walk reason>` | delegate walk needs (when `cannot-verify`) | `reset` only when `cannot-verify` delegate walk gives one (`ids` when `conflict`) |
| `D-RELEASE` | `invalid` | `The checkpoint of the reader is not valid.` | none | none |
| `D-JUMP` | `cannot-verify` | `Get the releases between <accepted> and <sequence>.` | `{ record, id }` | none |
| `D-JUMP` | `cannot-verify` | `Release <sequence> is more than 1,024 releases after release <accepted>, the last release that you accepted. Accept a release between them first: one at most 1,024 releases after release <accepted>.` | none | none |
| `D-FORK` | `invalid` | `This release does not follow the release <checkpoint> that you accepted. Tell the root owners.` | none | none |
| `D-FORK` | `invalid` | `The release is older than the last release that you accepted.` | none | none |
| `D-FORK` | `invalid` | `Two releases have number <sequence>. Tell the root owners.` | none | none |
| `D-FORK` | `invalid` | `The record <record> names <link> as release <sequence> of <project> <branch>, but <link> is not that release. Tell the root owners.` | none | none |
| `D-USABLE` | refusal on save | `This result rests on a grant or a head that ended at <end>. Verify again before you keep it.` | none | none |

### Checkpoint guard and helper refusal texts

`scope.ts` and `scope-heads.ts` export these additional exact refusal texts:

- `UNDER_ROOT`: `This place is under a root. This version of the program cannot check it yet.`
- `CHECKPOINT_GRANT`: `A checkpoint under a grant cannot become one without a grant, or the other way.`
- `checkpointOlder`: `You accepted release <stored> of this branch already. Release <next> is older and cannot replace it.`
- `checkpointConflict`: `You accepted another release <stored> of this branch already. Two releases with one number are a conflict: ask the owners.`
- `CHECKPOINT_ROTATION`: `You accepted a release under a change of owners. A release under the first policy cannot replace it.`
- `FOLDER_ID_FORM`: `The ID is not valid Unicode text.`
- `SCOPE_TIME_FORM`: `The time is not in the form YYYY-MM-DDTHH:MM:SSZ.`
- `offerLimitText`: `The offer of <source> is over a limit. It is ignored.`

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
5. The kept heads. Find the places that the holder follows. A reader gives `[{ project, branch }]`. A node gives `headPlaces` of the heads of the root among `heads` (`poolHeads` with the root of the pin). Build the walks of the holder with `holderOf({ pin, records, logs, follow }, places)`. Then keep the heads with `holdHeads(heads, holder, logs, now)`. Compare the files, in order, with `keptHeads`. With `pin: null` or more than 64 head files, `keptHeads` is empty. When the holder's own root walk is not valid, `holdHeads` returns `heads` unchanged. The holder builds its own walks, so a case with a walk that is not valid has a list too.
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

