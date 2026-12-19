import { describe, expect, it } from 'vitest'
import { decodeRecord } from './record.ts'
import {
  HEAD_SIGNER_IS_OWNER,
  HEAD_SIGNERS_FORM,
  HEAD_SIGNERS_LIST,
  HEAD_SIGNERS_ORDER,
  HEAD_SIGNERS_THRESHOLD,
  MAX_HEAD_SIGNERS,
  POLICY_ID_PREFIX,
  policyId,
  policyOrder,
  policyProblem,
  policyRecord,
  policyStep,
  readOwnerPolicy,
} from './policy.ts'

const A = 'keylog1:' + 'a'.repeat(64)
const B = 'keylog1:' + 'b'.repeat(64)
/** C comes before A and B in the order of a policy: '0' < 'a'. */
const C = 'keylog1:' + '0123456789abcdef'.repeat(4)

const POLICIES: readonly [Parameters<typeof policyProblem>[0], string | undefined][] = [
  [{ owners: [A], threshold: 1 }, undefined],
  [{ owners: [A, B], threshold: 2 }, undefined],
  [{ owners: [A, B], threshold: 1, version: 3 }, 'A policy with a version must have a chain.'],
  [{ owners: [B, A], threshold: 1 }, 'The owners are not sorted by their UTF-8 bytes.'],
  [
    { owners: [C, A, B], threshold: 2, requiredSuites: ['ssh-mldsa65-ed25519@xpscapes'] },
    'The required suites are not at most 4 distinct key types.',
  ],
  [{ owners: [C], threshold: 1, version: 1, requiredSuites: [] }, 'A genesis policy has no version field.'],
]

describe('the ID of an ownership policy', () => {
  it('refuses a version with no chain, owners that are not sorted, a version of 1 and an unknown suite', () => {
    expect(POLICIES.map(([policy]) => policyProblem(policy))).toEqual(POLICIES.map(([, problem]) => problem))
  })

  it('holds each optional field in the ID: two meanings never share one ID', async () => {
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

  it('sorts with policyOrder by UTF-8 bytes, and keeps a duplicate for policyProblem to refuse', () => {
    expect(policyOrder([B, A, C])).toEqual([C, A, B])
    expect(policyOrder(['ssh-ed25519', 'sk-ssh-ed25519@openssh.com'])).toEqual([
      'sk-ssh-ed25519@openssh.com',
      'ssh-ed25519',
    ])
    expect(policyOrder([B, A, B])).toEqual([A, B, B])
    // The order of the bytes, not of the UTF-16 units: U+FF61 comes before U+1F600.
    expect(policyOrder(['\u{1F600}', '\uFF61'])).toEqual(['\uFF61', '\u{1F600}'])
    for (const owners of [[B, A], [A, C], policyOrder([A, B, B])])
      expect(policyProblem({ owners, threshold: 1 }), owners.join()).toBeDefined()
    expect(policyProblem({ owners: policyOrder([B, A, C]), threshold: 1 })).toBeUndefined()
  })

  it('leaves out an absent field, and refuses an empty list of suites: one policy has one ID', async () => {
    expect(policyProblem({ owners: [A], threshold: 1, requiredSuites: [] })).toBe(
      'The required suites are an empty list. Absent means that no suite is required.',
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
      { ...base, requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-ed25519', 'ssh-mldsa44-ed25519'] },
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
      [{ owners: [B, A], threshold: 2 }, /^The owners are not sorted by their UTF-8 bytes\.$/],
      [{ owners: [A, C], threshold: 2 }, /^The owners are not sorted/],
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
      [{ ...base, requiredSuites: [] }, /^The required suites are an empty list\. /],
      [
        { ...base, requiredSuites: ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com'] },
        /^The required suites are not sorted by their UTF-8 bytes\.$/,
      ],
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

const invalid = (reason: string) => ({ status: 'invalid', reason })

describe('a step from one policy to the next', () => {
  const chain = 'policy1:' + 'c'.repeat(64)
  const before = { owners: [A, B], threshold: 2, requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-ed25519'] }
  const next = (fields: Record<string, unknown>) => ({ ...before, version: 2, chain, ...fields })

  it('never turns a floor off', () => {
    expect(policyStep({ ...before, requireAttested: true }, next({ owners: [C, A] }))).toEqual(
      invalid('The change turns off requireAttested. A change can never turn it off.'),
    )
    expect(policyStep({ ...before, requireSourceTree: true }, next({ owners: [C, A] }))).toEqual(
      invalid('The change turns off requireSourceTree. A change can never turn it off.'),
    )
    expect(policyStep(before, next({ owners: [A, C], forbidGuardians: false }))).toEqual(
      invalid('The change allows guardians. A change can never allow them again.'),
    )
    // The first hit wins.
    expect(
      policyStep({ ...before, requireAttested: true, requireSourceTree: true }, next({ forbidGuardians: false })),
    ).toEqual(invalid('The change turns off requireAttested. A change can never turn it off.'))
    // A floor may go up, and a policy that allows guardians may keep them.
    expect(policyStep(before, next({ requireAttested: true })).status).toBe('valid')
    expect(
      policyStep({ ...before, forbidGuardians: false }, next({ forbidGuardians: false, owners: [A], threshold: 1 }))
        .status,
    ).toBe('valid')
  })

  it('refuses a change that changes nothing: it compares the canonical forms', () => {
    const reason = invalid('The change does not change the policy.')
    expect(policyStep(before, next({}))).toEqual(reason)
    expect(policyStep(before, next({ owners: [A, B], requiredSuites: [...before.requiredSuites] }))).toEqual(reason)
    expect(policyStep({ owners: [A], threshold: 1 }, { owners: [A], threshold: 1, version: 2, chain })).toEqual(reason)
    expect(
      policyStep({ owners: [A], threshold: 1, forbidGuardians: false }, { owners: [A], threshold: 1 }).status,
    ).toBe('valid')
  })

  it('warns when fewer owners must sign and for each suite that is no longer needed', () => {
    expect(policyStep(before, next({ threshold: 1, requiredSuites: undefined }))).toEqual({
      status: 'valid',
      warnings: [
        'The number of owners who must sign a release goes down from 2 to 1.',
        'The policy no longer needs a signature of the type sk-ssh-ed25519@openssh.com.',
        'The policy no longer needs a signature of the type ssh-ed25519.',
      ],
    })
    expect(policyStep(before, next({ owners: [C, A, B] }))).toEqual({ status: 'valid', warnings: [] })
  })
})

/** `n` distinct key log IDs in the order of a policy, each after A and B. */
const many = (n: number) => Array.from({ length: n }, (_, i) => 'keylog1:f' + i.toString(16).padStart(63, '0'))

describe('the head signers of a policy', () => {
  /** Key log IDs after A and B in the order of a policy: 'c' to 'f'. */
  const D = 'keylog1:' + 'd'.repeat(64)
  const E = 'keylog1:' + 'e'.repeat(64)
  const root = { owners: [A, B], threshold: 1 }
  const signers = (owners: string[], threshold = 1) => ({ ...root, headSigners: { owners, threshold } })

  it('accepts 1 to 16 sorted key log IDs and a threshold of 1 to their number', () => {
    for (const policy of [
      signers([D]),
      signers([D, E], 2),
      signers([C, D]),
      signers(many(MAX_HEAD_SIGNERS), MAX_HEAD_SIGNERS),
      { ...signers([D]), version: 2, chain: 'policy1:' + '0'.repeat(64) },
    ])
      expect(policyProblem(policy)).toBeUndefined()
  })

  it('refuses an owner of the same policy as a head signer', () => {
    expect(HEAD_SIGNER_IS_OWNER).toBe('headSigners: an owner cannot sign heads')
    expect(policyProblem(signers([A]))).toBe(HEAD_SIGNER_IS_OWNER)
    expect(policyProblem(signers([B, D]))).toBe(HEAD_SIGNER_IS_OWNER)
    expect(policyProblem({ owners: [C], threshold: 1, headSigners: { owners: [C, D], threshold: 1 } })).toBe(
      HEAD_SIGNER_IS_OWNER,
    )
  })

  it('refuses each other form with a reason', () => {
    const cases: [unknown, string][] = [
      [null, HEAD_SIGNERS_FORM],
      [[D], HEAD_SIGNERS_FORM],
      ['keylog', HEAD_SIGNERS_FORM],
      [{ owners: [D] }, HEAD_SIGNERS_FORM],
      [{ threshold: 1 }, HEAD_SIGNERS_FORM],
      [{ owners: [D], threshold: 1, extra: 1 }, HEAD_SIGNERS_FORM],
      [{ owners: [D], signers: 1 }, HEAD_SIGNERS_FORM],
      [{ owners: [], threshold: 1 }, HEAD_SIGNERS_LIST],
      [{ owners: [D, D], threshold: 1 }, HEAD_SIGNERS_LIST],
      [{ owners: ['keylog1:' + 'D'.repeat(64)], threshold: 1 }, HEAD_SIGNERS_LIST],
      [{ owners: ['policy1:' + 'd'.repeat(64)], threshold: 1 }, HEAD_SIGNERS_LIST],
      [{ owners: many(MAX_HEAD_SIGNERS + 1), threshold: 1 }, HEAD_SIGNERS_LIST],
      [{ owners: D, threshold: 1 }, HEAD_SIGNERS_LIST],
      [{ owners: [E, D], threshold: 1 }, HEAD_SIGNERS_ORDER],
      [{ owners: [D], threshold: 0 }, HEAD_SIGNERS_THRESHOLD],
      [{ owners: [D], threshold: 2 }, HEAD_SIGNERS_THRESHOLD],
      [{ owners: [D, E], threshold: 1.5 }, HEAD_SIGNERS_THRESHOLD],
      [{ owners: [D], threshold: '1' }, HEAD_SIGNERS_THRESHOLD],
    ]
    for (const [headSigners, reason] of cases)
      expect(policyProblem({ ...root, headSigners }), JSON.stringify(headSigners)).toBe(reason)
  })

  it('is in the record and in the ID: two policies that differ only in head signers have two IDs', async () => {
    const plain = await policyId(root)
    const one = await policyId(signers([D]))
    const two = await policyId(signers([D, E]))
    const both = await policyId(signers([D, E], 2))
    expect(new Set([plain, one, two, both]).size).toBe(4)
    expect(decodeRecord(policyRecord(signers([D, E], 2)))).toEqual({
      v: 1,
      kind: 'policy',
      owners: [A, B],
      threshold: 1,
      headSigners: { owners: [D, E], threshold: 2 },
    })
    // A policy with no head signers keeps its record: no key headSigners.
    expect(decodeRecord(policyRecord(root))).toEqual({ v: 1, kind: 'policy', owners: [A, B], threshold: 1 })
  })

  it('is read by readOwnerPolicy, which keeps the list that it checked and hashed', async () => {
    const content = signers([D, E], 2)
    const id = await policyId(content)
    expect(await readOwnerPolicy({ id, ...content })).toEqual({ id, ...content })
    await expect(readOwnerPolicy({ id: await policyId(root), ...content })).rejects.toThrow(
      'The ID of the policy is not the ID of its content.',
    )
    await expect(readOwnerPolicy({ id, ...signers([A]) })).rejects.toThrow(HEAD_SIGNER_IS_OWNER)
    let reads = 0
    const owners: string[] = []
    // The getter gives D to each check and to the hash, and then A, an owner.
    Object.defineProperty(owners, 0, { get: () => (reads++ < 3 ? D : A), enumerable: true, configurable: true })
    const single = signers([D])
    const read = await readOwnerPolicy({ id: await policyId(single), ...root, headSigners: { owners, threshold: 1 } })
    expect(read).toEqual({ id: await policyId(single), ...single })
    expect(await policyId(read)).toBe(read.id)
  })

  it('refuses a list that has the fields owners and threshold', () => {
    const list = Object.assign([], { owners: [D], threshold: 1 })
    expect(Object.keys(list)).toEqual(['owners', 'threshold'])
    expect(policyProblem({ ...root, headSigners: list })).toBe(HEAD_SIGNERS_FORM)
  })

  it('counts a change of only the head signers as a change', () => {
    const chain = 'policy1:' + '0'.repeat(64)
    const at = (extra: object) => ({ ...root, version: 2, chain, ...extra })
    expect(policyStep(root, at({ headSigners: { owners: [D], threshold: 1 } }))).toEqual({
      status: 'valid',
      warnings: [],
    })
    expect(policyStep(signers([D]), at({})).status).toBe('valid')
    expect(policyStep(signers([D]), at({ headSigners: { owners: [E], threshold: 1 } })).status).toBe('valid')
    expect(policyStep(signers([D, E]), at({ headSigners: { owners: [D, E], threshold: 2 } })).status).toBe('valid')
    expect(policyStep(signers([D, E], 2), at({ headSigners: { owners: [D, E], threshold: 2 } }))).toEqual({
      status: 'invalid',
      reason: 'The change does not change the policy.',
    })
  })
})
