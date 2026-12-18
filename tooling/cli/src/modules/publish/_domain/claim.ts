import type { ReleaseCheck, Value } from '../../../deps.ts'
import { FRESHNESS, acceptedFreshness } from '../../release/_domain/release.ts'

/** The fields of a release record that the publish command uses. */
export type Claim = {
  project: string
  branch: string
  commit: { algorithm: 'sha1' | 'sha256'; id: string }
  sequence: number
  policy: string
  manifest: string
}

const COMMIT = { sha1: /^[0-9a-f]{40}$/, sha256: /^[0-9a-f]{64}$/ } as const

function field(input: { readonly [key: string]: Value }, name: string): Value | undefined {
  return Object.hasOwn(input, name) ? input[name] : undefined
}

/** Reads the decoded record of a release. `verifyRelease` checked it already: this is a second, typed read. */
export function readClaim(value: Value): Claim {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('The release is not a record.')
  const record = value as { readonly [key: string]: Value }
  const text = (name: string): string => {
    const item = field(record, name)
    if (typeof item !== 'string' || !item) throw Error(`The release has no ${name}.`)
    return item
  }
  const commit = field(record, 'commit')
  if (!commit || typeof commit !== 'object' || Array.isArray(commit)) throw Error('The release names no commit.')
  const { algorithm, id } = commit as { readonly [key: string]: Value }
  if ((algorithm !== 'sha1' && algorithm !== 'sha256') || typeof id !== 'string' || !COMMIT[algorithm].test(id))
    throw Error('The release names a commit in a form that this tool does not know.')
  const sequence = field(record, 'sequence')
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0)
    throw Error('The release has no sequence number.')
  return {
    project: text('project'),
    branch: text('branch'),
    commit: { algorithm, id },
    sequence,
    policy: text('policy'),
    manifest: text('manifest'),
  }
}

/**
 * Why a verified release cannot go to a node, or nothing when it can. With no checkpoint the client cannot
 * compare: the release is the first one of this computer. With a checkpoint the release must be the same one,
 * the next one, or the next one that ends a conflict (`resolved`).
 */
export function freshnessProblem(freshness: ReleaseCheck['freshness'], checkpoint: boolean): string | undefined {
  if (acceptedFreshness(freshness, checkpoint)) return undefined
  if (!checkpoint) return `The release check gives the freshness ${freshness}.`
  return (
    `The release is not the next one after your last published release (freshness: ${freshness}). ` +
    FRESHNESS[freshness]
  )
}
