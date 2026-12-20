/**
 * Writes the test vectors of signed releases of several owners for
 * [[../../../packages/protocol/src/modules/release/_domain/release.ts]] to
 * packages/protocol/test-vectors/release-signed-v1.json.
 * Run from the root: node apps/player/tools/release-signed-vectors.ts, then format the file with oxfmt.
 *
 * Each case gives the key logs that a reader holds, its walk (the first policy alone), a signed release record and
 * the whole answer of `verifyRelease`. The cases count owners: the threshold, the required suites, the rule one
 * device key, one person, the signers that the record names, the key logs and heads that the reader holds, bad
 * signatures and what the reader expects. The tool checks each case with `verifyRelease` before it writes the
 * file. Each key comes from a fixed seed, and only Ed25519 keys sign (an Ed25519 signature has no random part), so
 * two runs give the same file.
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { KEYLOG_NAMESPACE, verifyLog, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { policyId, policyOrder, policyRecord, type PolicyContent } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import {
  encodeRelease,
  firstSteps,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { armorSignature, signatureBlob } from '@xpscapes/protocol/sshsig'
import { inception, rotation, testKey, type TestKey } from '@xpscapes/protocol/testing'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const SK = 'sk-ssh-ed25519@openssh.com'
const ED = 'ssh-ed25519'

/** The same signature with one byte changed in the Ed25519 signature at its end. */
function tamper(armor: string): string {
  const blob = Buffer.from(signatureBlob(armor)!)
  // A hardware signature ends with the flags (1 byte) and the counter (4 bytes); a plain one ends with the
  // signature. A byte 10 from the end is in the signature for both.
  blob[blob.length - 10]! ^= 0x01
  return armorSignature(blob)
}

/** The SSH fingerprint of a key line: `SHA256:` and the base64 of the SHA-256 of the key blob, no padding. */
function fingerprint(line: string): string {
  const blob = Buffer.from(line.split(' ')[1]!, 'base64')
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
}

// The keys. A hardware key is `sk`, a plain key is `ed`.
const keyNames: [string, 'ed25519' | 'sk-ed25519'][] = [
  ['a device', 'sk-ed25519'],
  ['a rotation', 'sk-ed25519'],
  ['b device', 'sk-ed25519'],
  ['b rotation', 'sk-ed25519'],
  ['c device', 'sk-ed25519'],
  ['c rotation', 'sk-ed25519'],
  ['two suites hardware', 'sk-ed25519'],
  ['two suites plain', 'ed25519'],
  ['two suites rotation', 'sk-ed25519'],
  ['one suite hardware', 'sk-ed25519'],
  ['one suite rotation', 'sk-ed25519'],
  ['plain device', 'ed25519'],
  ['plain rotation', 'sk-ed25519'],
  ['shared', 'sk-ed25519'],
  ['second shared', 'sk-ed25519'],
  ['x own', 'sk-ed25519'],
  ['x plain', 'ed25519'],
  ['x rotation', 'sk-ed25519'],
  ['y own', 'sk-ed25519'],
  ['y plain', 'ed25519'],
  ['y rotation', 'sk-ed25519'],
  ['y next rotation', 'sk-ed25519'],
  ['z own', 'sk-ed25519'],
  ['z rotation', 'sk-ed25519'],
  ['rotated first', 'sk-ed25519'],
  ['rotated added', 'sk-ed25519'],
  ['rotated rotation', 'sk-ed25519'],
  ['rotated next rotation', 'sk-ed25519'],
  ['removed', 'sk-ed25519'],
  ['removed kept', 'sk-ed25519'],
  ['removed rotation', 'sk-ed25519'],
  ['removed next rotation', 'sk-ed25519'],
  ['in no log', 'sk-ed25519'],
  ['shared plain', 'ed25519'],
  ['v own', 'sk-ed25519'],
  ['v rotation', 'sk-ed25519'],
  ['w own', 'sk-ed25519'],
  ['w rotation', 'sk-ed25519'],
]
const keys = new Map<string, TestKey>(keyNames.map(([name, kind]) => [name, testKey(kind, 'release-signed ' + name)]))
const key = (name: string) => {
  const found = keys.get(name)
  if (!found) throw new Error('No key ' + name)
  return found
}
const keysOf = (...names: string[]) => names.map(key)

// The key logs. Each label is one copy of a key log; a person can have two copies (an older and a newer head).
const xEntry = await inception(keysOf('shared', 'second shared', 'x own', 'x plain'), keysOf('x rotation'), [SK])
const yEntry = await inception(keysOf('shared', 'second shared', 'y own', 'y plain'), keysOf('y rotation'), [SK])
const rotatedFirst = await inception(keysOf('rotated first'), keysOf('rotated rotation'), [SK])
const removedFirst = await inception(keysOf('removed', 'removed kept'), keysOf('removed rotation'), [SK])
const logEntries: [string, Signed[]][] = [
  ['a', [await inception(keysOf('a device'), keysOf('a rotation'), [SK])]],
  ['b', [await inception(keysOf('b device'), keysOf('b rotation'), [SK])]],
  ['c', [await inception(keysOf('c device'), keysOf('c rotation'), [SK])]],
  [
    'two suites',
    [await inception(keysOf('two suites hardware', 'two suites plain'), keysOf('two suites rotation'), [SK])],
  ],
  ['one suite', [await inception(keysOf('one suite hardware'), keysOf('one suite rotation'), [SK])]],
  ['plain', [await inception(keysOf('plain device'), keysOf('plain rotation'), [ED])]],
  ['x', [xEntry]],
  ['y', [yEntry]],
  // The same person as y, with a second entry whose suites are both key types.
  [
    'y with two suites',
    [
      yEntry,
      await rotation(
        yEntry,
        1,
        key('y rotation'),
        keysOf('shared', 'second shared', 'y own', 'y plain'),
        keysOf('y next rotation'),
        { suites: [SK, ED] },
      ),
    ],
  ],
  ['z', [await inception(keysOf('shared', 'z own'), keysOf('z rotation'), [SK])]],
  // v and w share a plain key; each also has an own hardware key.
  ['v', [await inception(keysOf('shared plain', 'v own'), keysOf('v rotation'), [SK])]],
  ['w', [await inception(keysOf('shared plain', 'w own'), keysOf('w rotation'), [SK])]],
  ['rotated, older copy', [rotatedFirst]],
  [
    'rotated, newer copy',
    [
      rotatedFirst,
      await rotation(
        rotatedFirst,
        1,
        key('rotated rotation'),
        keysOf('rotated first', 'rotated added'),
        keysOf('rotated next rotation'),
        { suites: [SK] },
      ),
    ],
  ],
  [
    'removed',
    [
      removedFirst,
      await rotation(
        removedFirst,
        1,
        key('removed rotation'),
        keysOf('removed kept'),
        keysOf('removed next rotation'),
        { suites: [SK] },
      ),
    ],
  ],
]
const logs = new Map<string, { person: string; state: LogState; entries: { bytes: string; signatures: string[] }[] }>()
for (const [label, entries] of logEntries) {
  const result = await verifyLog(entries)
  if (result.status !== 'valid') throw new Error(`The key log ${label} is not valid: ${result.reason}`)
  logs.set(label, {
    person: result.state.person,
    state: result.state,
    entries: entries.map((e) => ({ bytes: hex(e.bytes), signatures: e.signatures })),
  })
}
const log = (label: string) => {
  const found = logs.get(label)
  if (!found) throw new Error('No key log ' + label)
  return found
}
const person = (label: string) => log(label).person

// The policies. Owners are sorted, as `policyProblem` asks.
const policyContents: [string, string[], number, Omit<PolicyContent, 'owners' | 'threshold'>?][] = [
  ['a, 1 of 1', ['a'], 1],
  ['a and b, 2 of 2', ['a', 'b'], 2],
  ['a and b, 1 of 2', ['a', 'b'], 1],
  ['a, b and c, 2 of 3', ['a', 'b', 'c'], 2],
  ['a, b and c, 3 of 3', ['a', 'b', 'c'], 3],
  ['plain, plain suite required', ['plain'], 1, { requiredSuites: [ED] }],
  ['plain, hardware suite required', ['plain'], 1, { requiredSuites: [SK] }],
  ['two suites, plain suite required', ['two suites'], 1, { requiredSuites: [ED] }],
  ['one suite, both suites required', ['one suite'], 1, { requiredSuites: [SK, ED] }],
  ['two suites, both suites required', ['two suites'], 1, { requiredSuites: [SK, ED] }],
  [
    'one suite and two suites, 1 of 2, both suites required',
    ['one suite', 'two suites'],
    1,
    { requiredSuites: [SK, ED] },
  ],
  ['plain and two suites, 2 of 2, plain suite required', ['plain', 'two suites'], 2, { requiredSuites: [ED] }],
  ['a, attested keys', ['a'], 1, { requireAttested: true }],
  ['a, source tree', ['a'], 1, { requireSourceTree: true }],
  ['x and y, 2 of 2', ['x', 'y'], 2],
  ['x and y, 1 of 2', ['x', 'y'], 1],
  ['x, y and a, 1 of 3', ['x', 'y', 'a'], 1],
  ['x, y and a, 2 of 3', ['x', 'y', 'a'], 2],
  ['x, y and z, 1 of 3', ['x', 'y', 'z'], 1],
  ['x alone', ['x'], 1],
  ['x and a, 2 of 2', ['x', 'a'], 2],
  ['x and y, 1 of 2, plain suite required', ['x', 'y'], 1, { requiredSuites: [ED] }],
  ['x and y, 2 of 2, attested keys', ['x', 'y'], 2, { requireAttested: true }],
  ['v and w, 1 of 2, plain suite required', ['v', 'w'], 1, { requiredSuites: [ED] }],
  ['rotated', ['rotated, older copy'], 1],
  ['removed', ['removed'], 1],
]
const policies = new Map<string, OwnerPolicy & { record: string }>()
for (const [label, owners, threshold, more] of policyContents) {
  const content: PolicyContent = { owners: policyOrder(owners.map(person)), threshold, ...more }
  policies.set(label, { id: await policyId(content), record: hex(policyRecord(content)), ...content })
}
const policyOf = (label: string): OwnerPolicy => {
  const found = policies.get(label)
  if (!found) throw new Error('No policy ' + label)
  const { record: _, ...policy } = found
  return policy
}

const base: Omit<Release, 'policy' | 'signers'> = {
  v: 1,
  kind: 'release',
  project: 'project1:signed',
  branch: 'branch1:main',
  commit: { algorithm: 'sha1', id: '4'.repeat(40) },
  manifest: 'sha256:' + '5'.repeat(64),
  previous: null,
  sequence: 0,
}

/**
 * One signature: the key `by` signs for the person of the key log `as`. `namespace` and `bytes` sign something
 * else; `tamper` changes one byte of the signature; `keyVariant` writes a non-canonical spelling of `key`.
 */
type KeyVariant = 'comment' | 'extra-space' | 'trailing-lf' | 'unpadded' | 'padding-bits'
type Sig = { by: string; as: string; namespace?: string; other?: true; tamper?: true; keyVariant?: KeyVariant }
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function spellKey(line: string, variant: KeyVariant): string {
  const [type, data] = line.split(' ') as [string, string]
  if (variant === 'comment') return `${line} comment`
  if (variant === 'extra-space') return `${type}  ${data}`
  if (variant === 'trailing-lf') return `${line}\n`
  const body = data.replace(/=+$/, '')
  const pad = data.slice(body.length)
  if (!pad.length) throw new Error(`Expected padded base64 for ${variant}.`)
  if (variant === 'unpadded') return `${type} ${body}`
  const last = B64_ALPHABET.indexOf(body.at(-1)!)
  return `${type} ${body.slice(0, -1) + B64_ALPHABET[last + 1] + pad}`
}
type Case = {
  name: string
  about: string
  policy: string
  /** The key logs that the reader holds. */
  logs: string[]
  /** The signers that the record names: the label of a key log and the number of the entry that is the head. */
  signers: [string, number][]
  signatures: Sig[]
  options?: { expected: { project?: string; branch?: string; manifest?: string } }
  status: ReleaseCheck['status']
  reason?: string
  /** The keys that count for none, each with the labels of its persons. */
  shared?: [string, string[]][]
  /** The reason does not start with the sentences of the shared keys (they are only warnings). */
  onlyWarnings?: true
}

const counted = (n: number, t: number) => `${n} of ${t} owners approved it.`
const NO_GOOD = 'No signature of a device of a known person is good.'
const NO_LOG = 'The reader does not have the key log of an owner.'
const NO_HEAD = 'The reader does not have the head of the key log that the release names.'
const NEW_KEY = "A signature is of a key that the reader's copy of the key log of an owner does not have."
/** The sentence of one device key that counts for none (shared.ts), from the labels of the persons. */
const sentence = (keyName: string, labels: string[]) => {
  const ids = labels.map(person).toSorted()
  return `The device key ${fingerprint(key(keyName).publicKey)} has signatures for ${ids.length} owners (${ids.join(', ')}). It counts for none.`
}
const sentences = (shared: [string, string[]][] = []) =>
  shared
    .map(([name, labels]) => [fingerprint(key(name).publicKey), sentence(name, labels)] as const)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, text]) => text)

const cases: Case[] = [
  // The threshold.
  {
    name: 'one owner of one signs',
    about: 'The smallest policy: one owner, threshold 1.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'verified',
  },
  {
    name: 'two of two owners sign',
    about: 'Each owner of a threshold of 2 of 2 signs.',
    policy: 'a and b, 2 of 2',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'b device', as: 'b' },
    ],
    status: 'verified',
  },
  {
    name: 'one of two owners signs, and the threshold is 2',
    about: 'One owner is below a threshold of 2. The reason gives the count.',
    policy: 'a and b, 2 of 2',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'invalid',
    reason: counted(1, 2),
  },
  {
    name: 'no owner signs, and the threshold is 2',
    about: 'With no signature the reader has no good signature and does not read the record (row 4).',
    policy: 'a and b, 2 of 2',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [],
    status: 'invalid',
    reason: NO_GOOD,
  },
  ...(
    [
      ['a', 'b', 'a device', 'b device'],
      ['a', 'c', 'a device', 'c device'],
      ['b', 'c', 'b device', 'c device'],
    ] as const
  ).map(([one, two, oneKey, twoKey]): Case => ({
    name: `owners ${one} and ${two} of three sign, and the threshold is 2`,
    about: 'Each pair of three owners reaches a threshold of 2.',
    policy: 'a, b and c, 2 of 3',
    logs: ['a', 'b', 'c'],
    signers: [
      [one, 0],
      [two, 0],
    ],
    signatures: [
      { by: oneKey, as: one },
      { by: twoKey, as: two },
    ],
    status: 'verified',
  })),
  {
    name: 'one of three owners signs, and the threshold is 2',
    about: 'One owner of three is below a threshold of 2.',
    policy: 'a, b and c, 2 of 3',
    logs: ['a', 'b', 'c'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'invalid',
    reason: counted(1, 2),
  },
  {
    name: 'three of three owners sign',
    about: 'Each owner of a threshold of 3 of 3 signs.',
    policy: 'a, b and c, 3 of 3',
    logs: ['a', 'b', 'c'],
    signers: [
      ['a', 0],
      ['b', 0],
      ['c', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'b device', as: 'b' },
      { by: 'c device', as: 'c' },
    ],
    status: 'verified',
  },
  {
    name: 'two of three owners sign, and the threshold is 3',
    about: 'The count must reach the threshold, not only come near it.',
    policy: 'a, b and c, 3 of 3',
    logs: ['a', 'b', 'c'],
    signers: [
      ['a', 0],
      ['b', 0],
      ['c', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'b device', as: 'b' },
    ],
    status: 'invalid',
    reason: counted(2, 3),
  },
  {
    name: 'one owner of three signs, and the reader does not have the key log of a second owner who signs',
    about:
      'The second owner can count for a reader that has the log. The count is short, so the answer is cannot-verify with the reason of the missing log, not invalid.',
    policy: 'a, b and c, 2 of 3',
    logs: ['a', 'c'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'b device', as: 'b' },
    ],
    status: 'cannot-verify',
    reason: NO_LOG,
  },
  {
    name: 'two owners of three sign, and the reader does not have the key log of the third, who also signs',
    about: 'A missing log changes nothing when the owners that the reader can check reach the threshold.',
    policy: 'a, b and c, 2 of 3',
    logs: ['a', 'c'],
    signers: [
      ['a', 0],
      ['b', 0],
      ['c', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'b device', as: 'b' },
      { by: 'c device', as: 'c' },
    ],
    status: 'verified',
  },

  // The required suites.
  {
    name: 'a policy requires the plain suite, and the owner signs with a plain key',
    about: 'The head of the owner and the policy need the same suite, and one signature gives it.',
    policy: 'plain, plain suite required',
    logs: ['plain'],
    signers: [['plain', 0]],
    signatures: [{ by: 'plain device', as: 'plain' }],
    status: 'verified',
  },
  {
    name: 'a policy requires the hardware suite, and the owner has only a plain key',
    about: 'An owner with no signature of a suite that the policy requires is not complete and does not count.',
    policy: 'plain, hardware suite required',
    logs: ['plain'],
    signers: [['plain', 0]],
    signatures: [{ by: 'plain device', as: 'plain' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a policy requires the plain suite, and the owner signs only with a hardware key',
    about: 'The signature of the suite of the head is not enough: the policy also requires the plain suite.',
    policy: 'two suites, plain suite required',
    logs: ['two suites'],
    signers: [['two suites', 0]],
    signatures: [{ by: 'two suites hardware', as: 'two suites' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a policy requires the plain suite, and the owner signs only with a plain key',
    about: 'The signature of the suite of the policy is not enough: the head of the owner requires the hardware suite.',
    policy: 'two suites, plain suite required',
    logs: ['two suites'],
    signers: [['two suites', 0]],
    signatures: [{ by: 'two suites plain', as: 'two suites' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a policy requires the plain suite, and the owner signs with a hardware key and a plain key',
    about: 'One signature for each suite of the head and of the policy makes the owner complete.',
    policy: 'two suites, plain suite required',
    logs: ['two suites'],
    signers: [['two suites', 0]],
    signatures: [
      { by: 'two suites hardware', as: 'two suites' },
      { by: 'two suites plain', as: 'two suites' },
    ],
    status: 'verified',
  },
  {
    name: 'a policy requires two suites, and the owner has a key of only one of them',
    about: 'Each required suite needs its own signature.',
    policy: 'one suite, both suites required',
    logs: ['one suite'],
    signers: [['one suite', 0]],
    signatures: [{ by: 'one suite hardware', as: 'one suite' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a policy requires two suites, and the owner signs with both',
    about: 'A signature of each required suite makes the owner complete.',
    policy: 'two suites, both suites required',
    logs: ['two suites'],
    signers: [['two suites', 0]],
    signatures: [
      { by: 'two suites hardware', as: 'two suites' },
      { by: 'two suites plain', as: 'two suites' },
    ],
    status: 'verified',
  },
  {
    name: 'a policy requires two suites, one owner has only one suite and the other has both',
    about: 'The owner with both suites counts; the owner with one suite does not.',
    policy: 'one suite and two suites, 1 of 2, both suites required',
    logs: ['one suite', 'two suites'],
    signers: [
      ['one suite', 0],
      ['two suites', 0],
    ],
    signatures: [
      { by: 'one suite hardware', as: 'one suite' },
      { by: 'two suites hardware', as: 'two suites' },
      { by: 'two suites plain', as: 'two suites' },
    ],
    status: 'verified',
  },
  {
    name: 'a policy requires the plain suite, and the reader does not have the key log of the second owner',
    about: 'The second owner can be complete for a reader with the log, so the short count gives cannot-verify.',
    policy: 'plain and two suites, 2 of 2, plain suite required',
    logs: ['two suites'],
    signers: [
      ['plain', 0],
      ['two suites', 0],
    ],
    signatures: [
      { by: 'plain device', as: 'plain' },
      { by: 'two suites hardware', as: 'two suites' },
      { by: 'two suites plain', as: 'two suites' },
    ],
    status: 'cannot-verify',
    reason: NO_LOG,
  },
  {
    name: 'a policy requires attested keys',
    about:
      'The count reaches the threshold, but this reader cannot check an attestation, so the answer is cannot-verify.',
    policy: 'a, attested keys',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'cannot-verify',
    reason: 'This reader cannot check that the keys are attested.',
  },
  {
    name: 'a policy requires a source tree, and the release has none',
    about: 'The policy needs the digest of the source tree before the count.',
    policy: 'a, source tree',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'invalid',
    reason: 'The ownership policy needs a digest of the source tree, and the release has none.',
  },
  {
    name: 'a policy requires attested keys, and no owner approves',
    about: 'The count comes before the check of attested keys, so a short count is invalid.',
    policy: 'a, attested keys',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [{ by: 'b device', as: 'b' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a policy requires a source tree, the release has none, and no owner approves',
    about: 'The source tree comes before the count, so its reason wins over a short count.',
    policy: 'a, source tree',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [{ by: 'b device', as: 'b' }],
    status: 'invalid',
    reason: 'The ownership policy needs a digest of the source tree, and the release has none.',
  },

  // One device key, one person. x and y each hold the key "shared" (and "second shared") in their key logs, and
  // each holder signed the entry that lists it.
  {
    name: 'two owners sign with one shared key, and the threshold is 2',
    about: 'A device key with good signatures for two complete owners counts for none of them.',
    policy: 'x and y, 2 of 2',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
    ],
    status: 'invalid',
    reason: counted(0, 2),
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'two owners sign with one shared key, and the threshold is 1',
    about:
      'The key counts for none of them, also when one owner is enough: the guide gives no owner to the key. The sentence comes first in the reason and is also a warning.',
    policy: 'x and y, 1 of 2',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
    ],
    status: 'invalid',
    reason: counted(0, 1),
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'only one of two holders signs with the shared key',
    about: 'A key with a good signature for one person counts for that person. The other owner counts with an own key.',
    policy: 'x and y, 2 of 2',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'y own', as: 'y' },
    ],
    status: 'verified',
  },
  {
    name: 'two owners sign with one shared key and each also with an own key',
    about:
      'The shared key counts for none, and each owner counts through the own key. The answer has the sentence as a warning.',
    policy: 'x and y, 2 of 2',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'x own', as: 'x' },
      { by: 'y own', as: 'y' },
    ],
    status: 'verified',
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'two owners sign with two shared keys and each also with an own key',
    about: 'Each shared key has its own sentence, in the order of the fingerprints.',
    policy: 'x and y, 2 of 2',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'second shared', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'second shared', as: 'y' },
      { by: 'x own', as: 'x' },
      { by: 'y own', as: 'y' },
    ],
    status: 'verified',
    shared: [
      ['shared', ['x', 'y']],
      ['second shared', ['x', 'y']],
    ],
  },
  {
    name: 'three owners: two sign with one shared key and the third signs alone, threshold 1',
    about: 'The third owner counts. The shared key counts for none and is a warning.',
    policy: 'x, y and a, 1 of 3',
    logs: ['x', 'y', 'a'],
    signers: [
      ['x', 0],
      ['y', 0],
      ['a', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'a device', as: 'a' },
    ],
    status: 'verified',
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'three owners: two sign with one shared key and the third signs alone, threshold 2',
    about: 'Only the third owner counts, so the count is 1 of 2.',
    policy: 'x, y and a, 2 of 3',
    logs: ['x', 'y', 'a'],
    signers: [
      ['x', 0],
      ['y', 0],
      ['a', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'a device', as: 'a' },
    ],
    status: 'invalid',
    reason: counted(1, 2),
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'two owners sign with one shared key, and the record names them in the other order',
    about: 'The sentence names the persons sorted by ID, whatever the order of the signers in the record.',
    policy: 'x and y, 2 of 2',
    logs: ['x', 'y'],
    signers: [
      ['y', 0],
      ['x', 0],
    ],
    signatures: [
      { by: 'shared', as: 'y' },
      { by: 'shared', as: 'x' },
    ],
    status: 'invalid',
    reason: counted(0, 2),
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'two owners share a plain key, and the policy requires the plain suite',
    about:
      'Both owners are complete, so the plain key counts for none. Then each owner has no plain key that counts. A hardware key is no key of the plain suite, also when the name of its type holds the name of the plain type.',
    policy: 'v and w, 1 of 2, plain suite required',
    logs: ['v', 'w'],
    signers: [
      ['v', 0],
      ['w', 0],
    ],
    signatures: [
      { by: 'shared plain', as: 'v' },
      { by: 'v own', as: 'v' },
      { by: 'shared plain', as: 'w' },
      { by: 'w own', as: 'w' },
    ],
    status: 'invalid',
    reason: counted(0, 1),
    shared: [['shared plain', ['v', 'w']]],
  },
  {
    name: 'a policy requires attested keys, and two owners sign with one shared key and each with an own key',
    about:
      'The count reaches the threshold through the own keys. The answer is cannot-verify for the attested keys, and the sentence is a warning, not a part of the reason.',
    policy: 'x and y, 2 of 2, attested keys',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'x own', as: 'x' },
      { by: 'y own', as: 'y' },
    ],
    status: 'cannot-verify',
    reason: 'This reader cannot check that the keys are attested.',
    shared: [['shared', ['x', 'y']]],
    onlyWarnings: true,
  },
  {
    name: 'three owners sign with one shared key',
    about: 'The sentence counts each person of the key.',
    policy: 'x, y and z, 1 of 3',
    logs: ['x', 'y', 'z'],
    signers: [
      ['x', 0],
      ['y', 0],
      ['z', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'shared', as: 'z' },
    ],
    status: 'invalid',
    reason: counted(0, 1),
    shared: [['shared', ['x', 'y', 'z']]],
  },
  {
    name: 'the shared key is also in the key log of a person who is no owner',
    about:
      'Only an owner of the policy that the release names can be complete. The other holder signs and the record names them, but they are no owner and take no part, so the key counts for the owner.',
    policy: 'x alone',
    logs: ['x', 'z'],
    signers: [
      ['x', 0],
      ['z', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'z' },
    ],
    status: 'verified',
  },
  {
    name: 'the second holder of the shared key is an owner that the record does not name',
    about:
      'Only an owner that the release names can be complete. The other holder takes no part, so the key counts for the named owner.',
    policy: 'x and y, 1 of 2',
    logs: ['x', 'y'],
    signers: [['x', 0]],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
    ],
    status: 'verified',
  },
  {
    name: 'the reader does not have the key log of the second holder of the shared key',
    about:
      'With the log, the second holder could be complete. So its good signature removes the key from the count with no sentence, and the short count gives cannot-verify.',
    policy: 'x and y, 1 of 2',
    logs: ['x'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
    ],
    status: 'cannot-verify',
    reason: NO_LOG,
  },
  {
    name: 'the reader does not have the key log of the second holder, whose signature with the shared key is bad',
    about:
      'Only a good signature of an owner with no log here removes a key from the count. A bad one removes nothing, so the key counts for the first holder.',
    policy: 'x and y, 1 of 2',
    logs: ['x'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y', tamper: true },
    ],
    status: 'verified',
  },
  {
    name: 'two holders of the shared key are complete, and the reader does not have the key log of a third who signs',
    about:
      'The key counts for none of the two complete owners, and the third owner can count for a reader with the log. The short count is cannot-verify: the sentence comes first in the reason and is a warning.',
    policy: 'x, y and z, 1 of 3',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
      ['z', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'shared', as: 'z' },
    ],
    status: 'cannot-verify',
    reason: NO_LOG,
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'the reader does not have the key log of the second holder, and the first holder also signs with an own key',
    about: 'The first holder counts through the own key, so the missing log changes nothing.',
    policy: 'x and y, 1 of 2',
    logs: ['x'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'x own', as: 'x' },
      { by: 'shared', as: 'y' },
    ],
    status: 'verified',
  },
  {
    name: 'the reader does not have the head that the record names for the second holder of the shared key',
    about:
      'The reader cannot check the second holder at the head that the record names, but the holder can be complete for a reader with that head. So its good signature removes the key from the count with no sentence, and the short count gives cannot-verify.',
    policy: 'x and y, 1 of 2',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y with two suites', 1],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y' },
    ],
    status: 'cannot-verify',
    reason: NO_HEAD,
  },
  {
    name: 'the second holder lacks a suite that the policy requires',
    about: 'An owner who is not complete takes no part, so the key counts for the complete owner.',
    policy: 'x and y, 1 of 2, plain suite required',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'x plain', as: 'x' },
      { by: 'shared', as: 'y' },
    ],
    status: 'verified',
  },
  {
    name: 'both holders have each suite that the policy requires',
    about:
      'Both owners are complete, so the shared key counts for none. Each owner then lacks a hardware signature from another key.',
    policy: 'x and y, 1 of 2, plain suite required',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'x plain', as: 'x' },
      { by: 'shared', as: 'y' },
      { by: 'y plain', as: 'y' },
    ],
    status: 'invalid',
    reason: counted(0, 1),
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'the second holder lacks a suite that its named head requires',
    about:
      'The head that the record names for the second holder requires both suites, and it signs only with the shared key. It is not complete and takes no part.',
    policy: 'x and y, 1 of 2',
    logs: ['x', 'y with two suites'],
    signers: [
      ['x', 0],
      ['y with two suites', 1],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y with two suites' },
    ],
    status: 'verified',
  },
  {
    name: 'the second holder has each suite that its named head requires',
    about: 'The second holder is complete at its named head, so the shared key counts for none.',
    policy: 'x and y, 1 of 2',
    logs: ['x', 'y with two suites'],
    signers: [
      ['x', 0],
      ['y with two suites', 1],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y with two suites' },
      { by: 'y plain', as: 'y with two suites' },
    ],
    status: 'invalid',
    reason: counted(0, 1),
    shared: [['shared', ['x', 'y']]],
  },
  {
    name: 'the second holder signs only with the shared key at an older head that requires one suite',
    about:
      'At its first head the second holder needs only the hardware suite, so it is complete and the key counts for none.',
    policy: 'x and y, 1 of 2',
    logs: ['x', 'y with two suites'],
    signers: [
      ['x', 0],
      ['y with two suites', 0],
    ],
    signatures: [
      { by: 'shared', as: 'x' },
      { by: 'shared', as: 'y with two suites' },
    ],
    status: 'invalid',
    reason: counted(0, 1),
    shared: [['shared', ['x', 'y']]],
  },

  // The signers and the key logs.
  {
    name: 'the record names one signer twice',
    about: 'One person names one head. The reader refuses the record when it reads it.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [
      ['a', 0],
      ['a', 0],
    ],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'invalid',
    reason: 'The release names one signer twice.',
  },
  {
    name: 'the record names one signer twice, with two heads',
    about: 'One person names one head. Two heads of one person are also one signer twice.',
    policy: 'x and y, 1 of 2',
    logs: ['x', 'y with two suites'],
    signers: [
      ['y with two suites', 0],
      ['y with two suites', 1],
    ],
    signatures: [{ by: 'y own', as: 'y with two suites' }],
    status: 'invalid',
    reason: 'The release names one signer twice.',
  },
  {
    name: 'an owner signs, and the record does not name them',
    about:
      'The count reads the signers of the record. A signature of an owner that the record does not name counts for nothing.',
    policy: 'a and b, 1 of 2',
    logs: ['a', 'b'],
    signers: [['a', 0]],
    signatures: [{ by: 'b device', as: 'b' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a person who is no owner signs, and the reader has their key log',
    about: 'A good signature of a person who is no owner counts for nothing, also when the record names them.',
    policy: 'a and b, 1 of 2',
    logs: ['a', 'b', 'c'],
    signers: [
      ['a', 0],
      ['c', 0],
    ],
    signatures: [{ by: 'c device', as: 'c' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a person who is no owner signs, and the reader does not have their key log',
    about:
      'A signature of a person with no log here is no good signature, and that person is no owner, so it is no reason to wait.',
    policy: 'a and b, 1 of 2',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['c', 0],
    ],
    signatures: [{ by: 'c device', as: 'c' }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a person who is no owner signs with a key that is not in their key log',
    about:
      'Only a key that the log of an owner lacks is a reason to wait. A person who is no owner can never change the answer, so it is invalid.',
    policy: 'a and b, 1 of 2',
    logs: ['a', 'b', 'c'],
    signers: [
      ['a', 0],
      ['c', 0],
    ],
    signatures: [{ by: 'in no log', as: 'c' }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'the reader does not have the key log of an owner who does not sign, and the count is short',
    about:
      'The record names the owner, and the reader does not have the key log of that owner. The count falls short, so the answer is cannot-verify with the reason of the missing log.',
    policy: 'a and b, 2 of 2',
    logs: ['a'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'cannot-verify',
    reason: NO_LOG,
  },
  {
    name: 'the reader does not have the head that the record names for an owner who does not sign, and the count is short',
    about:
      'The record names a head that the reader does not have. The count falls short, so the answer is cannot-verify with the reason of the missing head.',
    policy: 'x and y, 2 of 2',
    logs: ['x', 'y'],
    signers: [
      ['x', 0],
      ['y with two suites', 1],
    ],
    signatures: [{ by: 'x own', as: 'x' }],
    status: 'cannot-verify',
    reason: NO_HEAD,
  },
  {
    name: 'the reader does not have the key log of one owner and the named head of another',
    about:
      'Two reasons to wait give one answer: the reason that comes first in the order of the code units of the texts. So the answer does not depend on the order of the signatures or of the signers.',
    policy: 'x, y and a, 1 of 3',
    logs: ['y'],
    signers: [
      ['a', 0],
      ['y with two suites', 1],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'y own', as: 'y' },
    ],
    status: 'cannot-verify',
    reason: NO_HEAD,
  },
  {
    name: 'no signature is good, one owner has no key log here and another signs with a key that their log lacks',
    about:
      'With no good signature, a missing key log of an owner gives its own reason before the reason of a key that a log lacks.',
    policy: 'a and b, 1 of 2',
    logs: ['b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'in no log', as: 'b' },
    ],
    status: 'cannot-verify',
    reason: NO_LOG,
  },
  {
    name: 'the reader does not have the key log of the only owner',
    about: 'A missing key log of an owner gives cannot-verify, not invalid. No signature is good here (row 4).',
    policy: 'a, 1 of 1',
    logs: [],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    status: 'cannot-verify',
    reason: NO_LOG,
  },
  {
    name: 'the reader has an older head of the key log than the record names',
    about: 'The reader cannot check the owner at a head that it does not hold, so it gives cannot-verify.',
    policy: 'rotated',
    logs: ['rotated, older copy'],
    signers: [['rotated, newer copy', 1]],
    signatures: [{ by: 'rotated first', as: 'rotated, older copy' }],
    status: 'cannot-verify',
    reason: NO_HEAD,
  },
  {
    name: 'the reader has an older head, and the owner signs with a key that the newer head added',
    about: "The key is not in the reader's copy of the log, so no signature is good and the answer is cannot-verify.",
    policy: 'rotated',
    logs: ['rotated, older copy'],
    signers: [['rotated, newer copy', 1]],
    signatures: [{ by: 'rotated added', as: 'rotated, older copy' }],
    status: 'cannot-verify',
    reason: NEW_KEY,
  },
  {
    name: 'the reader has a newer head of the key log than the record names',
    about: 'The key is a device at the named head, and no later entry removed it.',
    policy: 'rotated',
    logs: ['rotated, newer copy'],
    signers: [['rotated, older copy', 0]],
    signatures: [{ by: 'rotated first', as: 'rotated, newer copy' }],
    status: 'verified',
  },
  {
    name: 'the owner signs with a key that a later head added, and the record names the older head',
    about: 'The key must be a device at the head that the record names. A key of a later head counts for nothing here.',
    policy: 'rotated',
    logs: ['rotated, newer copy'],
    signers: [['rotated, older copy', 0]],
    signatures: [{ by: 'rotated added', as: 'rotated, newer copy' }],
    status: 'invalid',
    reason: counted(0, 1),
  },
  {
    name: 'a later entry removed the device, and kept no release',
    about: 'A key that a later entry removed counts only for a release that the entry keeps.',
    policy: 'removed',
    logs: ['removed'],
    signers: [['removed', 0]],
    signatures: [{ by: 'removed', as: 'removed' }],
    status: 'invalid',
    reason: counted(0, 1),
  },

  // The signatures.
  {
    name: 'a signature for another namespace',
    about: 'A signature of the release bytes in the namespace of key log entries is no release signature.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', namespace: KEYLOG_NAMESPACE }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a signature over other bytes',
    about: 'The signature is over another release record.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', other: true }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a signature of a key that is not in the key log of the owner',
    about:
      'The owner may have added the key in an entry that the reader does not have yet, so the answer is cannot-verify.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'in no log', as: 'a' }],
    status: 'cannot-verify',
    reason: NEW_KEY,
  },
  {
    name: 'a signature of a key that is not in the key log, beside a good signature of another owner',
    about:
      'With one good signature the record is read and counted. A key that the log does not have counts for nothing.',
    policy: 'a and b, 2 of 2',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'a device', as: 'b' },
    ],
    status: 'invalid',
    reason: counted(1, 2),
  },
  {
    name: 'the same signature two times',
    about: 'A signature given twice is one owner once.',
    policy: 'a and b, 2 of 2',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'a device', as: 'a' },
    ],
    status: 'invalid',
    reason: counted(1, 2),
  },
  {
    name: 'two signatures of one owner with two keys',
    about: 'Two devices of one person are one owner.',
    policy: 'x and a, 2 of 2',
    logs: ['x', 'a'],
    signers: [
      ['x', 0],
      ['a', 0],
    ],
    signatures: [
      { by: 'x own', as: 'x' },
      { by: 'x plain', as: 'x' },
    ],
    status: 'invalid',
    reason: counted(1, 2),
  },
  {
    name: 'a signature with one changed byte',
    about: 'One byte of the Ed25519 signature is changed, so the signature is bad.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', tamper: true }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a signature whose key line has a trailing comment',
    about: 'Each signature item must carry a canonical key line with no comment.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', keyVariant: 'comment' }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a signature whose key line has extra spaces',
    about: 'Each signature item must separate the key type and base64 with one space.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', keyVariant: 'extra-space' }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a signature whose key line has a trailing line end',
    about: 'Each signature item must be a single line with no trailing line break.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', keyVariant: 'trailing-lf' }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a signature whose key line has unpadded base64',
    about: 'Each signature item must carry strict padded RFC 4648 base64.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', keyVariant: 'unpadded' }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'a signature whose key line has non-zero padding bits',
    about: 'Each signature item must carry strict canonical base64 with zero unused trailing bits.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a', keyVariant: 'padding-bits' }],
    status: 'invalid',
    reason: NO_GOOD,
  },
  {
    name: 'two of two owners sign, and the second signature key line has a trailing comment',
    about: 'The non-canonical second signature item does not count, so only one of two owners approves.',
    policy: 'a and b, 2 of 2',
    logs: ['a', 'b'],
    signers: [
      ['a', 0],
      ['b', 0],
    ],
    signatures: [
      { by: 'a device', as: 'a' },
      { by: 'b device', as: 'b', keyVariant: 'comment' },
    ],
    status: 'invalid',
    reason: counted(1, 2),
  },

  // What the reader expects.
  {
    name: 'the release names the package, the project and the branch that the reader expects',
    about: 'With each expected value equal, the expectations change nothing.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    options: { expected: { project: base.project, branch: base.branch, manifest: base.manifest } },
    status: 'verified',
  },
  {
    name: 'the reader expects another package',
    about: 'A good release of another package is not the package that the reader asked for.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    options: { expected: { manifest: 'sha256:' + '6'.repeat(64) } },
    status: 'invalid',
    reason: 'The release names another package.',
  },
  {
    name: 'the reader expects another project',
    about: 'The signatures alone do not say which project a release is of.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    options: { expected: { project: 'project1:other' } },
    status: 'invalid',
    reason: 'The release is of another project.',
  },
  {
    name: 'the reader expects another branch',
    about: 'A good release of another branch is not a release of this branch.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    options: { expected: { branch: 'branch1:other' } },
    status: 'invalid',
    reason: 'The release is of another branch.',
  },
  {
    name: 'the reader expects another project, another branch and another package',
    about: 'One reason only: the reader checks the project first.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    options: {
      expected: { project: 'project1:other', branch: 'branch1:other', manifest: 'sha256:' + '6'.repeat(64) },
    },
    status: 'invalid',
    reason: 'The release is of another project.',
  },
  {
    name: 'the reader expects another branch and another package',
    about: 'One reason only: the reader checks the branch before the package.',
    policy: 'a, 1 of 1',
    logs: ['a'],
    signers: [['a', 0]],
    signatures: [{ by: 'a device', as: 'a' }],
    options: { expected: { branch: 'branch1:other', manifest: 'sha256:' + '6'.repeat(64) } },
    status: 'invalid',
    reason: 'The release is of another branch.',
  },
]

const caseOut = []
const names = new Set<string>()
for (const c of cases) {
  if (names.has(c.name)) throw new Error('Two cases have the name ' + c.name)
  names.add(c.name)
  const policy = policyOf(c.policy)
  const fields: Release = {
    ...base,
    policy: policy.id,
    signers: c.signers.map(([label, at]) => {
      const entry = log(label).state.entries[at]
      if (!entry) throw new Error(`${c.name}: the key log ${label} has no entry ${at}`)
      return { person: person(label), keylog: entry.id }
    }),
  }
  const record = encodeRelease(fields)
  const other = encodeRelease({ ...fields, manifest: 'sha256:' + '7'.repeat(64) })
  const signatures: ReleaseSignature[] = c.signatures.map((s) => {
    const signed = key(s.by).sign(s.other ? other : record, s.namespace ?? RELEASE_NAMESPACE)
    const rawKey = key(s.by).publicKey
    return {
      person: person(s.as),
      key: s.keyVariant ? spellKey(rawKey, s.keyVariant) : rawKey,
      signature: s.tamper ? tamper(signed) : signed,
    }
  })
  const steps = firstSteps(policy)
  const result = await verifyRelease(record, signatures, {
    logs: new Map(c.logs.map((label) => [person(label), log(label).state])),
    steps,
    ...c.options,
  })
  const warnings = sentences(c.shared)
  const reason = c.reason === undefined ? undefined : [...(c.onlyWarnings ? [] : warnings), c.reason].join(' ')
  if (result.status !== c.status || result.reason !== reason)
    throw new Error(`${c.name}: ${result.status} (${result.reason}), not ${c.status} (${reason})`)
  if (JSON.stringify(result.warnings ?? []) !== JSON.stringify(warnings))
    throw new Error(`${c.name}: the warnings ${JSON.stringify(result.warnings)}, not ${JSON.stringify(warnings)}`)
  const id = await recordId('stmt1', record)
  if (result.id !== id) throw new Error(`${c.name}: another ID`)
  caseOut.push({
    name: c.name,
    about: c.about,
    logs: c.logs,
    steps,
    record: hex(record),
    id,
    signatures,
    ...(c.options ? { options: c.options } : {}),
    check: JSON.parse(JSON.stringify(result)) as ReleaseCheck,
  })
}

const file = {
  version: 1,
  about:
    'Signed releases of several owners. `logs` holds key logs by a label: the key log ID (`person`) and its entries, each with its bytes (hex csexp1) and its signatures in the namespace xpscapes-keylog@1. Two labels can be two copies of the key log of one person, with an older and a newer head. `policies` holds each policy with its ID, its record (hex csexp1) and its fields. For each case, a reader verifies each key log that `logs` names (verifyLog), keys them by person, and calls verifyRelease with the bytes of `record`, `signatures` and the options `logs`, `steps` (the walk: the first policy alone) and, when the case has it, `options`. Its answer must equal `check`: each field, with the exact `reason` and the warnings in their order. `id` is stmt1: and the hex SHA-256 of "xpscapes:stmt1", a zero byte and the record. A signature is an armored SSHSIG of the record bytes in the namespace xpscapes-release@1 with the hash sha512, in the form of ssh-keygen; a hardware key has the application ssh:xpscapes and the flags of touch and PIN. A device key counts for one person at most: a key with good signatures for two or more complete owners counts for none of them, and each such key gives the sentence "The device key <SHA256 fingerprint> has signatures for <n> owners (<IDs, sorted, joined by ", ">). It counts for none." The sentences are in the order of the fingerprints. They are the warnings of the answer, and they come first in the reason when the count is short.',
  logs: Object.fromEntries([...logs].map(([label, l]) => [label, { person: l.person, entries: l.entries }])),
  policies: Object.fromEntries(policies),
  project: base.project,
  branch: base.branch,
  cases: caseOut,
}
const out = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'packages',
  'protocol',
  'test-vectors',
  'release-signed-v1.json',
)
writeFileSync(out, JSON.stringify(file, null, 2) + '\n')
process.stdout.write(`${caseOut.length} cases, written to ${out}\n`)
