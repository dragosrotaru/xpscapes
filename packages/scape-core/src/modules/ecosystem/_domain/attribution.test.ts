import { describe, expect, it } from 'vitest'
import { LOCK_FORMAT, readLockfile } from '@xpscapes/protocol/lock'
import { PKG_FORMAT, readPackageManifest } from '@xpscapes/protocol/pkg'
import { collectAttributions } from './attribution.ts'

const ALICE = 'keylog1:' + 'a'.repeat(64)
const BOB = 'keylog1:' + 'b'.repeat(64)
const VENUE = 'venue1:' + '1'.repeat(64)
const REL_1 = 'stmt1:' + '2'.repeat(64)
const REL_2 = 'stmt1:' + '3'.repeat(64)
const TREE_1 = 'tree1:' + '4'.repeat(64)
const MANIFEST_1 = 'sha256:' + '5'.repeat(64)

describe('Attribution roll-up (collectAttributions)', () => {
  it('deterministically deduplicates creators, licenses, external sources, and references across Scape + lockfile + manifests', () => {
    const lock = readLockfile({
      format: LOCK_FORMAT,
      channels: { xpscapes: { venue: VENUE } },
      packages: [
        {
          ref: '@xpscapes/zeta-delay',
          name: 'zeta-delay',
          kind: 'expression',
          version: '1.1.0',
          author: BOB,
          release: REL_2,
          tree: TREE_1,
          manifest: MANIFEST_1,
          license: 'Apache-2.0',
          attribution: {
            author: 'Bob Synth',
            person: BOB,
            sources: [
              {
                label: 'Tape wow curve',
                url: 'https://example.org/tape',
                license: 'CC0-1.0',
              },
            ],
          },
          venue: VENUE,
          channel: 'xpscapes',
        },
        {
          ref: '@xpscapes/alpha-osc',
          name: 'alpha-osc',
          kind: 'plugin',
          version: '2.0.0',
          author: ALICE,
          release: REL_1,
          tree: TREE_1,
          manifest: MANIFEST_1,
          license: 'MIT',
          attribution: {
            author: 'Alice',
            person: ALICE,
            sources: [
              {
                label: 'Tape wow curve',
                url: 'https://example.org/tape',
                license: 'CC0-1.0',
              },
            ],
          },
          venue: VENUE,
          channel: 'xpscapes',
        },
      ],
    })

    const delayManifest = readPackageManifest({
      format: PKG_FORMAT,
      name: 'zeta-delay',
      kind: 'expression',
      version: '1.1.0',
      title: 'Zeta Delay',
      description: 'Warm delay',
      runtime: 'pal',
      license: 'Apache-2.0',
      attribution: { author: 'Bob Synth', person: BOB },
      references: [
        {
          kind: 'manual',
          title: 'TX-6 Guide',
          url: 'https://example.org/tx6',
          publisher: 'Teenage Engineering',
        },
      ],
    })

    const scapeCredits = {
      title: 'Midnight Room',
      license: 'CC-BY-4.0',
      attribution: {
        author: 'Alice',
        person: ALICE,
        sources: [
          {
            label: 'Rain recording',
            author: 'Field Ops',
            url: 'https://example.org/rain',
            license: 'CC-BY-4.0',
          },
        ],
      },
      references: [
        {
          kind: 'manual' as const,
          title: 'TX-6 Guide',
          url: 'https://example.org/tx6',
        },
      ],
    }

    const rollup = collectAttributions(scapeCredits, lock, [{ ref: '@xpscapes/zeta-delay', manifest: delayManifest }])

    expect(rollup.creators).toEqual([
      { author: 'Alice', person: ALICE, packages: ['@xpscapes/alpha-osc', 'scape'] },
      { author: 'Bob Synth', person: BOB, packages: ['@xpscapes/zeta-delay'] },
    ])
    expect(rollup.licenses).toEqual(['Apache-2.0', 'CC-BY-4.0', 'CC0-1.0', 'MIT'])
    expect(rollup.sources).toEqual([
      {
        label: 'Rain recording',
        author: 'Field Ops',
        url: 'https://example.org/rain',
        license: 'CC-BY-4.0',
        usedBy: ['scape'],
      },
      {
        label: 'Tape wow curve',
        url: 'https://example.org/tape',
        license: 'CC0-1.0',
        usedBy: ['@xpscapes/alpha-osc', '@xpscapes/zeta-delay'],
      },
    ])
    expect(rollup.references).toEqual([
      {
        kind: 'manual',
        title: 'TX-6 Guide',
        url: 'https://example.org/tx6',
        publisher: 'Teenage Engineering',
        usedBy: ['@xpscapes/zeta-delay', 'scape'],
      },
    ])
    expect(rollup.packages.map((p) => p.ref)).toEqual(['@xpscapes/alpha-osc', '@xpscapes/zeta-delay'])
  })

  it('produces order-independent publisher/notes merges and source author tie-breaking', () => {
    const refA = {
      kind: 'docs' as const,
      title: 'Shared Guide',
      url: 'https://example.org/shared',
      publisher: 'Zeta Press',
      notes: 'Z note',
    }
    const refB = {
      kind: 'docs' as const,
      title: 'Shared Guide',
      url: 'https://example.org/shared',
      publisher: 'Alpha Press',
      notes: 'A note',
    }
    const srcA = { label: 'Sample', author: 'Zara', url: 'https://example.org/s', license: 'MIT' }
    const srcB = { label: 'Sample', author: 'Ada', url: 'https://example.org/s', license: 'MIT' }

    const first = collectAttributions(
      {
        attribution: { author: 'Alice', person: ALICE, sources: [srcA, srcB] },
        references: [refA, refB],
      },
      null,
    )
    const second = collectAttributions(
      {
        attribution: { author: 'Alice', person: ALICE, sources: [srcB, srcA] },
        references: [refB, refA],
      },
      null,
    )
    expect(first).toEqual(second)
    expect(first.references[0]?.publisher).toBe('Alpha Press')
    expect(first.references[0]?.notes).toBe('A note')
    expect(first.sources.map((s) => s.author)).toEqual(['Ada', 'Zara'])
  })

  it('handles empty inputs gracefully', () => {
    expect(collectAttributions(null, null)).toEqual({
      creators: [],
      licenses: [],
      sources: [],
      references: [],
      packages: [],
    })
  })
})
