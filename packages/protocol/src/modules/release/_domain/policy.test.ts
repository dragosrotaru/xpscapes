import { describe, expect, it } from 'vitest'
import { decodeRecord } from './record.ts'
import { POLICY_ID_PREFIX, policyId, policyProblem, policyRecord, readOwnerPolicy } from './policy.ts'

const A = 'keylog1:' + 'a'.repeat(64)
const B = 'keylog1:' + 'b'.repeat(64)
const C = 'keylog1:' + '0123456789abcdef'.repeat(4)

/**
 * The expected IDs come from the three copies of this rule before they were joined: `policyId` of the
 * command-line tool, `computePolicyId` of scape-core and `computePolicyId` of the node (commit a0c86c1). All three
 * gave these IDs. A change of an ID breaks each policy that a project file, a node or a release already holds.
 */
const FIXED: readonly [Parameters<typeof policyId>[0], string][] = [
  [{ owners: [A], threshold: 1 }, 'policy1:73a8cc76bdfa8c3e7aae3cfe56a225388d7084326bd5172e97bdd1798ddd988b'],
  [{ owners: [A, B], threshold: 2 }, 'policy1:6199ee48dcd40ac042104526a6fbad0db18ef230310628195dc7851430624606'],
  [
    { owners: [B, A], threshold: 1, version: 3 },
    'policy1:9dadb1cfdb44217e7b3e80c240a12000db58207c98c70db9640eb3740a30640d',
  ],
  [
    { owners: [A, B, C], threshold: 2, requiredSuites: ['ssh-mldsa65-ed25519@xpscapes'] },
    'policy1:b839ad1cc572cbb02b1684b6ef101b2a544517eec9fec020ea6a579ce25d1d6f',
  ],
  [
    { owners: [C], threshold: 1, version: 1, requiredSuites: [] },
    'policy1:219c3012d10d2e19c046d0675b8913972e8d938b7853b01cbe09c0c7d02e415d',
  ],
]

describe('the ID of an ownership policy', () => {
  it('is the ID that the three earlier copies gave', async () => {
    for (const [policy, id] of FIXED) expect(await policyId(policy)).toBe(id)
  })

  it('keeps these IDs, and the reader refuses a version with no chain, a version of 1 and an unknown suite', () => {
    expect(FIXED.map(([policy]) => policyProblem(policy))).toEqual([
      undefined,
      undefined,
      'A policy with a version must have a chain.',
      'The required suites are not at most 4 distinct key types.',
      'A genesis policy has no version field.',
    ])
  })

  it('holds each new field in the ID: two meanings never share one ID', async () => {
    const chain = 'policy1:' + 'c'.repeat(64)
    const ids = await Promise.all(
      [
        { owners: [A], threshold: 1 },
        { owners: [A], threshold: 1, version: 2, chain },
        { owners: [A], threshold: 1, requireAttested: true },
        { owners: [A], threshold: 1, requireSourceTree: true },
        { owners: [A], threshold: 1, forbidGuardians: false },
        { owners: [A], threshold: 1, version: 2, chain, requireAttested: true, requireSourceTree: true },
      ].map(policyId),
    )
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('is the prefix and the SHA-256 of the record bytes', async () => {
    const policy = { owners: [A], threshold: 1 }
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', policyRecord(policy) as Uint8Array<ArrayBuffer>),
    )
    const hex = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('')
    expect(await policyId(policy)).toBe(POLICY_ID_PREFIX + hex)
  })

  it('keeps the order of the owners', async () => {
    expect(await policyId({ owners: [A, B], threshold: 1 })).not.toBe(await policyId({ owners: [B, A], threshold: 1 }))
  })

  it('leaves out an absent field: an empty list of suites is a different policy', async () => {
    expect(await policyId({ owners: [A], threshold: 1, requiredSuites: [] })).not.toBe(
      await policyId({ owners: [A], threshold: 1 }),
    )
    expect(await policyId({ owners: [A], threshold: 1, version: undefined })).toBe(
      await policyId({ owners: [A], threshold: 1 }),
    )
  })
})

describe('the record of an ownership policy', () => {
  it('holds the kind, the version of the record and only the fields that the policy has', () => {
    expect(decodeRecord(policyRecord({ owners: [A], threshold: 1 }))).toEqual({
      v: 1,
      kind: 'policy',
      owners: [A],
      threshold: 1,
    })
    expect(decodeRecord(policyRecord({ owners: [A, B], threshold: 2, version: 2, requiredSuites: ['x'] }))).toEqual({
      v: 1,
      kind: 'policy',
      owners: [A, B],
      threshold: 2,
      version: 2,
      requiredSuites: ['x'],
    })
  })
})

describe('the one canonical form of a policy', () => {
  const chain = 'policy1:' + 'c'.repeat(64)
  const base = { owners: [A, B], threshold: 2 }

  it('accepts each field in its one form', () => {
    for (const content of [
      base,
      { ...base, version: 2, chain },
      { ...base, version: 9007199254740991, chain },
      { ...base, requiredSuites: [] },
      { ...base, requiredSuites: ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'] },
      { ...base, requireAttested: true, requireSourceTree: true, forbidGuardians: false },
      { ...base, version: undefined },
      { owners: Array.from({ length: 16 }, (_, i) => 'keylog1:' + i.toString(16).repeat(64)), threshold: 16 },
    ])
      expect(policyProblem(content)).toBeUndefined()
  })

  it('refuses each other form with a reason', () => {
    const refused: [unknown, RegExp][] = [
      [null, /not an object/],
      [[base], /not an object/],
      [{ ...base, id: 'policy1:' + 'a'.repeat(64) }, /unknown field "id"/],
      [{ ...base, guardians: [] }, /unknown field/],
      [{ owners: [], threshold: 1 }, /owners/],
      [{ owners: [A, A], threshold: 1 }, /owners/],
      [{ owners: ['keylog1:' + 'A'.repeat(64)], threshold: 1 }, /owners/],
      [{ owners: 'keylog1:' + 'a'.repeat(64), threshold: 1 }, /owners/],
      [
        { owners: Array.from({ length: 17 }, (_, i) => 'keylog1:' + i.toString(16).padStart(64, '0')), threshold: 1 },
        /owners/,
      ],
      [{ ...base, threshold: 0 }, /threshold/],
      [{ ...base, threshold: 3 }, /threshold/],
      [{ ...base, threshold: 1.5 }, /threshold/],
      [{ ...base, threshold: '2' }, /threshold/],
      [{ ...base, version: 1 }, /genesis/],
      [{ ...base, version: 1, chain }, /genesis/],
      [{ ...base, version: 0, chain }, /version/],
      [{ ...base, version: 2.5, chain }, /version/],
      [{ ...base, version: '2', chain }, /version/],
      [{ ...base, version: 2 }, /must have a chain/],
      [{ ...base, chain }, /must have a version/],
      [{ ...base, version: 2, chain: 'policy1:short' }, /chain/],
      [{ ...base, version: 2, chain: 'keylog1:' + 'c'.repeat(64) }, /chain/],
      [{ ...base, requiredSuites: ['rsa-sha2-512'] }, /suites/],
      [{ ...base, requiredSuites: ['ssh-ed25519', 'ssh-ed25519'] }, /suites/],
      [{ ...base, requiredSuites: 'ssh-ed25519' }, /suites/],
      [{ ...base, requireAttested: false }, /requireAttested/],
      [{ ...base, requireAttested: 'true' }, /requireAttested/],
      [{ ...base, requireSourceTree: false }, /requireSourceTree/],
      [{ ...base, requireSourceTree: 1 }, /requireSourceTree/],
      [{ ...base, forbidGuardians: true }, /forbidGuardians/],
      [{ ...base, forbidGuardians: 0 }, /forbidGuardians/],
    ]
    for (const [content, reason] of refused) expect(policyProblem(content), JSON.stringify(content)).toMatch(reason)
  })
})

describe('the reader of a policy', () => {
  const chain = 'policy1:' + 'c'.repeat(64)

  it('gives the policy with only the fields that it has', async () => {
    const content = { owners: [A, B], threshold: 1, version: 2, chain, requireSourceTree: true }
    const id = await policyId(content)
    expect(await readOwnerPolicy({ id, ...content })).toEqual({ id, ...content })
    const plain = { owners: [A], threshold: 1 }
    const read = await readOwnerPolicy({ id: await policyId(plain), ...plain, version: undefined })
    expect(Object.keys(read)).toEqual(['id', 'owners', 'threshold'])
  })

  it('refuses an unknown key, a form that is not canonical, and an ID of another content', async () => {
    const plain = { owners: [A], threshold: 1 }
    const id = await policyId(plain)
    await expect(readOwnerPolicy({ id, ...plain, extra: 1 })).rejects.toThrow(/unknown field "extra"/)
    await expect(readOwnerPolicy({ ...plain })).rejects.toThrow(/no ID/)
    await expect(readOwnerPolicy('policy')).rejects.toThrow(/not an object/)
    const genesis = { ...plain, version: 1 }
    await expect(readOwnerPolicy({ id: await policyId(genesis), ...genesis })).rejects.toThrow(/genesis/)
    await expect(readOwnerPolicy({ id, ...plain, threshold: 1, owners: [B] })).rejects.toThrow(/not the ID/)
    await expect(readOwnerPolicy({ id, ...plain, requireAttested: true })).rejects.toThrow(/not the ID/)
  })
})

/** A list of this length with no item: each index is a hole. */
const holes = (length: number) => Object.assign([] as string[], { length })

describe('attacks on the rules of a policy', () => {
  it('refuses a list of owners or suites with a hole: a hole is no text', async () => {
    const owners = holes(2)
    owners[0] = A
    expect(policyProblem({ owners, threshold: 2 })).toMatch(/owners/)
    expect(policyProblem({ owners: holes(1), threshold: 1 })).toMatch(/owners/)
    const suites = holes(1)
    expect(policyProblem({ owners: [A], threshold: 1, requiredSuites: suites })).toMatch(/suites/)
    await expect(readOwnerPolicy({ id: 'policy1:' + '0'.repeat(64), owners, threshold: 1 })).rejects.toThrow(/owners/)
  })

  it('gives the owners that it checked and hashed, also when a getter changes them', async () => {
    const plain = { owners: [A], threshold: 1 }
    const id = await policyId(plain)
    let reads = 0
    const owners: string[] = []
    // The getter gives A to each check and to the hash, and then B.
    Object.defineProperty(owners, 0, { get: () => (reads++ < 3 ? A : B), enumerable: true, configurable: true })
    const read = await readOwnerPolicy({ id, owners, threshold: 1 })
    expect(read).toEqual({ id, owners: [A], threshold: 1 })
    expect(await policyId(read)).toBe(read.id)
  })

  it('takes only own fields and refuses the keys of the prototype', async () => {
    const plain = { owners: [A], threshold: 1 }
    const id = await policyId(plain)
    const inherited = Object.assign(Object.create({ requireAttested: false, version: 1 }) as object, { id, ...plain })
    expect(await readOwnerPolicy(inherited)).toEqual({ id, ...plain })
    for (const key of ['__proto__', 'constructor', 'toString'])
      await expect(
        readOwnerPolicy(JSON.parse(JSON.stringify({ id, ...plain }).replace('{', `{"${key}":{},`))),
      ).rejects.toThrow(`unknown field "${key}"`)
    await expect(readOwnerPolicy([{ id, ...plain }])).rejects.toThrow(/not an object/)
  })

  it('refuses each other form of one meaning', () => {
    const chain = 'policy1:' + 'c'.repeat(64)
    for (const content of [
      { owners: [A], threshold: 1, version: '2', chain },
      { owners: [A], threshold: 1, version: 2, chain: chain.toUpperCase() },
      { owners: [A], threshold: 1, version: 2, chain: 'POLICY1:' + 'c'.repeat(64) },
      { owners: [A, A], threshold: 1 },
      { owners: [A.toUpperCase()], threshold: 1 },
      { owners: [A], threshold: 1n },
      { owners: [A], threshold: 1, requireAttested: 1 },
      { owners: [A], threshold: 1, forbidGuardians: 0 },
      { owners: [A], threshold: 1, requiredSuites: 'ssh-ed25519' },
    ])
      expect(
        policyProblem(content),
        JSON.stringify(content, (_, v: unknown) => (typeof v === 'bigint' ? 'n' : v)),
      ).toBeDefined()
  })
})
