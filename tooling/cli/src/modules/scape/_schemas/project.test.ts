import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { policyRecord, sharedPolicyId } from '../../../deps.ts'
import { FIRST_POLICY_ONLY, makePolicy, policyId, readPolicy, readProject } from './project.ts'

const A = 'keylog1:' + '1'.repeat(64)
const B = 'keylog1:' + '2'.repeat(64)

/**
 * The expected IDs are fixed. The tool and the node must compute the same ID, or the node refuses each request
 * for a repository.
 */
describe('the ID of an ownership policy', () => {
  it('is the ID that the node computes for a policy with only owners and a threshold', () => {
    expect(policyId({ owners: [A], threshold: 1 })).toBe(
      'policy1:78ce9086279319f8765b237dc1f43b9f373c8020cddd91f0ca8a2cafa1d42ba9',
    )
  })

  it('is the ID that the node computes for a policy with a version and required suites', () => {
    const policy = { owners: [A, B], threshold: 2, version: 3, requiredSuites: ['ssh-mldsa44-ed25519'] }
    expect(policyId(policy)).toBe('policy1:237f9cc83050a8a88b0826e8ef6f1e35f9d0437bad2e4124b76295ce479b9d8e')
    // The shared rules now refuse this content: a version needs the chain of the genesis policy.
    expect(() => makePolicy(policy)).toThrow('A policy with a version must have a chain.')
  })

  it('has one form: an empty list of suites and owners that are not sorted are refused', () => {
    expect(() => makePolicy({ owners: [A], threshold: 1, requiredSuites: [] })).toThrow(
      'The required suites are an empty list.',
    )
    expect(() => readPolicy({ id: policyId({ owners: [B, A], threshold: 1 }), owners: [B, A], threshold: 1 })).toThrow(
      'The owners are not sorted by their UTF-8 bytes.',
    )
  })

  it('is the ID of the shared async rule of the protocol package', async () => {
    const C = 'keylog1:' + 'a'.repeat(64)
    const D = 'keylog1:' + 'b'.repeat(64)
    const E = 'keylog1:' + '0123456789abcdef'.repeat(4)
    const fixed: [Parameters<typeof policyId>[0], string][] = [
      [{ owners: [C], threshold: 1 }, 'policy1:73a8cc76bdfa8c3e7aae3cfe56a225388d7084326bd5172e97bdd1798ddd988b'],
      [{ owners: [C, D], threshold: 2 }, 'policy1:6199ee48dcd40ac042104526a6fbad0db18ef230310628195dc7851430624606'],
      [
        { owners: [C, D], threshold: 1, version: 3 },
        'policy1:fa9629b9e04428dbd568661465d6a2ab888df76b3f4181a031e9de98bc44d4ca',
      ],
      [
        { owners: [E, C, D], threshold: 2, requiredSuites: ['ssh-mldsa65-ed25519@xpscapes'] },
        'policy1:b80434eafa4c690e8b9d0b94612081672ef5e1a38c172cba3aeafbf76fd096cf',
      ],
      [
        { owners: [E], threshold: 1, version: 1 },
        'policy1:acc8c77e16098e9a627576737717a57ee878df9ac3a1edbf9200ba4b6aaab701',
      ],
    ]
    for (const [policy, id] of fixed) {
      expect(policyId(policy)).toBe(id)
      expect(await sharedPolicyId(policy)).toBe(id)
    }
  })
})

const vectors = JSON.parse(
  readFileSync(
    new URL('../../../../../../packages/protocol/test-vectors/release-policy-v1.json', import.meta.url),
    'utf8',
  ),
) as {
  policies: { name: string; content: Record<string, unknown>; record: string; id: string }[]
  policyProblems: { name: string; content: Record<string, unknown>; reason: string }[]
}
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

describe('makePolicy', () => {
  const C = 'keylog1:' + 'a'.repeat(64)
  const D = 'keylog1:' + 'b'.repeat(64)

  it('makes these record bytes and this policy, with no absent field', () => {
    const one = makePolicy({ owners: [C], threshold: 1 })
    expect(one).toEqual({
      id: 'policy1:73a8cc76bdfa8c3e7aae3cfe56a225388d7084326bd5172e97bdd1798ddd988b',
      owners: [C],
      threshold: 1,
    })
    expect(Object.keys(one)).toEqual(['id', 'owners', 'threshold'])
    expect(hex(policyRecord(one))).toBe(
      '28363a736d6170403128353a6b6b696e64373a74706f6c6963792928373a6b6f776e6572732837333a746b65796c6f67313a6161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616129292831303a6b7468726573686f6c64393a6900000000000000012928323a6b76393a6900000000000000012929',
    )
    const two = makePolicy({ owners: [C, D], threshold: 1, requiredSuites: ['ssh-mldsa44-ed25519'] })
    expect(two.id).toBe('policy1:b62ee13019c1b96ff6af4ccb25fcf02de3721b134d1486ed5c492641bcab259b')
    expect(Object.keys(two)).toEqual(['id', 'owners', 'threshold', 'requiredSuites'])
    expect(hex(policyRecord(two))).toBe(
      '28363a736d6170403128353a6b6b696e64373a74706f6c6963792928373a6b6f776e6572732837333a746b65796c6f67313a6161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616137333a746b65796c6f67313a6262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626229292831353a6b72657175697265645375697465732832303a747373682d6d6c64736134342d6564323535313929292831303a6b7468726573686f6c64393a6900000000000000012928323a6b76393a6900000000000000012929',
    )
  })
})

describe('makePolicy sorts with policyOrder', () => {
  it('writes the owners and the suites in their one order, whatever the order of the input', () => {
    const E = 'keylog1:' + '0123456789abcdef'.repeat(4)
    const suites = ['ssh-mldsa44-ed25519', 'sk-ssh-ed25519@openssh.com']
    const made = makePolicy({ owners: [B, E, A], threshold: 2, requiredSuites: suites })
    expect(made.owners).toEqual([E, A, B])
    expect(made.requiredSuites).toEqual(['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'])
    expect(makePolicy({ owners: [A, E, B], threshold: 2, requiredSuites: suites.toReversed() })).toEqual(made)
  })
})

describe('readPolicy with the shared rules', () => {
  it('reads each policy of the shared vectors, with the same record bytes and ID', async () => {
    for (const vector of vectors.policies) {
      const policy = readPolicy({ id: vector.id, ...vector.content })
      expect(policy, vector.name).toEqual({ id: vector.id, ...vector.content })
      const { id: _, ...content } = policy
      expect(hex(policyRecord(content)), vector.name).toBe(vector.record)
      expect(await sharedPolicyId(content), vector.name).toBe(vector.id)
    }
  })

  it('refuses each form of the shared vectors that the shared rules refuse', () => {
    for (const vector of vectors.policyProblems) {
      // A content with an `id` is a rule of the content alone: readPolicy reads `id` as the ID of the policy.
      if (Object.hasOwn(vector.content, 'id')) continue
      // A refused content can have no record (head signers that are no object): any ID will do then.
      let id = 'policy1:' + '0'.repeat(64)
      try {
        id = policyId(vector.content as Parameters<typeof policyId>[0])
      } catch {}
      const input = { id, ...vector.content }
      expect(() => readPolicy(input), vector.name).toThrow()
    }
  })

  it('gives the reason of the shared rules for an optional field in a form that is not canonical', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ version: 1 }, 'A genesis policy has no version field.'],
      [{ version: 2 }, 'A policy with a version must have a chain.'],
      [{ chain: 'policy1:' + 'c'.repeat(64) }, 'A policy with a chain must have a version.'],
      [{ requireAttested: false }, 'requireAttested is true or absent. Absent means false.'],
      [{ requireSourceTree: false }, 'requireSourceTree is true or absent. Absent means false.'],
      [{ forbidGuardians: true }, 'forbidGuardians is false or absent. Absent means true.'],
      [{ requiredSuites: ['ssh-ed25519', 'ssh-ed25519'] }, 'The required suites are not at most 4 distinct key types.'],
      [{ headSigners: { owners: [A], threshold: 1 } }, 'headSigners: an owner cannot sign heads'],
      [{ headSigners: { owners: [], threshold: 1 } }, 'The head signers are not 1 to 16 distinct key log IDs.'],
    ]
    for (const [extra, reason] of cases) {
      const content = { owners: [A, B], threshold: 2, ...extra }
      expect(() => readPolicy({ id: policyId(content as Parameters<typeof policyId>[0]), ...content })).toThrow(
        `The ownership policy is not valid: ${reason}`,
      )
    }
  })

  it('refuses an unknown field and an ID that is not the hash of the content', () => {
    const content = { owners: [A], threshold: 1 }
    expect(() => readPolicy({ id: policyId(content), ...content, requireGuardians: true })).toThrow(
      'The field requireGuardians is not known.',
    )
    const changed = { owners: [A], threshold: 1, version: 2, chain: 'policy1:' + 'c'.repeat(64) }
    expect(() => readPolicy({ id: policyId(content), ...changed })).toThrow('changed by hand')
  })

  it('reads a project file whose first policy has each optional field, and refuses a policy with a version', () => {
    const content = {
      owners: [A, B],
      threshold: 2,
      requiredSuites: ['ssh-mldsa44-ed25519'],
      requireAttested: true,
      requireSourceTree: true,
      forbidGuardians: false,
    }
    const policy = { id: policyId(content), ...content }
    const project = readProject({ v: 1, project: 'project1:x', branch: 'main', repo: 'x.git', policy })
    expect(project.policy).toEqual(policy)
    // xpscapes.json holds the first policy for ever: a later policy is refused before its other fields.
    const later = { ...content, version: 2, chain: 'policy1:' + 'c'.repeat(64) }
    for (const versioned of [later, { ...content, version: 1 }, { id: 'x', version: 2 }])
      expect(() =>
        readProject({ v: 1, project: 'project1:x', branch: 'main', repo: 'x.git', policy: { id: 'x', ...versioned } }),
      ).toThrow(FIRST_POLICY_ONLY)
    expect(FIRST_POLICY_ONLY).toBe(
      'xpscapes.json holds the first policy of the project. The changes of owners are in releases/.',
    )
  })
})

describe('the head signers of a policy in the tool', () => {
  const H = 'keylog1:' + '3'.repeat(64)
  const K = 'keylog1:' + '4'.repeat(64)

  it('reads and writes them, so they are part of the ID', () => {
    const content = { owners: [A, B], threshold: 2, headSigners: { owners: [H, K], threshold: 1 } }
    const policy = readPolicy({ id: policyId(content), ...content })
    expect(policy).toEqual({ id: policyId(content), ...content })
    expect(policy.id).not.toBe(policyId({ owners: [A, B], threshold: 2 }))
    expect(() => readPolicy({ id: policyId({ owners: [A, B], threshold: 2 }), ...content })).toThrow('changed by hand')
  })

  it('keeps the list of head signers that it checked and hashed, also when a getter changes it', () => {
    let reads = 0
    const owners: string[] = []
    // The getter gives H at the first read, then A, an owner.
    Object.defineProperty(owners, 0, { get: () => (reads++ < 1 ? H : A), enumerable: true, configurable: true })
    const content = { owners: [A, B], threshold: 2, headSigners: { owners: [H], threshold: 1 } }
    const policy = readPolicy({
      id: policyId(content),
      owners: [A, B],
      threshold: 2,
      headSigners: { owners, threshold: 1 },
    })
    expect(policy).toEqual({ id: policyId(content), ...content })
  })

  it('sorts them in makePolicy', () => {
    const made = makePolicy({ owners: [A], threshold: 1, headSigners: { owners: [K, H], threshold: 2 } })
    expect(made.headSigners).toEqual({ owners: [H, K], threshold: 2 })
  })
})

describe('readPolicy against the one reader of the protocol package', () => {
  it('takes and refuses exactly what readOwnerPolicy takes and refuses, with the same ID', async () => {
    const { readOwnerPolicy } = await import('@xpscapes/protocol/policy')
    const chain = 'policy1:' + 'c'.repeat(64)
    const H = 'keylog1:' + '3'.repeat(64)
    const values: unknown[] = [
      null,
      true,
      false,
      0,
      1,
      2,
      3,
      -1,
      1.5,
      '',
      'x',
      chain,
      [],
      [A],
      [A, A],
      {},
      // Head signers: a good value, an owner, a threshold above the list, an unknown field.
      { owners: [H], threshold: 1 },
      { owners: [A], threshold: 1 },
      { owners: [H], threshold: 2 },
      { owners: [H], threshold: 1, extra: 1 },
    ]
    const fields = [
      'owners',
      'threshold',
      'version',
      'chain',
      'requiredSuites',
      'requireAttested',
      'requireSourceTree',
      'forbidGuardians',
      'headSigners',
      'guardians',
    ]
    const bases: Record<string, unknown>[] = [
      { owners: [A, B], threshold: 2 },
      { owners: [A, B], threshold: 1, version: 2, chain },
      { owners: [A], threshold: 1, requiredSuites: ['ssh-mldsa44-ed25519'] },
    ]
    const cases: Record<string, unknown>[] = []
    for (const base of bases) {
      cases.push(base)
      for (const field of fields) for (const value of values) cases.push({ ...base, [field]: value })
    }
    for (const content of cases) {
      let id: string
      try {
        id = await sharedPolicyId(content as Parameters<typeof policyId>[0])
      } catch {
        id = 'policy1:' + '0'.repeat(64)
      }
      // A JSON file is the only input: no undefined value, and each key is its own.
      const input = JSON.parse(JSON.stringify({ id, ...content })) as unknown
      let tool: unknown
      let shared: unknown
      try {
        tool = readPolicy(input)
      } catch {
        tool = 'refused'
      }
      try {
        shared = await readOwnerPolicy(input)
      } catch {
        shared = 'refused'
      }
      expect(tool, JSON.stringify(content)).toEqual(shared)
    }
  })
})
