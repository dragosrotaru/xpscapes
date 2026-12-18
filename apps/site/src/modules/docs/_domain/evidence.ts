import {
  isPath,
  saltedId,
  type Discovery,
} from '../../../../../../packages/protocol/src/modules/people/_domain/records.ts'
import { matchesSelection } from '../../../../../../packages/protocol/src/modules/node/_domain/catalog.ts'
import { openRelease } from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { archive, defaults, iris } from './iris.ts'
import sample from './sample.json' with { type: 'json' }

// Public evidence only. A disposable Ed25519 key signed the default Iris manifest.
// The test project, source commit and checkpoint are fictional.
export async function checkExample(example: 'original' | 'edit' | 'branch' | 'rollback' | 'same' | 'catalog') {
  const { data, id } = await archive(iris(example === 'edit' ? { ...defaults, tempo: 121 } : defaults))
  const trust = {
    ...sample.trust,
    branch: example === 'branch' ? 'branch1:river' : sample.trust.branch,
    checkpoint:
      example === 'same'
        ? { id: sample.id, sequence: 0, rotation: null }
        : example === 'rollback'
          ? { id: 'stmt1:' + 'a'.repeat(64), sequence: 1, rotation: null }
          : undefined,
  }
  const opened = await openRelease(data, JSON.stringify(sample.proof), JSON.stringify(trust))
  if (example === 'catalog') {
    // The publisher signed release 0. The catalog calls that same download release 1.
    const selected = { project: trust.project, branch: trust.branch, id: sample.id, manifest: id, sequence: 1 }
    if (!matchesSelection(selected, opened)) return 'different-selection'
  }
  return opened.release.freshness
}

export type LinkFacts = { met: boolean; forward: boolean; back: boolean; exclude: boolean }

const link = (person: string, peer: string, salt: string): Discovery => ({
  v: 1,
  kind: 'discovery',
  person,
  peer,
  salt,
  exclude: [],
  expires: '2030-01-01T00:00:00Z',
})

// isPath consumes facts after signature and expiry checks. This exercise starts at that boundary.
export async function introduction({ met, forward, back, exclude }: LinkFacts) {
  const consents: Discovery[] = []
  if (forward) consents.push(link('Ben', 'Jane', 'ab'.repeat(16)))
  if (back) {
    const permission = link('Jane', 'Ben', 'cd'.repeat(16))
    if (exclude) permission.exclude.push(await saltedId(permission.salt, 'You'))
    consents.push(permission)
  }
  return isPath('Ben', 'Jane', 'You', { consents, metInPerson: () => met })
}
