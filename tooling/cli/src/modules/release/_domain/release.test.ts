import { describe as group, expect, it } from 'vitest'
import { encodeRelease, recordId, type Release } from '../../../deps.ts'
import { makePolicy } from '../../scape/_schemas/project.ts'
import { FRESHNESS, acceptedFreshness, describe, nextRelease } from './release.ts'

const A = 'keylog1:' + 'a'.repeat(64)
const B = 'keylog1:' + 'b'.repeat(64)
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

const facts = (policy: ReturnType<typeof makePolicy>, checkpoint?: { id: string; sequence: number }) => ({
  project: 'project1:' + '0'.repeat(32),
  branch: 'main',
  commit: { algorithm: 'sha1' as const, id: 'c'.repeat(40) },
  manifest: 'sha256:' + 'd'.repeat(64),
  ...(checkpoint ? { checkpoint } : {}),
  policy,
  signers: [{ person: A, keylog: 'keylog1:' + 'e'.repeat(64) }],
})

group('the record of a new release', () => {
  // The bytes and the IDs come from the code before the new fields (HEAD 1c0754e), run on these inputs.
  it('has the same bytes and ID as before for a policy of today, with no new field', async () => {
    const first = nextRelease(facts(makePolicy({ owners: [A], threshold: 1 })))
    expect(Object.keys(first)).toEqual([
      'v',
      'kind',
      'project',
      'branch',
      'commit',
      'manifest',
      'previous',
      'sequence',
      'policy',
      'signers',
    ])
    expect(hex(encodeRelease(first))).toBe(
      '28363a736d6170403128373a6b6272616e6368353a746d61696e2928373a6b636f6d6d697428363a736d617040312831303a6b616c676f726974686d353a74736861312928333a6b696434313a746363636363636363636363636363636363636363636363636363636363636363636363636363636329292928353a6b6b696e64383a7472656c656173652928393a6b6d616e696665737437323a747368613235363a646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464642928373a6b706f6c69637937333a74706f6c696379313a373361386363373662646661386333653761616533636665353661323235333838643730383433323662643531373265393762646431373938646464393838622928393a6b70726576696f7573313a7a2928383a6b70726f6a65637434323a7470726f6a656374313a30303030303030303030303030303030303030303030303030303030303030302928393a6b73657175656e6365393a6900000000000000002928383a6b7369676e6572732828363a736d6170403128373a6b6b65796c6f6737333a746b65796c6f67313a656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565652928373a6b706572736f6e37333a746b65796c6f67313a616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161612929292928323a6b76393a6900000000000000012929',
    )
    expect(await recordId('stmt1', encodeRelease(first))).toBe(
      'stmt1:60116e6199f2d9b59789d28b546bc02abb327b0bf40b972344c03f56f2190e13',
    )

    const policy = makePolicy({ owners: [A, B], threshold: 1, requiredSuites: ['ssh-mldsa44-ed25519@openssh.com'] })
    const next = nextRelease(facts(policy, { id: 'stmt1:' + 'f'.repeat(64), sequence: 4 }))
    expect(hex(encodeRelease(next))).toBe(
      '28363a736d6170403128373a6b6272616e6368353a746d61696e2928373a6b636f6d6d697428363a736d617040312831303a6b616c676f726974686d353a74736861312928333a6b696434313a746363636363636363636363636363636363636363636363636363636363636363636363636363636329292928353a6b6b696e64383a7472656c656173652928393a6b6d616e696665737437323a747368613235363a646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464642928373a6b706f6c69637937333a74706f6c696379313a623633663336383861663338646635623531326131323631333864613635613330623166633436316563323233626131613666343361636635366466656363362928393a6b70726576696f757337313a7473746d74313a666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666662928383a6b70726f6a65637434323a7470726f6a656374313a30303030303030303030303030303030303030303030303030303030303030302928393a6b73657175656e6365393a6900000000000000052928383a6b7369676e6572732828363a736d6170403128373a6b6b65796c6f6737333a746b65796c6f67313a656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565656565652928373a6b706572736f6e37333a746b65796c6f67313a616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161612929292928323a6b76393a6900000000000000012929',
    )
    expect(await recordId('stmt1', encodeRelease(next))).toBe(
      'stmt1:c20f26ee8daacf37958aab17f70964fca6c07b0f1ac2736db1e4abe0e90b02f0',
    )
  })
})

group('the lines that a person reads before they approve', () => {
  const policy = makePolicy({ owners: [A], threshold: 1 })
  const base = nextRelease(facts(policy))

  it('shows no line for a field that the release does not have', () => {
    const lines = describe(base, 'stmt1:' + '1'.repeat(64), 'Tide', policy).join('\n')
    expect(lines).not.toContain('Policy change')
    expect(lines).not.toContain('Source tree')
  })

  it('shows the new fields of a release from another tool, as plain text', () => {
    const release: Release = {
      ...base,
      policyVersion: 2,
      policyRotation: 'stmt1:' + '2'.repeat(64),
      sourceTree: 'tree1:' + '3'.repeat(64),
    }
    const lines = describe(release, 'stmt1:' + '1'.repeat(64), undefined, policy)
    expect(lines).toContain('  Policy version  2')
    expect(lines).toContain('  Policy change   stmt1:' + '2'.repeat(64))
    expect(lines).toContain('  Source tree     tree1:' + '3'.repeat(64))
  })
})

group('the freshness answers', () => {
  it('accepts same, next and resolved after a checkpoint, and refuses jump, fork, rollback and conflict', () => {
    for (const freshness of ['same', 'next', 'resolved'] as const) expect(acceptedFreshness(freshness, true)).toBe(true)
    for (const freshness of ['unknown', 'jump', 'fork', 'rollback', 'conflict'] as const)
      expect(acceptedFreshness(freshness, true), freshness).toBe(false)
  })

  it('accepts only unknown with no checkpoint', () => {
    expect(acceptedFreshness('unknown', false)).toBe(true)
    for (const freshness of ['same', 'next', 'resolved', 'jump', 'fork', 'rollback', 'conflict'] as const)
      expect(acceptedFreshness(freshness, false), freshness).toBe(false)
  })

  it('gives a plain sentence for each answer, and one for a skip and for another chain', () => {
    expect(Object.keys(FRESHNESS).toSorted()).toEqual([
      'conflict',
      'fork',
      'jump',
      'next',
      'resolved',
      'rollback',
      'same',
      'unknown',
    ])
    expect(FRESHNESS.jump).toBe(
      'The release is not the next one after the release that you accepted: it skips releases.',
    )
    expect(FRESHNESS.fork).toBe(
      'The release is not the next one after the release that you accepted: it follows another release.',
    )
  })
})
