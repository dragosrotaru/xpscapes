# Scopes: the records and their forms

This page is the contract for each program that reads or writes the records of a scope: a second implementation of the protocol, the node, the companion app and the site. It gives the records, the form rules of each record in their order, the exact refusal texts, the root file, the slot, the needs, the limits and the test vectors. This page does not describe the walk of a scope or the check of a release under a scope yet.

The code is the reference:

- [`scope-records.ts`](../../../packages/protocol/src/modules/release/_domain/scope-records.ts) (`@xpscapes/protocol/scope`): the types, `decodeGrant`, `decodeRevoke`, `decodeHead`, `loadBootstrap`, the encoders, `scopeSlot`, `readerOf`, `needKey`, `SCOPE_LIMITS` and `HEAD_NAMESPACE`.
- [`scope.ts`](../../../packages/protocol/src/modules/release/_domain/scope.ts) (`@xpscapes/protocol/scope`): `roleOf`, the checkpoint and its guard, `folderName`, `parseScopeTime` and `effectiveRegistryDeadline`. It also gives each name of `scope-records.ts`.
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
