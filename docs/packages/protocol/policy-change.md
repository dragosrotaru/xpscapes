# A change of owners: the contract

This page is the contract for each program that reads or writes a change of the owners of a project: a second implementation of the protocol, the node, the companion app and the site. It gives the records, the checks in their order, the walk, the three rules about key logs, approvals and choices, and the test vectors. The guide for a person is [Change the owners](../../tooling/cli.md#change-the-owners).

The code is the reference:

- [`rotation.ts`](../../../packages/protocol/src/modules/release/_domain/rotation.ts) (`@xpscapes/protocol/rotation`): the records, the slot, `checkRotation`, `checkResolve`, `followPolicy`, `staleCheckpoint`, `releaseFields`, `approvedBy`.
- [`keylog.ts`](../../../packages/protocol/src/modules/identity/_domain/keylog.ts) (`@xpscapes/protocol/keylog`): the anchors of a key log entry, `anchoredAt`, `anchorItems`, `mergeLogs`.
- [`policy.ts`](../../../packages/protocol/src/modules/release/_domain/policy.ts) (`@xpscapes/protocol/policy`): `policyStep`, `policyOrder`, and `policyProblem` (the one canonical form of a policy).
- [`release.ts`](../../../packages/protocol/src/modules/release/_domain/release.ts) (`@xpscapes/protocol/release`): `verifyRelease` with `steps`, and `firstSteps`.
- [`proof.ts`](../../../packages/scape-core/src/modules/package/_domain/proof.ts) (`@xpscapes/scape-core/proof`): the trust file, `openRelease`, `keptChains`, `readTrust`, `mergeTrust`, `acceptedTrust`.
- [`scope.ts`](../../../packages/protocol/src/modules/release/_domain/scope.ts) (`@xpscapes/protocol/scope`): the forms that every app shares: the checkpoint `ScopeCheckpoint`, its guard `checkpointMoves`, the folder name `folderName`, `roleOf`, `parseScopeTime` and `effectiveRegistryDeadline`. The records of a scope are in [Scopes](scope.md).

Each function is pure. Use these functions. Do not write a second walk.

See [The node](#the-node) for storage, replication and the decisions a server operator can make.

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

### A key log entry

Each device key signs the first entry. An entry after the first one is a ROTATION: it is signed by the rotation key that it reveals and by each device key that it ADDS, a key of its `devices` that is not in the `devices` of the entry before it. A key that an older entry held and a later entry removed is added again, so it signs again. An entry that only removes devices or only approves needs the rotation key alone, so a person who lost a device can still recover. Each signature is over the exact bytes of the entry, in the namespace `xpscapes-keylog@1`, with presence and verification for a hardware key. The signers of a rotation are the rotation key, then each added key in the order of `devices`. The number of signatures must be the number of signers, and each signer must have a good signature among them. So a person can list a device key only when its holder signed that entry (proof of possession).

The rotation keys and the device keys of one log never meet, for the whole life of the log. A key that is or was a device key cannot rotate the log. An entry cannot list as a device the rotation key that it reveals, or a rotation key that an earlier entry revealed. Else one signature could stand for the rotation key and for an added device.

An entry names a device key one time. One key twice would be a signer twice, and a junk signature could fill its second place.

Each key has ONE spelling. `readPublicKey` reads the key blob of a line in its one form and refuses each other form, also inside a signature: the type name `ssh-mldsa44-ed25519@openssh.com` that OpenSSH 10.5 wrote for the hybrid key (the protocol knows only `ssh-mldsa44-ed25519`, the name of OpenSSH 10.6 and later), a P-256 point that is not uncompressed (65 bytes, first byte `0x04`) or not on the curve, a curve other than `nistp256`, an Ed25519 point that is not canonical or that has a small order (also the Ed25519 half of a hybrid key), and a key blob with bytes after its last field. A point of small order is no key: any person can make a signature that checks with it. The line itself can have a comment, other spaces or other base64 padding; `keyLine` gives its one form, the type, one space and the base64 of the blob with padding. A device line and the revealed rotation key of an entry must be that form. So two keys are the same key when their key lines are equal, in each rule that compares keys. The texts of the door:

- `The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.`
- `A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.`
- `The P-256 point is not on the curve.`
- `The key uses a curve that is not allowed.`
- `The Ed25519 key is not in its one canonical form.`
- `The Ed25519 key is a point of small order. Any person can sign for it.`
- `An Ed25519 key must have 32 bytes.`
- `The hybrid key has the wrong size.`
- `The key has bytes after its end.` and `The key is cut short.`
- `The key does not have the type of its line.`
- `The key is not base64.` (the base64 of the line does not decode)

A runtime whose WebCrypto cannot check ML-DSA-44, as an older browser, gives the reader a check of its own with `provideMldsa44(verify)` from `@xpscapes/protocol/sshsig`; the reader calls it only when there is no native check, after a good Ed25519 half, with the ML-DSA-44 public key, the signed bytes, the ML-DSA-44 signature and the context. Only a result of `true` makes the post-quantum half good and only `false` makes it bad; each other value, a throw or a rejected promise gives `unsupported` (`This reader cannot check the post-quantum half yet.`). The check can be given one time, before the first check of a hybrid signature in that runtime, and a later call throws, so an answer of the reader never changes after it was given.

The limits: a log has at most 128 entries (`MAX_LOG_ENTRIES`). An entry has at most 65,536 bytes (`MAX_ENTRY_BYTES`), 16 signatures (`MAX_ENTRY_SIGNATURES`, so a rotation adds at most 15 devices at once) of at most 32,768 characters each (`MAX_SIGNATURE_TEXT`), 16 device keys (`MAX_ENTRY_DEVICES`) and 16 next rotation keys (`MAX_ENTRY_NEXT`). `verifyLog` checks them before any hash or signature.

#### Each signature has ONE form

Each signature text has one spelling, as each key has one. `signatureForm(text)` from `@xpscapes/protocol/sshsig` is true only for that form. It is pure: it uses no key, no message and no clock. Each reader of the protocol (the TypeScript reader, the Rust reader, the companion app and the node) must give the same answers.

The armor. The text is exactly `armorSignature(blob)` of its own decoded blob, byte for byte:

```
-----BEGIN SSH SIGNATURE-----
<standard base64 of the blob, "=" padding, unused bits zero, in lines of 70 characters; the last line has 1 to 70>
-----END SSH SIGNATURE-----
```

Each line ends with one LF, also the END line. So each of these is NOT the form: CR LF or CR, another line length, no final LF or two, an empty line, a space, a tab or any other character, text before BEGIN or after the final LF, a second block, missing padding, padding bits that are not zero, and the URL alphabet. `ssh-keygen -Y sign` always writes this form. `signatureBlob(text)` gives the blob of a text in the armor form (it does not look inside the blob), else nothing. With `armorSignature` a program can keep a signature as raw bytes and write the one text again.

The blob. The 6 bytes `SSHSIG`, the version 1 as a 32-bit number, then the strings public key, namespace, reserved, hash name and signature, and no byte after. The signature field is the string type name, then the body of that type, and no byte after:

| Type name | Body | Rule |
| --- | --- | --- |
| `ssh-ed25519` | a string of exactly 64 bytes | S < L |
| `sk-ssh-ed25519@openssh.com` | a string of exactly 64 bytes, a flags byte, a 32-bit counter | S < L |
| `sk-ecdsa-sha2-nistp256@openssh.com` and `ecdsa-sha2-nistp256` | a string with the integers r and s and no byte after; for the `sk-` type then a flags byte and a 32-bit counter | the integer rule |
| `ssh-mldsa44-ed25519` | a string of exactly 2420 + 64 bytes | the last 64 bytes are the Ed25519 half: S < L |
| another name | not examined here | the reader refuses the type later, with its own text |

- S < L: S is the last 32 bytes of an Ed25519 signature as a little-endian number, and L is the order of the Ed25519 group, 2^252 + 27742317777372353535851937790883648493. A signature with S + L in place of S is refused.
- The integer rule (P-256, n is the order of the curve): r and s are each a minimal positive SSH integer (RFC 4251 `mpint`): at least 1 byte, the top bit of the first byte is 0, and a first byte 0x00 only when the top bit of the next byte is set. Also 1 <= r <= n - 1 and 1 <= s <= (n - 1) / 2 (a low s). A signature with n - s in place of s is good for ECDSA; it is a second spelling of one signature. `ecdsa-sha2-nistp256` is not an allowed key type: the rule names it only so that the form and a later decision cannot disagree.

The values of the namespace, the reserved field and the hash name are not part of the form. The reader compares them after the form check, with their own texts.

The one text. `verifySignature` checks the form FIRST. A text that is not in the form gives `invalid` with `The signature is not in the form that ssh-keygen writes.` (`SIGNATURE_FORM_TEXT`). Then come, in this order and with their texts: `The signature is from another key.`, `The signature is for another purpose.`, `The signature has data in a reserved field.`, `The signature uses a hash that is not allowed.`, the texts of the key door, the text of the old hybrid name, `The signature and the key have different types.`, then the checks of the type.

Names are bytes. The reader decodes no text inside a signature blob. It compares the namespace, the hash name and the type name of the signature as bytes with the bytes of the expected word. So a name that is not UTF-8 gets the text of its own comparison, never a sentence of the runtime. An empty namespace gives `The signature is for another purpose.`

These texts no longer exist for a signature, because the one text answers first: `There is no signature block.`, `The signature is not base64.`, `The block is not an SSH signature.`, `The signature has a version that is not known.`, `A number of the signature is too large.`, `The hybrid signature has the wrong size.`, `The signature is cut short.` and `The signature has bytes after its end.` (The same last two sentences for a KEY stay: the key door did not change.)

A record that holds signature texts in its own bytes checks each one with `signatureForm` when it decodes the record, with the refusal text that it had before for a bad shape:

- a change of owners (`decodeRotation`), for each join: `The record does not have the fields of a change of owners.`;
- a checkpoint, for each signature item: `A signature of the checkpoint does not have the fields person, keylog, key and signature.`

So a record with a second spelling of a join does not decode, and it has no ID that a reader takes. The limits do not change: a signature text has at most 32,768 characters, and the check of the limit comes before the form.

`canonicalSignature(text)` is for a FRESH signature that THIS computer just made: the output of `ssh-keygen -Y sign`, or of a signer of the companion app. It takes the BEGIN line, base64 lines of any length, the END line, LF or CR LF, and a final line end or none. It decodes the strict base64, reads the blob, and for the two P-256 type names it writes r and s again as minimal positive integers, with n - s in place of a high s. It refuses a negative integer. It also refuses an s that is n or more, because n - s is then not a positive integer. It gives `armorSignature` of the result. It throws `The signer did not write an SSH signature in a known form.` (`SIGNER_FORM_TEXT`) when the input is not such a text or the result is not in the form. NEVER use it on a text of another person (a join of another owner, a proof, a key log that you received): a change of those bytes changes an ID. A reader refuses such a text, and nobody repairs it.

What a person must know. About half of the P-256 signatures that `ssh-keygen` makes have a high s. The creator tool writes each signature that it gets from `ssh-keygen` in the one form, so sign with the tool. A signature that you make by hand with a P-256 key (`sk-ecdsa-sha2-nistp256@openssh.com`) is refused about half of the time. `ssh-keygen -Y verify` still says "Good" for the form that the tool writes. These numbers come from software keys: a hardware key chooses its own s, and nobody measured one.

The leaves of a checkpoint tree. `merkleRoot`, `inclusionProof` and `verifyInclusion` take a list of ID TEXTS. A leaf is the SHA-256 of the byte 0x00 and the UTF-8 bytes of the text. The code puts no other rule on a leaf: it does not check the prefix of the text, and `verifyCheckpoint` checks only `size` (at most 65,536) and the form of `root`. No code of the protocol, the creator tool or the node builds a tree from records today. The IDs that a tree can name, and what each one covers:

- `stmt1:` of a change of owners (`policy-rotate`): `recordId('stmt1', bytes)` of the WHOLE record, with its `joins`. So a checkpoint that names this ID covers each join and its signature text, byte for byte. Each such join is in the one form, because the record does not decode otherwise.
- `stmt1:` of a resolve record (`policy-resolve`): the whole record. It holds no signature, but `keep` and `drop` hold IDs of changes, so it covers the joins of those changes through their IDs.
- `stmt1:` of a release record: the record bytes only. The signatures of the release are outside the record, so the ID does not cover them. The first release under a new version names the ID of its change in `policyRotation`, so it covers the joins of that change through that ID.
- `keylog1:` of a key log entry: the entry bytes only. The signatures of the entry are outside the entry, so the ID does not cover them. An entry that anchors a change holds the ID of the change in `anchors`, so it covers the joins of that change through that ID.
- `stmt1:` of a checkpoint: the 8 fields only. Its signature items are outside the record.
- `stmt1:` of a signed people record (`people/records`): the signed bytes only. The signature is outside them.

#### The one order of the checks of an entry

`verifyLog` refuses a log of more than 128 entries before it reads one: `The key log has more than 128 entries.` (`at` is 128). Then it checks each entry in this order and gives the text of the FIRST check that fails, with the number of the entry (`at`). A second implementation keeps this order and these texts.

1. The bytes: at most 65,536. `An entry of the key log is too large.`
2. The signatures: at most 16, `An entry has more than 16 signatures.`; then each at most 32,768 characters, `A signature of the entry is too long.`
3. The form: the bytes decode to the fields of an entry (also the form of `anchors`, below). `The entry does not have the fields of a key log entry.`
4. The sequence: `seq` is the number of the entry, `The entry has the wrong number.` The first entry anchors nothing, `The first entry cannot anchor a record. Only a rotation key can.`, and is an inception with no `previous`, no `reveal` and an empty `retain`, `The first entry must be an inception with nothing before it.` A later entry is a rotation that names the entry before it and reveals a key, `A later entry must be a rotation that names the entry before it.`
5. No empty list: `An entry needs device keys, next rotation keys and suites.`
6. The lists: at most 16 device keys, `An entry names more than 16 device keys.`; then at most 16 next rotation keys, `An entry names more than 16 next rotation keys.`
7. No device key twice (the texts compared as they are; check 9 refuses each text that is not a key line): `An entry names one device key twice.`
8. The suites: each is a known key type, `The suite <suite> is not known.`, and a device of the entry has it, `No device can sign the suite <suite>.`
9. The devices: each is a key in its one form (else the text of the door, above), each is its key line with no comment, `A device key must be a .pub line with no comment.`, and none is a next rotation key of the entry, `A device key is also a next rotation key.`
10. A rotation only: the revealed key is in its one form (else the text of the door), it is its key line with no comment, `A rotation key must be a .pub line with no comment.`, and the entry before committed to it, `The rotation key was not committed in the entry before. A device key cannot change the log.`
11. A rotation only: `A key that is or was a device key cannot rotate the log.`
12. A rotation only: `The rotation key of an entry cannot be one of its device keys.`
13. A rotation only: `A key that rotated the log cannot be a device key.`
14. No record anchored in two entries: `The key log anchors one record twice.`
15. The number of signatures equals the number of signers: `The entry has the wrong number of signatures.`
16. Each signer has a good signature: `A signature of the entry is missing or bad.` A signature that this reader cannot check (the post-quantum half in an older browser) gives `cannot-verify` with its reason.

A log with no entry gives `The log is empty.`

#### The anchor in a key log entry

An entry can have the field `anchors`: 1 to 64 items `{ id: STMT, slot: SLOT }`, each with exactly these two keys, sorted by `id`. An entry without anchors has 9 keys; an entry with anchors has 10. `[]` is refused. Each form error gives `The entry does not have the fields of a key log entry.` An anchor in the first entry and one ID in two entries are refused in checks 4 and 14.

A thief of a device cannot approve: a device key never writes an entry alone. A device removal never changes an anchor. The creator tool writes an entry that only approves: it copies `devices` and `suites` from the entry before it, names the same `next` (or the keys of `--recovery`) and has `retain: []`.

### The change record `policy-rotate`

At most 65,536 bytes (`MAX_ROTATION_BYTES`). Exactly 13 keys:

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
| `carryDelegations` | 0 to 64 items `{ project, branch, tip }` (`MAX_CARRY`), each with exactly these 3 keys. `project` is a role project: `software:<name>` or `registry:<name>`. `branch` is a name. `tip` is STMT. The items are strictly ascending by `project`, then `branch`, compared as UTF-8 bytes, so one place is in the list one time. `[]` when no scope goes on. |

Every change has the key `carryDelegations`, also a change of a project with no scope. A change of a root place names in it each scope chain that goes on after the change: the scope (`project` and `branch`) and the last grant or revoke of the chain (`tip`). The walk of owners checks only the form of the list. The reader of scopes uses the list. The role of a project is `roleOf(project)` of [`scope.ts`](../../../packages/protocol/src/modules/release/_domain/scope.ts) (`@xpscapes/protocol/scope`): the prefix `software:` or `registry:` and a name of 1 to 64 characters. The first character of the name is `a-z` or `0-9`. The other characters are `a-z`, `0-9`, `.`, `_` or `-`. The form check and the reader of scopes use this one function.

The join bytes are the record with `joins: []`. A new owner signs them with SSHSIG, namespace `xpscapes-policy-rotate@1` (`ROTATION_NAMESPACE`), application `ssh:xpscapes`, with presence and verification. The record with `joins: []` is the proposal. A change is for ONE branch: a project with several branches makes one change for each branch, and one approving entry can anchor each of them.

Decode refusals: `The change of owners is too large.`, `The record does not have the fields of a change of owners.`, `The next policy is not valid. <reason>`. A fault in `carryDelegations` gives the same text as each other fault of the form: `The record does not have the fields of a change of owners.`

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

`{ project, branch, policy, logs, changes, follow, root, heads, checkpoint? }`. One form for every place, for scape-core and the creator tool. No reader of an older form exists.

| Field        | Rule                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy`     | The FIRST policy of the branch, with no `version`. Else `The trust file must hold the first policy of the project.`                                          |
| `logs`       | At most 64 key logs of any persons, one for each person. Each one is TRUSTED. A caller with offered copies merges them first (`mergeTrust`). Else `The list logs of the trust file holds more than 64 key logs.` or `Unexpected or duplicate key log.` |
| `changes`    | Required: at most 192 base64 records (`MAX_TRUST_CHANGES`, 3 times the 64 records of one walk), each at most 87,384 characters. `[]` when the owners never changed. Else `The list changes of the trust file holds more than 192 records.` or `A record of the list changes is not a base64 text of at most 87384 characters.` |
| `follow`     | Required: at most 16 STMT, sorted. The choices of the person of the reader. `[]` when there is none. Else `The list follow is not valid. It holds at most 16 statement IDs, sorted.` |
| `root`       | Required: `null` on a plain place. On a scope: exactly `{ project, branch, chain }`, the root place and the ID of its first policy (a `policy1:` ID). Else `The root of the trust file is null, or exactly project, branch and chain.` |
| `heads`      | Required: `[]` on a plain place. At most 16 items (`MAX_TRUST_HEADS`), each exactly `{ bytes, signatures }`: base64 bytes and 1 to 16 signatures `{ person, key, signature }`. Else `The list heads of the trust file holds at most 16 heads of the form bytes and signatures.` A trust with `root: null` and a head: `A trust file with no root holds no heads.` |
| `checkpoint` | Optional: exactly `{ id: STMT, sequence, rotation: STMT or null, segment }`. `rotation` is the change that made the policy of the accepted release. `segment` is `null` when `root` is `null`, and a STMT (the grant of the release) when `root` is set. Else `Invalid checkpoint.` |

A trust text is at most 2 MiB. The limit of 64 logs comes first: about 20 changes with 3 new owners each, or about 60 changes with 1 new owner each.

Other texts of scape-core, the same for each reader:

- a field is missing or unknown: `The trust file must have the fields project, branch, policy, logs, changes, follow, root and heads. It can have checkpoint.`
- a text that is not JSON: `The trust file is not valid JSON.` or `The proof file is not valid JSON.` The text never holds an excerpt of the file.
- bad base64: `The list logs of the trust file holds a key log that is not base64.` or `The proof file holds bytes that are not base64.`
- a text above 2 MiB: `The verification file is too large.`

A trust file or a checkpoint made before this change has no root, heads or segment, so it does not open. Verify the release again and accept it: xpscapes verify --accept.

#### A trust file under a root

This version reads a trust file with a `root` by its form only. It never gives such a trust to the plain reader. `openRelease`, `readTrust` and `mergeTrust` refuse it first, before they read a signature or a record: `This place is under a root. This version of the program cannot check it yet.` (`UNDER_ROOT` of `@xpscapes/protocol/scope`). Each command and page that uses such a trust gives the same text and writes nothing. A project with a role prefix and `root: null` is read as a plain place, as before.

### The checkpoint of a reader

The checkpoint has one form everywhere: exactly `{ id, sequence, rotation, segment }` (`ScopeCheckpoint` of `@xpscapes/protocol/scope`). `segment` is `null` on a plain place. On a scope it is the STMT of the grant that covers the release. The plain readers, `followPolicy` and `verifyRelease`, take only `segment: null`. Both use one function for the form, `checkpointForm` of `@xpscapes/protocol/rotation`: exactly the 4 keys, `id` a STMT, `sequence` a safe integer of 0 or more, `rotation` a STMT or `null`, and `segment` `null`. The trust file of a plain place uses the same function. A checkpoint with another `segment`, with no key `segment` or with one more key does not have this form: each reader gives its text for a checkpoint of a wrong form (see the walk and row 1 of `verifyRelease`). At both readers a checkpoint that is `null` and no checkpoint mean the same: no checkpoint.

A reader stores the last accepted release of a branch with 9 fields: `id`, `sequence`, `manifest`, `updatedAt`, `project`, `branch`, `policy`, `rotation` and `segment`. `policy` is the ID of the policy of the step whose `rotation` the file names. A reader refuses a file where these two disagree. A file of 8 fields, made before this change, does not open.

#### The guard of a checkpoint

`checkpointMoves(stored, next)` is the one rule for each writer of a checkpoint of an accepted release: `writeCheckpoint` of the creator tool (also from `publish`), `acceptedTrust` of scape-core and the store of the companion app. It is pure. It gives `null` when `next` may replace `stored`, always when `stored` is `null`. Else it gives the first text of this list that applies:

1. One of the two has `segment: null` and the other has not: `A checkpoint under a grant cannot become one without a grant, or the other way.`
2. `next.sequence` is lower: `You accepted release <stored.sequence> of this branch already. Release <next.sequence> is older and cannot replace it.`
3. The same `sequence`, and any other key differs: `You accepted another release <stored.sequence> of this branch already. Two releases with one number are a conflict: ask the owners.`
4. The same `segment`, `stored.rotation` is set and `next.rotation` is `null`: `You accepted a release under a change of owners. A release under the first policy cannot replace it.` A new `segment` can set the rotation to `null`.

Texts 2 and 3 are the texts of the creator tool before this change. Texts 1 and 4 are new. The same checkpoint again is allowed: the file stays. A reset (`xpscapes verify --reset`) moves the checkpoint back and does not pass through the guard.

## The slot

`slotOf(record)` is `slot1:` and the SHA-256 hex of `encodeRecord({ kind, project, branch, chain, version, after })`: the kind, the project, the ONE branch, the chain (the ID of the first policy), the version and the record before. For a change, `after` is `previousRotation` (the change before). For a resolve, `after` is `previousPolicy`. An anchor item counts for a record only when its `slot` is `slotOf(record)`. So each reader sees from one key log alone which approval an owner gave first for one place of one branch. A change for another branch has another slot, so it never touches an approval for this branch.

The slot holds the chain. One branch can have two first policies: for example an old team and a new team. A person can be an owner in both chains. Her approval of a change in one chain does not use up her approval in the other chain, because the two changes have two slots.

## The checks in order

`Need` is `{ kind: 'keylog', person, after? }`, `{ kind: 'change', version }` or `{ kind: 'record', id }`. Each answer is `valid`, `invalid` (a forged or wrong record), `cannot-verify` (the reader lacks evidence, with `need`) or, for the walk, `conflict`. Form checks come before evidence checks. The reason texts are exact; the code holds each one.

### `policyStep(before, next)`

Each `invalid`, the first hit wins:

1. `before.requireAttested` and not `next.requireAttested`: `The change turns off requireAttested. A change can never turn it off.`
2. The same for `requireSourceTree`.
3. `before.forbidGuardians` absent and `next.forbidGuardians === false`: `The change allows guardians. A change can never allow them again.`
4. The same owners, threshold, `requiredSuites`, flags and `headSigners`: `The change does not change the policy.` A change of only `headSigners` is a change.

A policy is canonical: `policyProblem` refuses owners or suites that are not sorted and `requiredSuites: []`. Warnings: `The number of owners who must sign a release goes down from <a> to <b>.` and, for each suite that goes, `The policy no longer needs a signature of the type <s>.`

### The head signers of a policy

A policy can have the optional field `headSigners`: `{ owners, threshold }`, with exactly these 2 keys. `owners` is 1 to 16 PERSON (`MAX_HEAD_SIGNERS`), sorted. `threshold` is a whole number from 1 to the number of head signers. The field names the persons who sign the heads of the scopes of a root place. The walk of owners checks only the form of the field. An owner of the same policy is never a head signer. `policyProblem` gives these texts:

- not an object with exactly `owners` and `threshold`: `headSigners is not an object with exactly the fields owners and threshold.`
- not 1 to 16 distinct key log IDs: `The head signers are not 1 to 16 distinct key log IDs.`
- not sorted: `The head signers are not sorted by their UTF-8 bytes.`
- a threshold out of bounds: `The threshold of the head signers is not a whole number from 1 to the number of head signers.`
- an owner of the same policy as a head signer: `headSigners: an owner cannot sign heads`

`policyRecord` writes `headSigners` into the record of the policy. So the head signers are part of the policy ID: two policies that differ only in `headSigners` have two IDs. A policy with no `headSigners` has the same record and the same ID as before this field existed. Each reader and writer of a policy keeps the field: `readOwnerPolicy`, the type `OwnerPolicy`, the policy reader of the creator tool and the trust file of scape-core.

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
| 10  | for each suite of the head and of `next.requiredSuites`: one join with a device of that type AT the named head and a valid signature, with a key that counts (see [one device key, one person](#one-device-key-one-person)) | else `invalid` `The new owner <p> did not sign the change with a device for each suite.`, after the sentence of each shared key |
| 11  | the owners of `before` whose anchor COUNTS reach the threshold                                                                       | else `cannot-verify` `<c> of <t> owners of the policy before approved the change in their key logs.` and the needs (see [the second approval](#the-second-approval-of-an-owner-rule-l2)) |

Checks 8 to 10 run for each new owner, in the order of their IDs. Each good join of a new owner takes part in check 10, also a join of a suite that this owner does not need. A device key with good joins for two or more new owners who each have a good join for each suite counts for none of them. Each sentence of such a key uses the words `new owners`. The first `invalid` answer wins over `cannot-verify`; else the answer is `cannot-verify` with the needs of all. A signature that this reader cannot check gives `cannot-verify` with the reason of the SSHSIG check. A join is checked only against the head that it names. When all checks pass, the answer is `valid` with the next step: `{ version, policy: { id: policyId(next), ...next }, rotation: <ID>, cut, warnings }`.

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
   - a checkpoint that is not exactly `{ id: STMT, sequence: safe integer >= 0, rotation: STMT or null, segment: null }`: `The checkpoint of the reader is not valid.` A checkpoint with a `segment` that is not `null`, or with no key `segment`, gets this text.
   - a `logs` map whose key is not the person of its log, or a log that is not in the form of a state of `verifyLog`: `The key logs of the reader are not a map of each person to their key log.`
   - records that are not a list: `The records of the reader are not a list.`
   - a project or branch that is not a name in the form NFC: `The project or the branch of the reader is not a name in the form NFC.`
2. More than 256 records (`MAX_RECORDS`, junk included): `cannot-verify` `The reader got more than 256 records of changes of owners. This is the limit. Remove the owners files that do not belong.` Else ignore each record that does not decode, each record of another project or branch, and each record whose `chain` is not the ID of the first policy. Junk never stops a reader. The records of another chain of the same branch are junk for this walk: they do not use its limit of 64.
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

   Each text ends with ` Releases after release <E> are not valid. Run xpscapes verify --reset to go back to release <E>.` `reset` is `{ id: effectiveAfter, sequence: from - 1, rotation: <previousRotation of C>, segment: null }` of the lower of the cut of `C` and the cut of the step at the version of `C`; it is `null` when that cut starts at release 0, and then `<E>` is `none`.
6. A rival that comes after the reader walked on gives `conflict` until the person chooses. A choice that is not a rival does nothing. A later valid resolve decides before a choice.

### `verifyRelease(bytes, signatures, { steps, logs, checkpoint?, expected?, later?, pending?, candidates?, records?, counted? })`

`steps` is the walk; `steps[0]` is the first policy. `pending` and `candidates` come from the walk, and `records` are the records that the walk read (rows 11b and 14 read them for their texts). `later` here is one chain in order, the next release first: `openRelease` finds the chains. The answer gains `policy`, `rotation`, `warnings` and `need`. Signatures are checked over the raw bytes before the record is read, with one exception in row 4. `counted` gets the count of row 15 and does not change the answer: `owners`, the owners that the count counted in the order of the policy of `T`, and `keys`, the items (a person and a key line) that take part in the rule one device key, one person. The count reads `later` only when it can change the answer, so a tool that lists each owner who approved sets the threshold of each step to its number of owners. A check that stops before row 15 does not call it.

| #   | Check                                                                                       | Answer                                                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | size, at most 64 signatures, at most 65 steps, each policy, the checkpoint form with `rotation` and `segment: null` | `invalid` `The release record is too large.`, `The release has too many signatures.`, `The steps of the walk are not a walk from the first policy.`, `The ownership policy is not valid.` or `The checkpoint of the reader is not valid.` |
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
| 15  | source tree, count, `later`, attested                                                       | with the policy of the step of the release: under `requireSourceTree`, a release with no `sourceTree` is `invalid` `The ownership policy needs a digest of the source tree, and the release has none.` The count uses [one device key, one person](#one-device-key-one-person) with the words `owners`: the sentence of each shared key is a warning of the answer, and when the count is below the threshold it also comes first in the reason, before `<n> of <t> owners approved it.` The releases of `later` are read when the count is below the threshold, or when a good key has signatures for two or more owners that the release names. The other checks as before. The digest itself: [tree1](tree1.md). |
| 16  | verified                                                                                    | `policy`, `rotation`, the warnings of the steps after the checkpoint, the `follow` warning of each step, the sentence of each shared key; and when a candidate of the next version starts at or before this release, the warning `A change of owners may start at or before this release. Get the newest key logs of the owners before you trust it.` and `need`. It does not refuse. |

Row 5 also refuses a release whose `signers` name one person twice: `invalid` `The release names one signer twice.` One person names one head.

### One device key, one person

A device key counts for one person at most. In each check that counts persons, a COMPLETE person has a good signature for each suite that it needs: an owner that the release names, at the head that it names (row 15 of `verifyRelease`), a new owner (check 10 of `checkRotation`), or a signer of a witness checkpoint (`verifyCheckpoint`). Each good signature of a complete person takes part, also a signature of a suite that this person does not need. A device key with good signatures for two or more complete persons counts for none of them. Keys are compared as key lines (`keyLine`): each key has one spelling, and a second spelling is refused where it is read (see [a key log entry](#a-key-log-entry)). Each of them then counts only with its other keys, so a person with a second device that no other person uses still counts through it. A person who is not complete takes no part.

The answer gets one sentence for each such key, in the order of the fingerprints:

`The device key <fingerprint> has signatures for <n> <owners | new owners | persons> (<IDs, sorted, joined by ", ">). It counts for none.`

`<fingerprint>` is the SSH fingerprint of the key in its one form: `SHA256:` and the base64 of the SHA-256 of the key blob, with no padding. A text never shows the key itself.

A key log lists a device key only when its holder signed that entry. So two persons hold one key only when they chose to share it, and a reader with every key log never removes a person who did not.

A reader can lack the key log of an owner that the release names, or the head that the release names, or the key log of a person of the roster of a checkpoint. That person can be complete for a reader that has the log. So each of its good signatures, checked with the key that it names, removes that key from the count, with no sentence. When the count then falls short, the answer is `cannot-verify` with the reason of the missing log, never `verified` or `valid`. Any party can add such a signature item, so a reader that lacks a log can give `cannot-verify` until it gets that log.

The head (`keylog`) of a signature item of a checkpoint is not signed: any party can copy a good signature with another head of the same log. So a person counts at the latest head whose signatures have each suite that it needs, and the signatures of other heads never mix in. A copy with another head removes nobody.

`verifyCheckpoint` takes the option `roster`: the persons that the reader accepts as witnesses, at most 4,096 key log IDs. A person who is not in it and is not the author never counts and takes no part. With no roster, each person of `logs` can count, so the caller gives only the key logs of the author and of the persons that it trusts as witnesses. A roster that is not a list of at most 4,096 key log IDs is refused: `The roster is not a list of at most 4096 key log IDs.`

### `staleCheckpoint(steps, checkpoint)`: the one rule of row 7

The checkpoint is on step `c` (the step with its `rotation`), and its `sequence` is at or past the `from` of step `c + 1`. The answer is `{ reason, reset }`: `reason` is the text of row 7, and `reset` is `{ id: effectiveAfter, sequence: from - 1, rotation: <the rotation of step c>, segment: null }` of the cut of step `c + 1`. `reset` is `null` when that cut starts at release 0; the text then names release `none`. The function gives nothing for no checkpoint, for a checkpoint that is on no step (step 5 of the walk answers it) and for a checkpoint before the next cut. `verifyRelease` row 7, `readTrust` (`stale`) and the creator tool use this one function. A pick with `follow` can make a trust whose walk is valid and whose checkpoint is stale.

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

The fields of the next release on the top step `T`. `last` is the last accepted release `{ id, sequence, rotation }` (a checkpoint can be given) or `null`. The answer has `policy` (the ID of the policy of `T`) and `policyVersion` from version 2. When `last.rotation` is the rotation of `T`, there is no `policyRotation`. When the next sequence is the `from` of `T` and `last` is its `effectiveAfter`, `policyRotation` is the rotation of `T`. Else it throws `The change of owners starts after release <E>, but the last accepted release is <C>. Make a resolve record that drops the change, then propose it again.`

## The reader of scape-core

### `openRelease(data, proof, trust, pin?, { later?, chosenHere? })`

1. Read the proof `{ bytes, signatures }` (at most 64 signatures) and the trust file. A trust with a `root` stops here: `This place is under a root. This version of the program cannot check it yet.` Each log of the trust file is TRUSTED, so `openRelease` does not merge: a caller with offered logs or records calls `mergeTrust` first.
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

Both refuse a trust under a root first (see [a trust file under a root](#a-trust-file-under-a-root)). The key logs and the records of the trust are TRUSTED: they are its own content. `offered.logs` (`{ log, source }`, `log` in the JSON form of one log of a trust file) and `offered.changes` (`{ record, source }`, `record` in base64) are OFFERED: from a node, a file or a program. Offered material can never stop a reader. Only the trust's own content can break a limit of a trust file.

The limits before any work are plain refusals, because the caller chose that input:

- `offered` is not an object: `The offered logs and changes are not an object.`
- `offered.logs` is not a list: `The offered key logs are not a list.` More than 128 copies: `The list of offered key logs holds more than 128 copies.`
- `offered.changes` is not a list: `The offered changes of owners are not a list.` More than 256 records: `The list of offered changes of owners holds more than 256 records.` One record above 87,384 characters: `An offered change of owners is larger than 87384 characters.`

The work:

1. Key logs. Each offered copy in the right form is checked with `verifyLog` in a fixed order: the copies of the persons of the trust first, then the other persons by their ID, a longer copy first. One copy from two sources is checked one time. At most 2,048 entries of offered copies are checked in one call (`MAX_OFFERED_ENTRIES`): a copy past that bound is ignored. Then `mergeLogs` (L1) with the logs of the trust as the trusted copies.
2. Records. An offered record goes on only when it decodes as a change or a resolve for the project, the branch and the chain of the trust (its `chain` is the ID of the first policy of the trust), and the trust does not hold it (by ID). Each other one is ignored before any limit counts it: junk, another project, branch or chain, a copy. So records of another chain never fill a trust file, as they never fill the walk.
3. Priority. Offered material is taken by groups, each group in the order of the IDs, up to 64 records of the place and chain of the trust (the limit of one walk), 64 key logs and 2 MiB of JSON text. An item that does not fit is left out, and the next one is tried.
   1. Each longer copy of a trusted log that `mergeLogs` takes. It adds no log.
   2. Each offered record on the path: a log of an owner on the path anchors it (an owner of the first policy, or of the `next` of a change of the trust or of a record of this group), or a resolve of the trust or of this group names it in `drop` or `keep`. Then each other offered record that a merged log anchors or that a held or offered resolve names.
   3. The log of each new person who is an owner of the first policy, or of the `next` of a change of the trust or of a record that group 2 took.
   4. Each other offered record of the branch.
   5. Each other new log.
4. The rest is counted, never refused: `changesAdded` (the offered records that the trust took), `changesIgnored` (each other offered record, junk included) and `logsIgnored` (each offered copy that is not in the form, that `verifyLog` refuses, that is past the bound of entries, or whose person did not fit). A copy that differs from a trusted copy is in `forked`.

`mergeTrust` answers `{ trust, forked, changesAdded, changesIgnored, logsIgnored }`. `trust` is the trust file text with the logs and records that it took: a reader that accepts a release under it trusts them from then on.

`readTrust` gives the walk of a trust as data, with no release. It merges `offered` first, as `mergeTrust` does. It throws only for a trust that does not have the form, for a breach of the limits of `offered` before work, and for a first policy that is not `first`: `The trust file starts at the first policy <id>. You expect the first policy <first>.` The answer holds `walk`; `changes`, a view of the change of each step; `rivals`, each rival at a conflict, or with a valid walk each rival of a pick (`chosen` for the pick); `forked`; the three counts; `stale`, the answer of `staleCheckpoint` for a valid walk, else `null`; and `trust`, the merged trust text. Each view of a change also has `carryDelegations`, the list of its record (`[]` when none), and `headSigners`, the head signers of its next policy (absent when that policy names none). A view holds only the records of the chain of the trust: a record of another chain is in no view and counts for no approval. Each view of a change or a resolve has `sources`: `trust` for a record of the trust itself, and the source of each offered copy of the record, sorted, each one time. In a source, each control character and each direction mark becomes `?`, and a source has at most 300 characters (then `…`).

## The three rules in plain words

- **L1, the copy that you trust.** A reader keeps the copy of each key log that it trusts. It takes an offered copy only when that copy continues the trusted copy. A copy that differs is ignored, and the reader shows a warning. With no trusted copy and two copies that differ, the person has no key log at this reader.
- **L2, the first approval counts.** The first anchor of an owner in a slot counts, read from the key log of that owner alone. A second anchor in the same slot never counts, also when the reader does not hold the first record. Two anchors with one slot in one entry: neither counts. The one exception: a resolve that drops the first record, which that owner approved between the two anchors, which is for the same place and valid without the exception, and for which the reader holds each dropped change and the owners of the `next` of each dropped change approved the resolve at their threshold, valid or not. So an owner can stop only their own approval from counting, and each reader with that copy of the log gives the same answer. See [the second approval](#the-second-approval-of-an-owner-rule-l2).
- **L3, the person chooses.** Two valid changes (or resolves) of one version stop each reader at `conflict`. A resolve that the owners of both changes approve decides for each reader. Else the person of each reader, or the operator of a node, chooses one with `follow`. No program and no node chooses by itself.

## Test vectors

- [`policy-rotation-v1.json`](../../../packages/protocol/test-vectors/policy-rotation-v1.json) holds the key logs, records and first policies of each case, and for each case the input of a reader (`trusted`, `offered`, `records`, `follow`, `checkpoint`) and the answers of `mergeLogs`, `followPolicy` and, in some cases, `checkRotation` or `checkResolve`. Entries and records are csexp1 in hex. The cases cover L1, L2, L3, refusals of the change and the resolve, the first policy checks, the limit of 64 records, a change with `carryDelegations`, two chains of one branch (each slot holds its chain, and 64 records of the other chain do not use the limit of the walk), a device key that two new owners share (with and without own second devices), checkpoints of a wrong form (`The checkpoint of the reader is not valid.`: a `segment` that is not `null`, no key `segment`, a missing key, one more key, an `id` that is no STMT, a `sequence` that is no safe integer of 0 or more, a `rotation` that is neither a STMT nor `null`), and a checkpoint that is `null` with the answer of no checkpoint. A case with no checkpoint has no field `checkpoint` in its input. Each checkpoint of a good form and each `reset` of the walk has the 4 keys `{ id, sequence, rotation, segment }`. Its key logs add devices with the signature of each added key; two of them are at the limits of an entry (16 device keys and 16 signatures, 16 next rotation keys). `refusedLogs` lists key logs that `verifyLog` refuses, each with `name`, `about`, `log` (its entries, in the form of `logs`) and the exact `reason`: an added device with no signature, the signature of the rotation key twice, the reveal as a device, an earlier reveal as a device, a device twice, each limit of an entry one above its edge (and the edges of the bytes and of the size of a signature, where the next check speaks), a log of 129 entries, the hybrid type name of OpenSSH 10.5, and one P-256 key with its point compressed. [`rotation-vectors.test.ts`](../../../packages/protocol/src/modules/release/_domain/rotation-vectors.test.ts) reads it.
- [`release-policy-v1.json`](../../../packages/protocol/test-vectors/release-policy-v1.json) holds the reader walks (`readers.steps`) and cases for rows 2 and 6 to 14 of `verifyRelease`, row 11b included (`policyVersions`). Each checkpoint of a good form has the 4 keys `{ id, sequence, rotation, segment }`. The cases of row 1 give the same checkpoints of a wrong form as `policy-rotation-v1.json` gives to `followPolicy`, each with `The checkpoint of the reader is not valid.` One case has a checkpoint that is `null` and gives the answer of the case before it, which has no field `checkpoint`. `refusedReleases` gives each refused record with its reason, also a release that names one signer twice. `policies` holds two policies that differ from `two of two` only in `headSigners`, each with its own ID; `policyProblems` holds the refusals of `headSigners`.
- [`scope-v1.json`](../../../packages/protocol/test-vectors/scope-v1.json) holds the forms that every app shares: `folders` (`{ id, folder }`, the answers of `folderName`), `roles` (`{ project, role }`, the answers of `roleOf`: `software`, `registry` or `null`), `checkpointMoves` (`{ name, stored, next, refusal }`: each rule of the guard on each side; `refusal` is the exact text, or `null` when the move is allowed) and `deadlines` (`{ name, usableUntil, registry, entry, deadline }`: the answers of `effectiveRegistryDeadline` in milliseconds). It also holds the forms of the records of a scope: `grants`, `revokes`, `heads` and `bootstraps` (see [the test vectors of a scope](scope.md#test-vectors)). Its tool is [`scope-vectors.ts`](../../../apps/player/tools/scope-vectors.ts); [`scope.test.ts`](../../../packages/protocol/src/modules/release/_domain/scope.test.ts) reads it.
- [`scope-walk-v1.json`](../../../packages/protocol/test-vectors/scope-walk-v1.json) holds the shared cases of the walk of a scope and of the check of a release under it: what one reader holds, the walk, the heads that a holder keeps, and the check. See [the shared cases of the walk and the check](scope.md#the-shared-cases-of-the-walk-and-the-check).
- [`tree1-v1.json`](../../../packages/protocol/test-vectors/tree1-v1.json) holds the trees, listings and tar archives of `tree1`, the digest that `sourceTree` names, with their IDs or refusals. Its tool is [`tree1-vectors.ts`](../../../apps/player/tools/tree1-vectors.ts). See [the test vectors of tree1](tree1.md#test-vectors-and-the-second-reader).
- [`release-signed-v1.json`](../../../packages/protocol/test-vectors/release-signed-v1.json) holds signed releases of several owners: the count of row 15 of `verifyRelease`. See [Signed releases of several owners](#signed-releases-of-several-owners).

### Signed releases of several owners

The file `release-signed-v1.json` holds:

- `logs`: key logs by a label. Each has its key log ID (`person`) and its entries, each with `bytes` (csexp1 in hex) and `signatures`. Two labels can be two copies of the key log of one person: an older head and a newer head.
- `policies`: each policy by a label, with its `id`, its `record` (csexp1 in hex) and its fields.
- `cases`: each case has `name`, `about`, `logs` (the labels of the key logs that the reader holds), `steps` (the walk: the first policy alone), `record` (the release, csexp1 in hex), `id`, `signatures` (`person`, `key`, `signature`), sometimes `options` (`expected`), and `check`.

`check` is the whole answer of `verifyRelease`: `status`, the exact `reason` when the answer is not `verified`, `id`, `manifest`, `freshness`, and with `verified` also `policy`, `rotation` and `warnings`. A field that the answer does not have is not in `check`.

A reader uses the file alone. For each case:

1. Verify each key log that `logs` names with `verifyLog`. Key the states by `person`.
2. Call `verifyRelease` with the bytes of `record`, `signatures`, and the options `logs`, `steps` and the fields of `options`.
3. Compare the answer with `check`, field by field. The warnings and the sentences in a reason must be in the same order.

Each signature text has the form that `ssh-keygen` writes: the two marker lines, base64 lines of 70 characters, LF, and a final LF. Each key is an Ed25519 key, plain (`ssh-ed25519`) or hardware (`sk-ssh-ed25519@openssh.com`).

The cases cover the threshold (1 of 1, 2 of 2, 2 of 3, 3 of 3, each below its threshold), the required suites of a policy and the suites of the named head, attested keys and a source tree (each also with a short count), [one device key, one person](#one-device-key-one-person) (two and three holders of one key, own second keys, two shared keys, a shared plain key under a policy that requires the plain suite, a holder who is no owner, an owner that the record does not name, a missing key log or head of a holder, a bad signature of a holder with no log, a holder who is not complete, the signers in another order), the signers and the key logs (a signer named twice, also with two heads, an older and a newer head, a key of a later head, a removed device, a missing key log or head of an owner who does not sign, two reasons to wait), bad signatures (another namespace, other bytes, a key that is not in the log, one signature twice, one changed byte) and what the reader expects (another package, project or branch, and two or three of them at once). Each answer that is not `verified` has the exact reason of the reader. When the reader lacks the key log of one owner and the named head of another, the answer has the reason that comes first in the order of the code units of the texts. With no good signature, a missing key log of an owner gives its reason before a key that the log of an owner does not have. When the reader expects more than one other value, the reason names the first in this order: project, branch, package. [`release-signed.test.ts`](../../../packages/protocol/src/modules/release/_domain/release-signed.test.ts) reads the file.

Make the files again with their tools, never by hand. Run from the root, then format the file with oxfmt:

```sh
node apps/player/tools/policy-rotation-vectors.ts
node apps/player/tools/release-policy-vectors.ts
node apps/player/tools/release-signed-vectors.ts
```

Two runs of each tool give the same file. [`policy-rotation-vectors.ts`](../../../apps/player/tools/policy-rotation-vectors.ts), [`kept-chain-vectors.ts`](../../../apps/player/tools/kept-chain-vectors.ts) and [`release-signed-vectors.ts`](../../../apps/player/tools/release-signed-vectors.ts) make each Ed25519 key from a fixed seed (an Ed25519 signature has no random part). The one P-256 key comes from a fixed scalar and signs with a nonce from HMAC-SHA-256 of the scalar and the signed bytes, because WebCrypto and `node:crypto` sign ECDSA only with a fresh random nonce. Each tool checks each answer against the outcome of the specification before it writes. A second implementation reads the file and must give the same answers.

## What a reader stores, and what it never does

A reader stores:

- the first policy of each branch, for ever;
- each change and resolve of the branch that decodes, also a rival, as evidence;
- the trusted copy of each key log: for the creator tool, the own key log, the contacts, `logs.json` of the branch and the logs of a trust file, in this order; for the node and the companion app, the copy that it stored first, moved forward by each copy that continues it. The creator tool puts the trusted log of a person whom only an offered record names into the trust while the trust holds fewer than 64 logs and stays within 2 MiB; else it offers that copy;
- the checkpoint with `rotation` and `segment`, and the choices of its person in `follow`. The creator tool keeps them in `releases/<project>/<branch>/follow.json` of the private folder; the companion app must use the same file.

A reader never:

- takes a policy with a `version` as the first policy, or a `version` in `xpscapes.json`;
- writes its own walk, or accepts a release without `followPolicy` and `verifyRelease`;
- replaces a trusted copy with an offered copy that does not continue it. Only a person or an operator does that, after a check of the head on a channel that they trust;
- writes `follow` by itself, or takes `follow` from an owners file, a node or a trust file that a node serves;
- moves a checkpoint back by itself. Only the person (`verify --reset`) or the operator of a node does that;
- trusts a field of a record before the check of its signatures or approvals.

## The node

Each repository stores a history for each pair of project ID and release branch ID. The node checks both fields in the signed records. A Git branch name can be different from the release branch ID. The node rejects a lookup if the name could refer to two histories.

A new repository or branch starts with its first policy. `POST /api/v1/repos` and the branch creation route reject a policy with a `version`. An owner under the current policy of the root branch must approve each new branch.

### Send an ownership record

`POST /api/v1/repos/:name/owners` takes one owners file. The node checks it under the same lock it uses for releases.

1. A repeat of a stored record returns 200. A retry does not update a key history.
2. The node verifies the supplied key histories and compares them with its saved copies using `mergeLogs`. It keeps conflicting copies for the operator to inspect. It leaves them out of the public list of histories.
3. Starting at the first policy, the node checks the stored records and the proposed one with its own `follow` choices. It does this first check without a release checkpoint. An invalid history returns 403 with the reason. If evidence is missing it can return 422 with `need`.
4. The node returns 201 when it stores one of the records below. Storage alone grants no right to push or publish.

| Record                              | Condition                                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A change on the accepted path       | At release number `from`, any existing release must name this change. At `from - 1`, an existing release must match `effectiveAfter`. A mismatch returns 409. |
| A competing record                  | It is a valid rival. The node keeps the evidence even when its operator picked another path.                                                                  |
| A proposal for the next version     | At least one owner under the previous policy approved the exact ID and slot. Only newer key histories are missing. Share unsigned proposals through Git.      |
| A decision to keep or drop changes  | Someone who owned the branch under the earlier policy and still owns it approved this decision. At a split the node uses the last policy both sides shared.   |
| A change named by a stored decision | The decision lists its ID in `drop` or `keep`. A reader needs the dropped record to check whether an owner's second approval counts.                          |

The node refuses other proposals with 422. A branch can hold 64 records. A current owner could still fill it by signing four decisions that each drop 16 records.

Send records in version order. For each version send decisions first, then the changes they drop, then the change they keep. A mirror verifies these records before processing releases in order. It sends one record per request with the key histories needed to check its approvals and new owners.

### Read a branch

`GET /api/v1/repos/:name/owners?branch=<b>` returns `changes`, `logs` and `forked`. Each entry in `forked` identifies a person and the first entry where histories diverged. The reply can contain at most 64 records and 64 key histories in 2 MiB of JSON. A write that would exceed those limits returns 422.

A key history can grow after the node accepts a change. The node still returns all the records. It skips whole histories when necessary and lists the affected people in `logsLeftOut`, sorted by ID. The first policy and 64 changes can each name up to 16 owners, so the list can contain up to 1,040 people. Readers check the supplied histories against their own copies.

In `/meta`, the first policy stays fixed. Each branch reports its active policy ID, version, change ID and operator choices in `current`. At a split, `current` is null and `conflict` names the version, competing IDs, reason and last shared policy ID (`previousPolicy`). Git pushes remain blocked until the conflict is settled.

### Check a release

The node checks the ownership history with `followPolicy`, then checks the release with `verifyRelease` against the last saved release. Each index entry records the policy and the ownership change in effect. Missing evidence returns 422 with `need`. A conflict returns 409 with the version and competing IDs. If the checkpoint is on a discarded path, the operator must review the proposed earlier release and confirm the move before publishing can continue.

The [local admin tool](../../../apps/node/README.md#how-a-branch-changes-hands) lets the operator choose a competing record, replace a key history after checking its ID, or move the release index back. A visitor cannot set those choices over HTTP. The release trust file includes the first policy, public key histories and change records. Its `follow` list is empty.

The [companion app](../../../apps/vault/README.md) checks the selected release against the catalog, remembers accepted releases in `checkpoint.json` and shares `follow.json` with the creator tool. It uses `releaseFields` to prepare a new release. Explorer takes choices from the visitor's trust file. The server can supply evidence and describe its choices, and the visitor decides which path to follow.

## Limits

The numbers, as the code has them:

| What                                                         | Limit                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| entries of one key log (`MAX_LOG_ENTRIES`)                   | 128                                                    |
| one key log entry: bytes, signatures, one signature, device keys, next rotation keys | 65,536; 16; 32,768 characters; 16; 16 |
| anchor items in one entry (`MAX_ANCHORS`)                    | 64                                                     |
| signatures of one entry (trust file, owners file)            | 16                                                     |
| owners of one policy, required suites of one policy          | 16, 4                                                  |
| head signers of one policy (`MAX_HEAD_SIGNERS`)              | 16                                                     |
| items of `carryDelegations` of one change (`MAX_CARRY`)      | 64                                                     |
| one change, one resolve record (`MAX_ROTATION_BYTES`)        | 65,536 bytes each                                      |
| joins of one change; the key and the signature of one join   | 64; 32,768 characters each                             |
| version of a policy in a change                              | 2 to 65,536                                            |
| `drop` of one resolve record                                 | 1 to 16 IDs                                            |
| `follow` (`MAX_FOLLOW`)                                      | 16 IDs                                                 |
| records that a walk reads, junk included (`MAX_RECORDS`)     | 256                                                    |
| changes and resolves of one branch and one chain after the junk (`MAX_CHANGES`) | 64                                  |
| steps of a walk                                              | 65: the first policy and 64 changes                    |
| one release record; signatures of one release                | 65,536 bytes; 64                                       |
| signatures of one proof file (`openRelease`)                 | 64                                                     |
| one owners file: the file, `record`, `logs`                  | 2 MiB, 87,384 characters, 32 key logs                  |
| one trust file: the text, `logs`, `changes`, `heads`, one record | 2 MiB, 64 key logs, 192 records, 16 heads, 87,384 characters |
| records that `mergeTrust` takes into a trust of a plain place | 64 of its place and chain                             |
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
