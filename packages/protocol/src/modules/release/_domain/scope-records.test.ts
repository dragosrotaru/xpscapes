import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { inception, oneFormText, testKey } from '../../identity/_domain/testing.ts'
import { NEVER_FOR_AGENTS } from '../../people/_domain/records.ts'
import { policyId, policyOrder, type PolicyContent } from './policy.ts'
import { decodeRecord, encodeRecord, recordId } from './record.ts'
import type { ReleaseSignature } from './release.ts'
import {
  decodeBootstrapHex,
  decodeGrant,
  decodeHead,
  decodeRevoke,
  encodeBootstrap,
  encodeGrant,
  encodeHead,
  encodeRevoke,
  GRANT_FORM,
  HEAD_FORM,
  HEAD_NAMESPACE,
  HEAD_SCOPES,
  loadBootstrap,
  loadBootstrapHex,
  needKey,
  readerOf,
  REVOKE_FORM,
  ROOT_BOOTSTRAP,
  ROOT_BOOTSTRAP_HEX,
  ROOT_FILE_FORM,
  ROOT_FILE_LOGS,
  ROOT_HEAD_SIGNERS,
  SCOPE_BOUNDS,
  SCOPE_DELEGATE,
  SCOPE_END_DATE,
  SCOPE_LIMITS,
  SCOPE_PREVIOUS,
  SCOPE_ROLE,
  SCOPE_THROUGH,
  scopeSlot,
  type Need,
  type RootRef,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRevoke,
} from './scope.ts'

/** The calls of verifyLog, to see that a check of the form comes before the work of the signatures. */
const verified = vi.hoisted(() => ({ count: 0 }))
vi.mock('../../identity/_domain/keylog.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../identity/_domain/keylog.ts')>()
  return {
    ...real,
    verifyLog: (...args: Parameters<typeof real.verifyLog>) => {
      verified.count++
      return real.verifyLog(...args)
    },
  }
})

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const stmt = (word: string) => 'stmt1:' + sha(word)
const person = (word: string) => 'keylog1:' + sha(word)
const fromHex = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'))
const refusal = (run: () => unknown) => {
  try {
    run()
    return null
  } catch (error) {
    return (error as Error).message
  }
}
const refusalOf = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return null
  } catch (error) {
    return (error as Error).message
  }
}

const root: RootRef = { project: 'xpscapes', branch: 'root', chain: 'policy1:' + sha('first') }
const owner = person('owner')
const grant: ScopeGrant = {
  v: 1,
  kind: 'scope-grant',
  root,
  rootVersion: 1,
  project: 'software:xpscapes-cli',
  branch: 'main',
  previous: null,
  validThrough: null,
  delegate: { owners: [owner], threshold: 1 },
  rotation: null,
  expires: '2027-12-01T00:00:00Z',
}
const revoke: ScopeRevoke = {
  v: 1,
  kind: 'scope-revoke',
  root,
  rootVersion: 1,
  project: 'software:xpscapes-cli',
  branch: 'main',
  previous: stmt('grant'),
  validThrough: null,
}

/** A grant with some fields changed, as bytes. */
const grantBytes = (edit: Record<string, unknown>) => encodeRecord({ ...grant, ...edit } as never)
/** A person with the first entry of a key log from a fixed seed. */
async function made(seed: string) {
  const device = testKey('ed25519', 'scope records test ' + seed)
  const first = await inception([device], [testKey('sk-ed25519', 'scope records test next ' + seed)])
  return { id: await recordId('keylog1', first.bytes), first }
}
/** A root file with no log. */
const rootFile = (project: string, policy: object) =>
  encodeRecord({ v: 1, project, branch: 'root', first: policy, logs: [] } as never)

describe('the reader of a project', () => {
  it('is scope for a role project, bad for a role prefix with a bad name, and plain for each other project', () => {
    expect(readerOf('software:xpscapes-cli')).toBe('scope')
    expect(readerOf('registry:xpscapes')).toBe('scope')
    for (const project of ['software:', 'software:Cli', 'registry:-x', 'registry:' + 'a'.repeat(65), 'software:a b'])
      expect(readerOf(project), project).toBe('bad')
    for (const project of ['xpscapes', 'project1:aurora', 'Software:cli', 'agent:cli', 'softwares:cli', ''])
      expect(readerOf(project), project).toBe('plain')
    expect(readerOf(7 as unknown as string)).toBe('bad')
  })
})

describe('the fixed values of the scope module', () => {
  it('has the namespace of a head and the limits of the interface', () => {
    expect(HEAD_NAMESPACE).toBe('xpscapes-scope-head@1')
    expect(SCOPE_LIMITS).toEqual({
      records: 64,
      headsRead: 64,
      headsOffered: 16,
      headsPerSet: 2,
      headsPerRoot: 16,
      headSignatures: 16,
      carry: 64,
      carryPath: 64,
      headScopes: 64,
      recordBytes: 65536,
      rootVersionMax: 65536,
      signatureChars: 32768,
      later: 1024,
      held: 1025,
      headLifeMs: 30 * 86_400_000,
      headLifeToolMs: 29 * 86_400_000,
      grantLifeMs: 400 * 86_400_000,
      grantLifeToolMs: 399 * 86_400_000,
      skewMs: 15 * 60_000,
      evidenceBytes: 2 * 1024 * 1024,
      rootLogs: 32,
      postRecords: 256,
    })
  })

  it('never lets an agent sign a grant, a revoke or a head', () => {
    expect(NEVER_FOR_AGENTS).toEqual(expect.arrayContaining(['scope-grant', 'scope-revoke', 'scope-head']))
  })
})

describe('the key of a need', () => {
  const ref = root
  const needs: Need[] = [
    { kind: 'keylog', person: owner },
    { kind: 'keylog', person: owner, after: stmt('head') },
    { kind: 'change', version: 3 },
    { kind: 'record', id: stmt('r') },
    { kind: 'head', root: ref },
    { kind: 'grant', root: ref, project: 'software:a', branch: 'main', after: null },
    { kind: 'grant', root: ref, project: 'software:b', branch: 'main', after: null },
  ]

  it('has one case for each kind and changes with each field', () => {
    expect(needKey(needs[0]!)).toBe('keylog\t' + owner + '\t')
    expect(needKey(needs[2]!)).toBe('change\t3')
    expect(needKey(needs[4]!)).toBe('head\txpscapes\troot\t' + root.chain)
    expect(needKey(needs[5]!)).toBe('grant\txpscapes\troot\t' + root.chain + '\tsoftware:a\tmain\t')
    expect(new Set(needs.map(needKey)).size).toBe(needs.length)
    const grantNeed = needs[5] as Extract<Need, { kind: 'grant' }>
    const variants: Need[] = [
      { ...grantNeed, root: { ...ref, project: 'other' } },
      { ...grantNeed, root: { ...ref, branch: 'other' } },
      { ...grantNeed, root: { ...ref, chain: 'policy1:' + sha('other') } },
      { ...grantNeed, branch: 'other' },
      { ...grantNeed, after: stmt('tip') },
    ]
    for (const variant of variants) expect(needKey(variant)).not.toBe(needKey(grantNeed))
    expect(needKey({ kind: 'head', root: { ...ref, chain: 'policy1:' + sha('other') } })).not.toBe(needKey(needs[4]!))
  })

  it('keeps two grant needs of two scopes and one head need as three', () => {
    const list = [needs[5]!, needs[4]!, needs[6]!, needs[4]!, needs[5]!]
    expect(new Map(list.map((need) => [needKey(need), need])).size).toBe(3)
  })

  it('cannot join two names into one key: a space in a name stays apart from the next field', () => {
    const a: Need = { kind: 'head', root: { project: 'a b', branch: 'c', chain: root.chain } }
    const b: Need = { kind: 'head', root: { project: 'a', branch: 'b c', chain: root.chain } }
    expect(needKey(a)).not.toBe(needKey(b))
  })
})

describe('a grant and a revoke', () => {
  it('come back the same from their bytes', () => {
    expect(decodeGrant(encodeGrant(grant))).toEqual(grant)
    expect(decodeRevoke(encodeRevoke(revoke))).toEqual(revoke)
    const full: ScopeGrant = {
      ...grant,
      previous: stmt('before'),
      validThrough: { project: grant.project, branch: grant.branch, sequence: 4, id: stmt('r4') },
      delegate: { owners: [owner], threshold: 1, requireAttested: true },
      rotation: { minThreshold: 1, allowedOwners: policyOrder([owner, person('b')]) },
    }
    expect(decodeGrant(encodeGrant(full))).toEqual(full)
  })

  it('drop a field that holds undefined when they are written, as a policy record does', () => {
    const loose = { ...grant, delegate: { owners: [owner], threshold: 1, requiredSuites: undefined } }
    expect(encodeGrant(loose)).toEqual(encodeGrant(grant))
  })

  it('refuse a value that is no bytes with the text of the fields', () => {
    expect(refusal(() => decodeGrant('x' as unknown as Uint8Array))).toBe(GRANT_FORM)
    expect(refusal(() => decodeRevoke([1] as unknown as Uint8Array))).toBe(REVOKE_FORM)
  })

  it('refuse one byte over 65,536 before the decode, and take a record up to the limit', () => {
    const over = new Uint8Array(65_537)
    expect(refusal(() => decodeGrant(over))).toBe(GRANT_FORM)
    expect(refusal(() => decodeRevoke(over))).toBe(REVOKE_FORM)
  })

  it('give each text of a grant in the order of its groups', () => {
    expect(refusal(() => decodeGrant(grantBytes({ project: 'xpscapes' })))).toBe(SCOPE_ROLE)
    expect(refusal(() => decodeGrant(grantBytes({ rootVersion: 65_537 })))).toBe(SCOPE_PREVIOUS)
    expect(refusal(() => decodeGrant(grantBytes({ rootVersion: 65_536 })))).toBeNull()
    expect(
      refusal(() =>
        decodeGrant(grantBytes({ validThrough: { project: grant.project, branch: 'x', sequence: 1, id: stmt('r') } })),
      ),
    ).toBe(SCOPE_THROUGH)
    expect(
      refusal(() => decodeGrant(grantBytes({ delegate: { owners: [owner], threshold: 1, chain: root.chain } }))),
    ).toBe(SCOPE_DELEGATE)
    expect(
      refusal(() => decodeGrant(grantBytes({ rotation: { minThreshold: 1, allowedOwners: [person('b')] } }))),
    ).toBe(SCOPE_BOUNDS)
    expect(refusal(() => decodeGrant(grantBytes({ expires: '2027-02-30T00:00:00Z' })))).toBe(SCOPE_END_DATE)
  })

  it('share one slot at one position of the chain, and a slot changes with each field of it', async () => {
    const slot = await scopeSlot(grant)
    expect(slot).toBe(await scopeSlot({ ...revoke, previous: null as unknown as string }))
    const own =
      'slot1:' +
      sha(
        encodeRecord({
          kind: 'scope',
          root: { ...root },
          rootVersion: 1,
          project: grant.project,
          branch: grant.branch,
          after: null,
        }),
      )
    expect(slot).toBe(own)
    for (const other of [
      { ...grant, rootVersion: 2 },
      { ...grant, previous: stmt('x') },
      { ...grant, branch: 'other' },
      { ...grant, project: 'registry:xpscapes' },
      { ...grant, root: { ...root, chain: 'policy1:' + sha('other') } },
    ])
      expect(await scopeSlot(other)).not.toBe(slot)
    // The fields that are not in the slot do not change it.
    expect(await scopeSlot({ ...grant, expires: '2028-01-01T00:00:00Z', rotation: null })).toBe(slot)
  })
})

describe('a head', () => {
  const signer = testKey('ed25519', 'scope records test head signer')
  const signerId = person('signer')
  const head: ScopeHead = {
    v: 1,
    kind: 'scope-head',
    root,
    rootTop: null,
    scopes: [{ project: 'software:xpscapes-cli', branch: 'main', tip: stmt('grant'), delegateTop: null }],
    expires: '2027-01-14T00:00:00Z',
    signers: [signerId],
  }
  const bytes = encodeHead(head)
  const item: ReleaseSignature = {
    person: signerId,
    key: signer.publicKey,
    signature: signer.sign(bytes, HEAD_NAMESPACE),
  }

  it('comes back the same from its bytes', () => {
    expect(decodeHead({ bytes, signatures: [item] })).toEqual(head)
  })

  it('checks the form only: a signature of other bytes, in its one form, passes the form', () => {
    const other = { ...item, signature: signer.sign(new Uint8Array([1]), HEAD_NAMESPACE) }
    expect(decodeHead({ bytes, signatures: [other] })).toEqual(head)
    expect(decodeHead({ bytes, signatures: [{ ...item, signature: oneFormText(32_768) }] })).toEqual(head)
    // The limit is on the characters of the text, in any form: exactly 32,768 passes and one more does not.
    expect(decodeHead({ bytes, signatures: [{ ...item, signature: 'x'.repeat(32_768) }] })).toEqual(head)
    expect(refusal(() => decodeHead({ bytes, signatures: [{ ...item, signature: 'x'.repeat(32_769) }] }))).toBe(
      HEAD_FORM,
    )
  })

  it('refuses a file that is not a file', () => {
    expect(refusal(() => decodeHead(null as never))).toBe(HEAD_FORM)
    expect(refusal(() => decodeHead({ bytes } as never))).toBe(HEAD_FORM)
    expect(refusal(() => decodeHead({ bytes, signatures: [item], id: 'x' } as never))).toBe(HEAD_FORM)
    expect(refusal(() => decodeHead({ bytes: 'x', signatures: [item] } as never))).toBe(HEAD_FORM)
  })

  it('checks the count and the size of the items before the record', () => {
    const junk = new Uint8Array([0xff])
    expect(refusal(() => decodeHead({ bytes: junk, signatures: [] }))).toBe(HEAD_FORM)
    expect(refusal(() => decodeHead({ bytes: junk, signatures: [item] }))).toBe(HEAD_FORM)
    // The scopes are read last: a file fault wins over a fault of the scopes.
    const noScope = encodeRecord({ ...head, scopes: [] } as never)
    expect(refusal(() => decodeHead({ bytes: noScope, signatures: [item] }))).toBe(HEAD_SCOPES)
    expect(refusal(() => decodeHead({ bytes: noScope, signatures: [] }))).toBe(HEAD_FORM)
  })
})

/** An owner whose first entry has two devices, so two signatures, and a head signer with one device. */
const ordered = await (async () => {
  const devices = [testKey('ed25519', 'scope records order 1'), testKey('ed25519', 'scope records order 2')]
  const entry = await inception(devices, [testKey('sk-ed25519', 'scope records order next')])
  return { entry, two: { id: await recordId('keylog1', entry.bytes) }, signer: await made('order signer') }
})()

describe('a root file', () => {
  it('gives the pin with the ID of its first policy, and the first entry of each log in order', async () => {
    const a = await made('a')
    const b = await made('b')
    const [o, h] = a.id < b.id ? [a, b] : [b, a]
    const first: PolicyContent = { owners: [o.id], threshold: 1, headSigners: { owners: [h.id], threshold: 1 } }
    const logs = [a, b]
      .toSorted((x, y) => (x.id < y.id ? -1 : 1))
      .map((p) => ({ bytes: Buffer.from(p.first.bytes).toString('base64'), signatures: p.first.signatures }))
    const loaded = await loadBootstrap(encodeBootstrap({ v: 1, project: 'xpscapes', branch: 'root', first, logs }))
    expect(loaded.pin).toEqual({
      project: 'xpscapes',
      branch: 'root',
      first: { id: await policyId(first), owners: [o.id], threshold: 1, headSigners: first.headSigners },
    })
    expect(loaded.logs.map((log) => log.person)).toEqual([a.id, b.id].toSorted())
    expect(loaded.logs.every((log) => log.entries.length === 1)).toBe(true)
  })

  it('refuses bytes that are no record, and a role prefix with its own text', async () => {
    expect(await refusalOf(() => loadBootstrap(new Uint8Array([0xff])))).toBe(ROOT_FILE_FORM)
    const first = { owners: [owner], threshold: 1, headSigners: { owners: [person('h')], threshold: 1 } }
    expect(await refusalOf(() => loadBootstrap(rootFile('software:x', first)))).toBe(SCOPE_ROLE)
    expect(await refusalOf(() => loadBootstrap(rootFile('x', { owners: [owner], threshold: 1 })))).toBe(
      ROOT_HEAD_SIGNERS,
    )
    expect(await refusalOf(() => loadBootstrap(rootFile('x', first)))).toBe(ROOT_FILE_LOGS)
  })

  describe('the signatures of a log item', () => {
    const { entry, two, signer } = ordered
    const first: PolicyContent = { owners: [two.id], threshold: 1, headSigners: { owners: [signer.id], threshold: 1 } }
    const up = entry.signatures.toSorted(compareUtf8)
    const down = up.toReversed()
    /** The root file with these signatures in the item of the owner, written as given. */
    const file = (signatures: string[], other = signer.first.signatures) =>
      encodeRecord({
        v: 1,
        project: 'xpscapes',
        branch: 'root',
        first: first as never,
        logs: [
          { person: two.id, bytes: Buffer.from(entry.bytes).toString('base64'), signatures },
          { person: signer.id, bytes: Buffer.from(signer.first.bytes).toString('base64'), signatures: other },
        ]
          .toSorted((x, y) => compareUtf8(x.person, y.person))
          .map((item) => ({ bytes: item.bytes, signatures: item.signatures })),
      })
    /** Two signature texts in the one form: the first is longer and comes first by its UTF-8 bytes. */
    const longFirst = (() => {
      const texts = Array.from({ length: 60 }, (_, i) => oneFormText(300 + 7 * i))
      for (const a of texts) for (const b of texts) if (a.length > b.length && compareUtf8(a, b) < 0) return [a, b]
      throw new Error('No pair of texts.')
    })()

    it('takes them in strictly ascending order of their text', async () => {
      expect(compareUtf8(up[0]!, up[1]!)).toBeLessThan(0)
      expect((await loadBootstrap(file(up))).logs.map((log) => log.person)).toEqual([two.id, signer.id].toSorted())
    })

    it('refuses the same file with the two signatures swapped, and one signature two times', async () => {
      expect(await refusalOf(() => loadBootstrap(file(down)))).toBe(ROOT_FILE_LOGS)
      expect(await refusalOf(() => loadBootstrap(file([up[0]!, up[0]!])))).toBe(ROOT_FILE_LOGS)
      expect(await refusalOf(() => loadBootstrap(file([...up, up[1]!])))).toBe(ROOT_FILE_LOGS)
    })

    it('checks the order with the form of the items, before it verifies a signature', async () => {
      verified.count = 0
      expect(
        await refusalOf(() => loadBootstrap(file(up, [...signer.first.signatures, ...signer.first.signatures]))),
      ).toBe(ROOT_FILE_LOGS)
      expect(await refusalOf(() => loadBootstrap(file(down)))).toBe(ROOT_FILE_LOGS)
      expect(verified.count).toBe(0)
      await loadBootstrap(file(up))
      expect(verified.count).toBe(2)
    })

    it('compares the UTF-8 bytes of the texts, not their length', async () => {
      // Two texts that are no signatures of the entry: the form passes, then the verification refuses the file.
      verified.count = 0
      expect(await refusalOf(() => loadBootstrap(file(longFirst)))).toBe(ROOT_FILE_LOGS)
      expect(verified.count).toBeGreaterThan(0)
      verified.count = 0
      expect(await refusalOf(() => loadBootstrap(file(longFirst.toReversed())))).toBe(ROOT_FILE_LOGS)
      expect(verified.count).toBe(0)
    })

    it('are written in that order by the encoder, from each order', () => {
      const value = (signatures: string[]) => ({
        v: 1 as const,
        project: 'xpscapes',
        branch: 'root',
        first,
        logs: (decodeRecord(file(signatures)) as { logs: never }).logs,
      })
      const written = sha(encodeBootstrap(value(up)))
      expect(sha(file(up))).toBe(written)
      expect(sha(encodeBootstrap(value(down)))).toBe(written)
    })
  })

  describe('the built-in root file constant and its hex decoder', () => {
    it('pins the live ceremony ROOT_BOOTSTRAP and decodes cleanly to the owner root policy ID', async () => {
      expect(typeof ROOT_BOOTSTRAP).toBe('string')
      const loaded = await loadBootstrapHex(ROOT_BOOTSTRAP!)
      expect(loaded.pin.project).toBe('xpscapes')
      expect(loaded.pin.branch).toBe('root')
      expect(loaded.pin.first.id).toBe('policy1:800499cc352c9d20cd0a8ab12e3e0ea7dd251b727aea96a5e1a243bd1de705a6')
    })

    it('decodes lower-case hex into fresh bytes each time and loads the root file', async () => {
      const o = await made('hex owner')
      const h = await made('hex head')
      const first: PolicyContent = { owners: [o.id], threshold: 1, headSigners: { owners: [h.id], threshold: 1 } }
      const [a, b] = [o, h].toSorted((x, y) => compareUtf8(x.id, y.id))
      const raw = encodeBootstrap({
        v: 1,
        project: 'xpscapes',
        branch: 'root',
        first,
        logs: [a!, b!].map((p) => ({
          bytes: Buffer.from(p.first.bytes).toString('base64'),
          signatures: p.first.signatures,
        })),
      })
      const text = Buffer.from(raw).toString('hex')
      const firstCopy = decodeBootstrapHex(text)
      const secondCopy = decodeBootstrapHex(text)
      expect(firstCopy).toEqual(raw)
      expect(secondCopy).toEqual(raw)
      expect(firstCopy).not.toBe(secondCopy)
      firstCopy[0] = firstCopy[0]! ^ 0xff
      expect(decodeBootstrapHex(text)).toEqual(raw)
      const loaded = await loadBootstrapHex(text)
      expect(loaded.pin.project).toBe('xpscapes')
      expect(loaded.pin.branch).toBe('root')
      expect(loaded.pin.first.id).toBe(await policyId(first))
      expect(loaded.logs.map((log) => log.person)).toEqual([a!.id, b!.id])
    })

    it('refuses a hex text that is not lower-case hex of even length, with one exact text', async () => {
      for (const bad of [
        '',
        'a',
        'abc',
        '0A',
        'DEADBEEF',
        'zz',
        '0x00',
        ' 00',
        '00\n',
        '\uFEFF00',
        null as unknown as string,
        undefined as unknown as string,
        123 as unknown as string,
      ]) {
        expect(
          refusal(() => decodeBootstrapHex(bad)),
          JSON.stringify(bad),
        ).toBe(ROOT_BOOTSTRAP_HEX)
        expect(await refusalOf(() => loadBootstrapHex(bad)), JSON.stringify(bad)).toBe(ROOT_BOOTSTRAP_HEX)
      }
      // Valid lower-case hex of bytes that are not a root file passes hex decode and gets ROOT_FILE_FORM.
      expect(await refusalOf(() => loadBootstrapHex('ff'))).toBe(ROOT_FILE_FORM)
    })
  })
})

type Row = { name: string; bytes: string; refusal: string | null; id?: string; slot?: string; chain?: string }
type HeadRow = Row & { signatures: ReleaseSignature[] }
const keysOf = (row: object) => Object.keys(row)
const stmtOf = (bytes: Uint8Array) =>
  'stmt1:' + sha(Buffer.concat([Buffer.from('xpscapes:stmt1\0'), Buffer.from(bytes)]))
const texts = (list: Row[]) => new Set(list.map((row) => row.refusal))

describe('the record forms of the vector file scope-v1.json', () => {
  const file = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../../test-vectors/scope-v1.json'), 'utf8'),
  ) as {
    grants: Row[]
    revokes: Row[]
    heads: HeadRow[]
    bootstraps: Row[]
  }

  it('has exactly the fixed names in each row', () => {
    for (const row of [...file.grants, ...file.revokes])
      expect(keysOf(row)).toEqual(
        row.refusal === null ? ['name', 'bytes', 'refusal', 'id', 'slot'] : ['name', 'bytes', 'refusal'],
      )
    for (const row of file.heads)
      expect(keysOf(row)).toEqual(
        row.refusal === null
          ? ['name', 'bytes', 'signatures', 'refusal', 'id']
          : ['name', 'bytes', 'signatures', 'refusal'],
      )
    for (const row of file.bootstraps)
      expect(keysOf(row)).toEqual(
        row.refusal === null ? ['name', 'bytes', 'refusal', 'chain'] : ['name', 'bytes', 'refusal'],
      )
    for (const list of [file.grants, file.revokes, file.heads, file.bootstraps])
      expect(new Set(list.map((row) => row.name)).size).toBe(list.length)
  })

  it('gives each grant and revoke its answer, its ID and its slot', async () => {
    for (const [list, decode, encode] of [
      [file.grants, decodeGrant, encodeGrant],
      [file.revokes, decodeRevoke, encodeRevoke],
    ] as const) {
      for (const row of list) {
        const bytes = fromHex(row.bytes)
        expect(
          refusal(() => decode(bytes)),
          row.name,
        ).toBe(row.refusal)
        if (row.refusal !== null) continue
        const record = decode(bytes)
        expect(Buffer.from((encode as (r: typeof record) => Uint8Array)(record)).toString('hex'), row.name).toBe(
          row.bytes,
        )
        expect(row.id, row.name).toBe(stmtOf(bytes))
        expect(row.slot, row.name).toBe(await scopeSlot(record))
      }
    }
  })

  it('gives each head its answer and its ID', () => {
    for (const row of file.heads) {
      const bytes = fromHex(row.bytes)
      expect(
        refusal(() => decodeHead({ bytes, signatures: row.signatures })),
        row.name,
      ).toBe(row.refusal)
      if (row.refusal !== null) continue
      expect(Buffer.from(encodeHead(decodeHead({ bytes, signatures: row.signatures }))).toString('hex')).toBe(row.bytes)
      expect(row.id, row.name).toBe(stmtOf(bytes))
    }
  })

  it('gives each root file its answer and its chain', async () => {
    for (const row of file.bootstraps) {
      const bytes = fromHex(row.bytes)
      let answer: string | null = null
      let chain: string | undefined
      try {
        chain = (await loadBootstrap(bytes)).pin.first.id
      } catch (error) {
        answer = (error as Error).message
      }
      expect(answer, row.name).toBe(row.refusal)
      expect(chain, row.name).toBe(row.chain)
      if (row.refusal === null)
        expect(Buffer.from(encodeBootstrap(decodeRecord(bytes) as never)).toString('hex'), row.name).toBe(row.bytes)
    }
  })

  it('holds each text of each decoder, and good forms of each record', () => {
    expect(texts(file.grants)).toEqual(
      new Set([
        null,
        GRANT_FORM,
        SCOPE_ROLE,
        SCOPE_PREVIOUS,
        SCOPE_THROUGH,
        SCOPE_DELEGATE,
        SCOPE_BOUNDS,
        SCOPE_END_DATE,
      ]),
    )
    expect(texts(file.revokes)).toEqual(new Set([null, REVOKE_FORM, SCOPE_PREVIOUS, SCOPE_THROUGH]))
    expect(texts(file.heads)).toEqual(new Set([null, HEAD_FORM, HEAD_SCOPES]))
    expect(texts(file.bootstraps)).toEqual(
      new Set([null, ROOT_FILE_FORM, SCOPE_ROLE, ROOT_HEAD_SIGNERS, ROOT_FILE_LOGS]),
    )
    for (const list of [file.grants, file.revokes, file.heads, file.bootstraps])
      expect(list.filter((row) => row.refusal === null).length).toBeGreaterThanOrEqual(3)
  })
})
