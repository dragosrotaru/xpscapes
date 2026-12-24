import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  RELEASE_NAMESPACE,
  encodeRelease,
  recordId,
  trustText,
  verifyLog,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
  type Signed,
  type Step,
} from '../../../deps.ts'
import {
  Person,
  WORLD_BRANCH,
  WORLD_PROJECT,
  change,
  firstPolicy,
  firstStep,
  junk,
  logsOf,
  relId,
  removedRival,
  stmt,
  testKey,
} from '../../../deps.testing.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { contactFile } from '../../identity/_repo/contacts.ts'
import { writeBranchLogs, writeFollow, type Identity } from '../../identity/_repo/home.ts'
import { logToJson } from '../../identity/_schemas/keylog.ts'
import { readHistory, writeOwnersFile } from '../../owners/_repo/history.ts'
import { jsonText } from '../../shared/_services/files.ts'
import { trustFromJson } from '../_schemas/proof.ts'
import {
  alone,
  approvers,
  appliedStep,
  everyOwner,
  folderTrust,
  ignoredText,
  readerLogs,
  sharedRefusal,
  sourcesText,
  trustOf,
  type FolderTrust,
} from './trust.ts'
import { leftOutLines } from './walk.ts'

let t: TestEnv
let root: string
beforeEach(() => {
  t = testEnv()
  root = join(t.dir, 'scape')
  mkdirSync(join(root, 'releases'), { recursive: true })
})
afterEach(() => t.cleanup())

const P = WORLD_PROJECT
const B = WORLD_BRANCH

/** A contact file of the home folder of the test, in the form of the companion app. */
function addContact(person: Person, log: readonly Signed[]): void {
  const file = contactFile(t.env.home, person.id)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(
    file,
    jsonText({ person: person.id, personHex: person.id.slice(8), displayName: person.label, log: logToJson(log) }),
  )
}

/** A trust file with these logs, read back by scape-core. */
async function trustFile(first: OwnerPolicy, logs: Signed[][], changes: Uint8Array[] = [], follow: string[] = []) {
  return trustFromJson(
    trustText({ project: P, branch: B, policy: first, logs, changes, follow, root: null, heads: [] }),
  )
}

const headOf = (log: readonly Signed[]) => recordId('keylog1', log.at(-1)!.bytes)

/** A release of the test world, signed by each device of each signer. */
async function released(sequence: number, step: Step, signers: Person[]) {
  const record: Release = {
    v: 1,
    kind: 'release',
    project: P,
    branch: B,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: 'sha256:' + 'b'.repeat(64),
    previous: relId(sequence === 0 ? null : sequence - 1),
    sequence,
    policy: step.policy.id,
    signers: await Promise.all(signers.map(async (p) => ({ person: p.id, keylog: await p.head() }))),
  }
  if (step.version >= 2) record.policyVersion = step.version
  if (step.cut?.from === sequence && step.rotation !== null) record.policyRotation = step.rotation
  const bytes = encodeRelease(record)
  const signatures: ReleaseSignature[] = []
  for (const p of signers)
    for (const device of p.devices)
      signatures.push({ person: p.id, key: device.publicKey, signature: await device.sign(bytes, RELEASE_NAMESPACE) })
  return { bytes, signatures }
}

describe('the trusted sources of a folder, in their order', () => {
  it('takes the first source that holds a person: own log, contacts, logs.json, the trust file', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    // Four copies of A's log that differ at entry 1.
    const copies = await Promise.all(
      ['own', 'contact', 'branch', 'trust'].map((w) => A.fork(1, { anchors: [junk(stmt(w))] })),
    )
    const [own, contact, branch, trusted] = copies as [Signed[], Signed[], Signed[], Signed[]]
    const read = async (o: { identity?: boolean; trust?: boolean } = {}) =>
      folderTrust({
        home: t.env.home,
        identity: o.identity ? await identityOf(A, own) : undefined,
        project: P,
        branch: B,
        first,
        ...(o.trust ? { trust: await trustFile(first, [trusted]) } : {}),
      })

    let folder = await read({ trust: true })
    expect(folder.trusted.get(A.id)!.head).toBe(await headOf(trusted))

    writeBranchLogs(t.env.home, P, B, [branch])
    folder = await read({ trust: true })
    expect(folder.trusted.get(A.id)!.head).toBe(await headOf(branch))
    expect(folder.logs.get(A.id)!.head).toBe(await headOf(branch))
    expect(folder.forked).toMatchObject([{ person: A.id, at: 1, kept: true, sources: ['the trust file'] }])

    addContact(A, contact)
    folder = await read({ trust: true })
    expect(folder.trusted.get(A.id)!.head).toBe(await headOf(contact))
    expect(folder.forked).toMatchObject([{ kept: true, sources: ['logs.json', 'the trust file'] }])
    expect(folder.forked[0]!.reason).toContain('You hold a copy of the key log of A')

    folder = await read({ identity: true, trust: true })
    expect(folder.trusted.get(A.id)!.head).toBe(await headOf(own))
    expect(folder.forked[0]!.sources).toEqual(['logs.json', 'the trust file', 'your contacts'])
    // The signed entries of each merged log are the ones of its source.
    expect(folder.signed.get(A.id)).toEqual(own)
  })
})

/** An identity of this home folder for a person of the test world. */
async function identityOf(person: Person, log: Signed[]): Promise<Identity> {
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw Error(result.reason)
  return {
    config: { person: person.id, label: person.label, primaryKeyPath: '/x', nodes: [] },
    log,
    state: result.state,
  }
}

describe('the offered logs of the owners files', () => {
  it('offers a second copy of a contact log, and ignores it with the warning', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    const forked = await A.fork(1, { anchors: [junk(stmt('other'))] })
    await A.anchor(X)
    addContact(A, A.snap())
    const name = await writeOwnersFile(root, { record: X.bytes, logs: [forked, C.snap()] }, true)
    const folder = await folderTrust({
      home: t.env.home,
      identity: undefined,
      project: P,
      branch: B,
      first,
      history: await readHistory(root, P, B),
    })
    expect(folder.logs.get(A.id)!.head).toBe(await A.head())
    expect(folder.forked).toHaveLength(1)
    expect(folder.forked[0]).toMatchObject({ person: A.id, at: 1, kept: true, sources: [`releases/${name}`] })
    expect(folder.forked[0]!.reason).toBe(
      `You hold a copy of the key log of A (2 entries, head ${await A.head()}). Another copy from ` +
        `releases/${name} differs from entry 1. You keep your copy; you need not do anything. If you own a ` +
        'project with this person, tell its owners: a recovery key leaked, or the person made two logs.',
    )
    // The log of the new owner C comes from the file: no trusted copy, one offered copy.
    expect(folder.logs.get(C.id)!.head).toBe(await C.head())
    expect(folder.walk.status).toBe('valid')
    if (folder.walk.status === 'valid') expect(folder.walk.steps.map((s) => s.rotation)).toEqual([null, X.id])
  })

  it('gives no log from an owners file that does not decode for this branch', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const N = await Person.make('N')
    const first = await firstPolicy([A], 1)
    const dev = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0, branch: 'dev' })
    await A.anchor(dev)
    addContact(A, A.snap())
    await writeOwnersFile(root, { record: dev.bytes, logs: [C.snap()] }, true)
    writeFileSync(
      join(root, 'releases', 'owners-v2-aaaaaaaaaaaa.json'),
      jsonText({ record: 'KCk=', logs: [logToJson(N.snap())] }),
    )
    const history = await readHistory(root, P, B)
    const folder = await folderTrust({ home: t.env.home, identity: undefined, project: P, branch: B, first, history })
    expect([...folder.logs.keys()]).toEqual([A.id])
    expect(folder.forked).toEqual([])
    // The walk of main ignores the change of dev.
    expect(folder.walk.status).toBe('valid')
    if (folder.walk.status === 'valid') expect(folder.walk.steps).toHaveLength(1)
  })
  it('gives no log from a change of another chain, and the reader logs are those of the trust file', async () => {
    const A = await Person.make('A')
    const M = await Person.make('M')
    const X = await Person.make('X')
    const first = await firstPolicy([A], 1)
    const other = await firstPolicy([A, X], 1)
    const theirs = await change({ before: firstStep(other), owners: [X], threshold: 1, from: 0 })
    expect(theirs.record.chain).not.toBe(first.id)
    addContact(A, A.snap())
    await writeOwnersFile(root, { record: theirs.bytes, logs: [X.snap()] }, true)
    // M runs the command and is no owner: the folder holds the log of M, and the trust file does not.
    const folder = await folderTrust({
      home: t.env.home,
      identity: await identityOf(M, M.snap()),
      project: P,
      branch: B,
      first,
      history: await readHistory(root, P, B),
    })
    // X is a next owner of another chain only: the walk and the trust file of this chain never read its log.
    expect([...folder.logs.keys()].toSorted()).toEqual([A.id, M.id].toSorted())
    expect([...readerLogs(folder).keys()]).toEqual([A.id])
    expect(trustOf(folder).logs.map((log) => log[0]!)).toHaveLength(1)
  })
})

describe('approvers and alone', () => {
  it('gives "1 of 2" for a 2-of-2 project after a change when one owner approved, and counts the owners of the step', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 2, from: 0 })
    await A.anchor(X)
    await writeOwnersFile(root, { record: X.bytes, logs: [A.snap(), C.snap()] }, true)
    const folder = await folderTrust({
      home: t.env.home,
      identity: undefined,
      project: P,
      branch: B,
      first,
      history: await readHistory(root, P, B),
    })
    if (folder.walk.status !== 'valid') throw Error(folder.walk.status)
    const steps = folder.walk.steps
    expect(steps.map((s) => s.policy.threshold)).toEqual([1, 2])
    expect(alone(steps).map((s) => [s.policy.id, s.policy.threshold])).toEqual(steps.map((s) => [s.policy.id, 1]))
    expect(everyOwner(steps).map((s) => [s.policy.id, s.policy.threshold])).toEqual(
      steps.map((s) => [s.policy.id, s.policy.owners.length]),
    )

    const one = await released(0, steps[1]!, [A])
    const options = { steps, logs: folder.logs }
    const check = await verifyRelease(one.bytes, one.signatures, options)
    expect(check).toMatchObject({ status: 'invalid', reason: '1 of 2 owners approved it.' })
    expect(await approvers(one.bytes, one.signatures, options)).toEqual([A.id])

    const both = await released(0, steps[1]!, [A, C])
    const done = await verifyRelease(both.bytes, both.signatures, options)
    expect(done.status).toBe('verified')
    expect(appliedStep(steps, done.policy)).toBe(steps[1])
    expect(await approvers(both.bytes, both.signatures, options)).toEqual(steps[1]!.policy.owners)
    // A release under the first policy after the cut: no owner approved it.
    const old = await released(0, steps[0]!, [A])
    expect(await approvers(old.bytes, old.signatures, options)).toEqual([])

    // A device key that two owners use counts for none of them: the list is the count of the check.
    const k = testKey('sk-ed25519')
    const D = await Person.make('D', [testKey('sk-ed25519')])
    await D.setDevices([k])
    const E = await Person.make('E', [k])
    const F = await Person.make('F')
    const three = await firstPolicy([D, E, F], 2)
    const shared = await released(0, firstStep(three), [D, E, F])
    const logs = await logsOf(D, E, F)
    const sharedOptions = { steps: [firstStep(three)], logs }
    expect(await verifyRelease(shared.bytes, shared.signatures, sharedOptions)).toMatchObject({
      status: 'invalid',
      reason: expect.stringContaining('1 of 2 owners approved it.'),
    })
    expect(await approvers(shared.bytes, shared.signatures, sharedOptions)).toEqual([F.id])
    const withoutE = shared.signatures.filter((s) => s.person !== E.id)
    expect(await approvers(shared.bytes, withoutE, sharedOptions)).toEqual(three.owners.filter((o) => o !== E.id))

    // Before E signs with k, the tool asks the check which items take part in the rule. No key signs for this.
    const refuse = (
      others: ReleaseSignature[],
      o: { logs?: Awaited<ReturnType<typeof logsOf>>; chains?: (Uint8Array[] | undefined)[] } = {},
    ) =>
      sharedRefusal(shared.bytes, others, {
        options: { ...sharedOptions, ...(o.logs ? { logs: o.logs } : {}) },
        chains: o.chains ?? [undefined],
        me: E.id,
        keys: [{ line: k.publicKey, type: 'sk-ssh-ed25519@openssh.com' }],
      })
    const byD = shared.signatures.find((s) => s.person === D.id)!
    const byF = shared.signatures.find((s) => s.person === F.id)!
    // D is complete with k at the head that the release names: with the approval of E, k counts for none of them.
    expect(await refuse([byD, byF])).toMatch(
      new RegExp(`^The approval of ${D.id} in the proof uses your device key SHA256:[A-Za-z0-9+/]{43}\\. `),
    )
    expect(await refuse([byD, byF])).toContain('Nothing was signed.')
    // A reader with no log of D cannot see the keys of D: k counts for none there too, as in the check.
    expect(await refuse([byD, byF], { logs: await logsOf(E, F) })).toContain(`The approval of ${D.id} in`)
    // These take no part in the rule, so k can count for E: a bad signature, the key in another spelling, a copy of
    // the signature as an item of F (the key log of F never held k), and no known chain.
    const other = await released(0, firstStep(three), [D])
    expect(await refuse([{ ...byD, signature: other.signatures[0]!.signature }, byF])).toBeUndefined()
    expect(await refuse([{ ...byD, key: byD.key + ' comment' }, byF])).toBeUndefined()
    expect(await refuse([{ ...byD, person: F.id }])).toBeUndefined()
    expect(await refuse([byD, byF], { chains: [] })).toBeUndefined()
    // D removes k and does not keep the release: the item of D fails at the head that the release names, D is not
    // complete, and k counts for E.
    await D.setDevices([testKey('sk-ed25519')])
    expect(await refuse([byD, byF], { logs: await logsOf(D, E, F) })).toBeUndefined()

    // The trust file for openRelease holds the first policy, both logs and the change.
    const trust = await trustFromJson(trustText(trustOf(folder)))
    expect(trust.policy).toEqual(first)
    expect([...trust.keylogs.keys()].toSorted()).toEqual([A.id, C.id].toSorted())
    expect(trust.changes).toEqual([X.bytes])
  })
})

describe('follow', () => {
  it('names both choices when the trust file and follow.json pick different rivals', async () => {
    const { A, B: Bp, C, D, first, X, Y } = await removedRival()
    const trust = await trustFile(first, [A.snap(), Bp.snap(), C.snap(), D.snap()], [X.bytes, Y.bytes], [Y.id])
    const read = () => folderTrust({ home: t.env.home, identity: undefined, project: P, branch: B, first, trust })
    let folder = await read()
    expect(folder.follow).toEqual([Y.id])
    expect(folder.walk.status).toBe('valid')
    if (folder.walk.status === 'valid') expect(folder.walk.steps.at(-1)!.rotation).toBe(Y.id)
    writeFollow(t.env.home, P, B, [X.id])
    folder = await read()
    expect(folder.follow).toEqual([X.id, Y.id].toSorted())
    expect(folder.walk).toMatchObject({
      status: 'conflict',
      version: 2,
      reason:
        `Your trust file follows ${Y.id} and this computer follows ${X.id}. Remove one: xpscapes owners follow ` +
        '--none 2, or edit the trust file.',
    })
  })
})

describe('one text for one pick and the sources of a record', () => {
  it('says "because you chose it." for an ID in follow.json and in the trust file, in the walk of each command', async () => {
    const { A, B: Bp, C, D, first, X, Y } = await removedRival()
    const trust = await trustFile(first, [A.snap(), Bp.snap(), C.snap(), D.snap()], [X.bytes, Y.bytes], [X.id])
    const read = () => folderTrust({ home: t.env.home, identity: undefined, project: P, branch: B, first, trust })
    const rivals = [X.id, Y.id].toSorted().join(', ')
    const text = (why: string) => `2 changes of owners have version 2: ${rivals}. You follow ${X.id} because ${why}.`
    let folder = await read()
    if (folder.walk.status !== 'valid') throw Error(folder.walk.status)
    expect(folder.walk.steps[1]!.warnings).toEqual([text('your trust file chooses it')])
    // The same pick in follow.json: the pick of this computer wins, as in openRelease (chosenHere).
    writeFollow(t.env.home, P, B, [X.id])
    folder = await read()
    expect(folder).toMatchObject({ follow: [X.id], trustFollow: [X.id], chosenHere: [X.id] })
    if (folder.walk.status !== 'valid') throw Error(folder.walk.status)
    expect(folder.walk.steps[1]!.warnings).toEqual([text('you chose it')])
    // Both records are of the trust file.
    expect(folder.sources).toEqual(
      new Map([
        [X.id, ['the trust file']],
        [Y.id, ['the trust file']],
      ]),
    )
  })

  it('names the node of a rival that came from it, and each source of a record that two places give', async () => {
    const { A, B: Bp, C, D, first, X, Y } = await removedRival()
    const trust = await trustFile(first, [A.snap(), Bp.snap(), C.snap(), D.snap()], [X.bytes])
    await writeOwnersFile(root, { record: X.bytes, logs: [] }, true)
    const history = await readHistory(root, P, B)
    const folder = await folderTrust({
      home: t.env.home,
      identity: undefined,
      project: P,
      branch: B,
      first,
      trust,
      history,
      node: { source: 'the node https://node.example', changes: [Y.bytes, X.bytes], logs: [] },
    })
    expect(folder.walk.status).toBe('conflict')
    const file = history.entries[0]!.file
    expect(sourcesText(folder, Y.id)).toBe('the node https://node.example')
    expect(sourcesText(folder, X.id)).toBe(
      [`releases/${file}`, 'the node https://node.example', 'the trust file'].toSorted().join(', '),
    )
    expect(sourcesText(folder, 'stmt1:' + '0'.repeat(64))).toBeUndefined()
  })
})

describe('one merge: mergeTrust of scape-core', () => {
  it('offers the records of the owners files and of a node, and counts each one that it ignores', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    const dev = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0, branch: 'dev' })
    await A.anchor(X)
    addContact(A, A.snap())
    const name = await writeOwnersFile(root, { record: X.bytes, logs: [A.snap(), C.snap()] }, true)
    // A file of another branch, and a file whose record is junk.
    await writeOwnersFile(root, { record: dev.bytes, logs: [] }, true)
    writeFileSync(join(root, 'releases', 'owners-v2-aaaaaaaaaaaa.json'), jsonText({ record: 'KCk=', logs: [] }))
    const history = await readHistory(root, P, B)
    const read = (node?: { changes: Uint8Array[]; logs: Signed[][] }) =>
      folderTrust({
        home: t.env.home,
        identity: undefined,
        project: P,
        branch: B,
        first,
        history,
        ...(node ? { node: { source: 'the node https://node.example', ...node } } : {}),
      })
    let folder = await read()
    expect(folder.records).toEqual([X.bytes])
    expect(folder).toMatchObject({ changesAdded: 1, changesIgnored: 2 })
    expect(ignoredText(folder)).toBe(
      'This computer did not take 2 offered records of changes of owners: a copy of a record that it holds ' +
        'already, no change of owners of this project and branch, or the limits of a trust file leave it out.',
    )
    expect(folder.walk.status).toBe('valid')
    // The node gives the same record again: a copy, ignored and counted.
    folder = await read({ changes: [X.bytes], logs: [] })
    expect(folder).toMatchObject({ changesAdded: 1, changesIgnored: 3 })
    expect(folder.records).toEqual([X.bytes])
    // With nothing ignored there is no text.
    expect(ignoredText({ changesIgnored: 0, logsIgnored: 0 })).toBeUndefined()
    expect(name).toMatch(/^owners-v2-/)
  })

  it('names the first 16 persons whose key logs a node left out, a contact by its name, then the number of the others', () => {
    const ids = Array.from({ length: 1040 }, (_, i) => 'keylog1:' + i.toString(16).padStart(64, '0'))
    const folder = { names: new Map([[ids[0]!, 'Ann\u001b[2J']]) } as unknown as FolderTrust
    const offer = { source: 'the node https://node.example', changes: [], logs: [], logsLeftOut: ids }
    const lines = leftOutLines(folder, offer)
    expect(lines).toHaveLength(17)
    expect(lines[0]).toBe(
      `The node left out the key log of Ann?[2J: its answer was full. Get it from the person: xpscapes contact add ${ids[0]} --node <address> --name <name>.`,
    )
    expect(lines[15]).toContain(`The node left out the key log of ${ids[15]}: its answer was full.`)
    expect(lines[16]).toBe('and 1024 more persons.')
    expect(leftOutLines(folder, { ...offer, logsLeftOut: ids.slice(0, 16) })).toHaveLength(16)
    expect(leftOutLines(folder, undefined)).toEqual([])
  })

  it('counts the offered key logs that the merge did not take, and names them in a second sentence', async () => {
    expect(ignoredText({ changesIgnored: 0, logsIgnored: 1 })).toBe(
      'This computer did not take 1 offered key log: it cannot be read, or the limits of a trust file leave it out.',
    )
    expect(ignoredText({ changesIgnored: 1, logsIgnored: 3 })).toBe(
      'This computer did not take 1 offered record of changes of owners: a copy of a record that it holds ' +
        'already, no change of owners of this project and branch, or the limits of a trust file leave it out. ' +
        'This computer did not take 3 offered key logs: they cannot be read, or the limits of a trust file leave ' +
        'them out.',
    )
    // A log of 128 entries, offered by a node as 18 copies of 128 down to 111 entries: the merge checks at most
    // 2,048 entries, so it takes the 17 longest copies and ignores one.
    const A = await Person.make('A')
    for (let i = 1; i < 128; i++) await A.append()
    const first = await firstPolicy([A], 1)
    const copies: Signed[][] = []
    for (let n = 128; n > 110; n--) copies.push(A.log.slice(0, n))
    const folder = await folderTrust({
      home: t.env.home,
      identity: undefined,
      project: P,
      branch: B,
      first,
      node: { source: 'the node https://node.example', changes: [], logs: copies },
    })
    expect(folder).toMatchObject({ changesIgnored: 0, logsIgnored: 1 })
    expect(folder.logs.get(A.id)!.entries).toHaveLength(128)
    expect(ignoredText(folder)).toBe(
      'This computer did not take 1 offered key log: it cannot be read, or the limits of a trust file leave it out.',
    )
  }, 120_000)

  it('names the contact in a text of a fork, and refuses a merge over its limits with a plain text', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    const forked = await A.fork(1, { anchors: [junk(stmt('other'))] })
    await A.anchor(junk(stmt('mine')))
    addContact(A, A.snap())
    const node = { source: 'the node https://node.example', changes: [], logs: [forked] }
    const folder = await folderTrust({ home: t.env.home, identity: undefined, project: P, branch: B, first, node })
    expect(folder.forked).toHaveLength(1)
    expect(folder.forked[0]!.reason).toContain('You hold a copy of the key log of A (')
    expect(folder.forked[0]!.reason).not.toContain(A.id)
    // 65 records of this branch: the trust takes 64 and ignores one. 257 records: a limit before work.
    const many = []
    for (let i = 0; i < 257; i++)
      many.push(
        (
          await change({
            before: firstStep(first),
            owners: [A],
            threshold: 1,
            from: i + 1,
            extra: { requireSourceTree: true },
          })
        ).bytes,
      )
    const withNode = (changes: Uint8Array[]) =>
      folderTrust({
        home: t.env.home,
        identity: undefined,
        project: P,
        branch: B,
        first,
        node: { source: 'the node https://node.example', changes, logs: [] },
      })
    expect(await withNode(many.slice(0, 65))).toMatchObject({ changesAdded: 64, changesIgnored: 1 })
    await expect(withNode(many)).rejects.toThrow(
      'The key logs and the changes of owners of this computer do not fit one trust: The list of offered changes ' +
        'of owners holds more than 256 records. Remove the owners files that do not belong.',
    )
  })

  it('offers the key logs and the record of an owners file outside releases/', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    const before = A.snap()
    await A.anchor(X)
    // The contact holds the log of A before the approval: only the file has the newer one.
    addContact(A, before)
    const read = (files?: { source: string; record: Uint8Array; logs: Signed[][] }[]) =>
      folderTrust({ home: t.env.home, identity: undefined, project: P, branch: B, first, ...(files ? { files } : {}) })
    expect((await read()).walk.status).toBe('valid')
    expect((await read()).records).toEqual([])
    const folder = await read([{ source: 'x.json', record: X.bytes, logs: [A.snap(), C.snap()] }])
    expect(folder.logs.get(A.id)!.head).toBe(await A.head())
    expect(folder.records).toEqual([X.bytes])
    if (folder.walk.status !== 'valid') throw Error(folder.walk.status)
    expect(folder.walk.steps.map((s) => s.rotation)).toEqual([null, X.id])
  })

  it('gives the stale answer of the shared rule (row 7 of verifyRelease) and its reset', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 3 })
    await A.anchor(X)
    addContact(A, A.snap())
    const trust = await trustFile(first, [A.snap(), C.snap()], [X.bytes])
    const read = (sequence: number) =>
      folderTrust({
        home: t.env.home,
        identity: undefined,
        project: P,
        branch: B,
        first,
        trust,
        checkpoint: { id: relId(sequence)!, sequence, rotation: null, segment: null },
      })
    expect((await read(2)).stale).toBeNull()
    const folder = await read(4)
    expect(folder.stale).toEqual({
      reason:
        'This reader accepted release 4 under the policy before, but the owners changed the policy at release 3. ' +
        `That release is not valid. Run xpscapes verify --reset to go back to release ${relId(2)}.`,
      reset: { id: relId(2), sequence: 2, rotation: null, segment: null },
    })
  })
})

describe('the trust file of a folder', () => {
  it('holds root null, no heads, and only the records of its own place and chain', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const other = await firstPolicy([A, C], 1)
    const mine = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 2 })
    const theirs = await change({ before: firstStep(other), owners: [A], threshold: 1, from: 2 })
    expect(theirs.record.chain).not.toBe(first.id)
    const folder = {
      project: WORLD_PROJECT,
      branch: WORLD_BRANCH,
      first,
      records: [mine.bytes, theirs.bytes],
      signed: new Map([[A.id, A.snap()]]),
      follow: [],
    } as unknown as FolderTrust
    const trust = trustOf(folder)
    expect(trust.root).toBeNull()
    expect(trust.heads).toEqual([])
    expect(trust.changes).toEqual([mine.bytes])
  })
})
