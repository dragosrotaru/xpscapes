import { mergeLogs, type OfferedLog } from '../../deps.ts'
import { keyLogFile, localLogReader } from '../identity/_repo/contacts.ts'
import type { NodeClient } from '../publish/_services/node.ts'
import { text } from '../shared/_domain/bytes.ts'
import type { Env } from '../shared/_domain/env.ts'
import { Failure } from '../shared/_domain/failure.ts'
import { PERSON } from '../shared/_domain/shape.ts'
import { parseJson } from '../shared/_services/files.ts'

const MAX_EVIDENCE = 8 * 1024 * 1024

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** A node can report a split. Only the signed histories can prove it. */
async function confirmedFork(env: Env, node: NodeClient, person: string, active: unknown) {
  // Construct the path here. A node cannot direct the client to another origin or choose a file to read.
  const path = '/api/v1/identities/' + encodeURIComponent(person) + '/guardian-hold'
  const data = await node.download(path, 'the recovery evidence', MAX_EVIDENCE, 10_000)
  const proof = parseJson(text(data), 'recovery evidence')
  if (!object(proof) || proof.person !== person || !object(proof.conflict)) return
  const verify = localLogReader(env.home)
  const copies: OfferedLog[] = []
  for (const [source, history] of [
    ['first copy', proof.conflict.left],
    ['second copy', proof.conflict.right],
    ['active copy', active],
  ] as const) {
    try {
      const result = await verify(keyLogFile(history))
      if (result.status === 'valid' && result.state.person === person) copies.push({ source, state: result.state })
    } catch {
      // A malformed third copy cannot invalidate two signed copies.
    }
  }
  if (copies.length < 2) return
  const { forked } = mergeLogs(new Map(), copies)
  return forked.find((f) => f.person === person)
}

export async function checkGuardianNotice(env: Env, node: NodeClient, person: string, answer: unknown): Promise<void> {
  if (!object(answer) || !object(answer.guardianHold)) return
  const { pendingHead, conflictAt } = answer.guardianHold
  if (typeof pendingHead === 'string' && PERSON.test(pendingHead)) {
    env.io.err(
      'Unverified notice. The node reports a pending guardian recovery for ' +
        person +
        '. Confirm the recovery with the account owner or their guardians on a channel you trust.',
    )
  }
  if (typeof conflictAt !== 'number' || !Number.isSafeInteger(conflictAt) || conflictAt < 0) return
  // A false, oversized or unreadable notice must not block a valid update.
  const fork = await confirmedFork(env, node, person, answer.log).catch(() => undefined)
  if (!fork) {
    env.io.err(
      'Unverified notice. The node reports conflicting key histories. This computer could not confirm the conflict.',
    )
    return
  }
  throw new Failure(
    `Two signed key histories for ${person} disagree at entry ${fork.at}. ` +
      'Check both histories with the account owner or their guardians on a channel you trust. Nothing was changed.',
  )
}
