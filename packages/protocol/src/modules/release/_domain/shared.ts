import { fingerprint, readPublicKey } from '../../identity/_domain/sshsig.ts'

/**
 * One device key, one person (docs/packages/protocol/policy-change.md, "One device key, one person").
 * `verifyRelease`, the joins of a change of owners and `verifyCheckpoint` use these two functions, so one rule and
 * one text hold in each place.
 * Pure: no I/O.
 */

/**
 * The keys that count for none. `items` are the good signature items (canonical key lines, `keyLine`) of the
 * complete persons of one check. A key with items for two or more persons is in the answer with those persons,
 * sorted by ID. Work: one pass over the items, then a sort of the persons of each key.
 */
export function sharedKeys(items: Iterable<{ person: string; key: string }>): Map<string, string[]> {
  const byKey = new Map<string, Set<string>>()
  for (const { person, key } of items) {
    const persons = byKey.get(key) ?? new Set<string>()
    persons.add(person)
    byKey.set(key, persons)
  }
  const shared = new Map<string, string[]>()
  for (const [key, persons] of byKey) if (persons.size > 1) shared.set(key, [...persons].toSorted())
  return shared
}

/**
 * The sentences of the shared keys: one for each key, in the ascending order of the fingerprint texts. `who` names
 * the persons of the check: `owners`, `new owners` or `persons`. A text shows the SSH fingerprint (`SHA256:` and
 * the base64 of the SHA-256 of the key blob, with no padding), never the key line.
 */
export async function sharedText(shared: ReadonlyMap<string, readonly string[]>, who: string): Promise<string[]> {
  const lines: [string, string][] = []
  for (const [key, persons] of shared) {
    const print = await fingerprint(readPublicKey(key).blob)
    lines.push([
      print,
      `The device key ${print} has signatures for ${persons.length} ${who} (${persons.join(', ')}). It counts for none.`,
    ])
  }
  return lines.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, text]) => text)
}
