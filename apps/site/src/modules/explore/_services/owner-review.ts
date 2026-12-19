import {
  MAX_PROOF,
  readTrust,
  trustFromJson,
  trustToJson,
  type OpenedRelease,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'

import { nodeApi } from './node-api.ts'
import type { ReportSource } from './catalog.ts'

type Target = { project: string; branch: string }
export type ReviewInput = { file: File; expected?: Target; from?: ReportSource }

export function trustFile(text: string, name = 'trust.json') {
  return new File([text], name, { type: 'application/json' })
}

export type OfferNotes = Pick<OwnerReview, 'node' | 'forked'>
export function appliedOwners(opened: OpenedRelease, notes?: OfferNotes) {
  return {
    notes,
    first: opened.first,
    applied: opened.policy.id,
    version: opened.steps.at(-1)!.version,
    rotation: opened.rotation,
    path: opened.steps,
    warnings: opened.warnings,
    need: opened.need,
  }
}

export async function reviewOwners(
  { file, expected, from }: ReviewInput,
  deadline?: AbortSignal,
  request: typeof fetch = fetch,
) {
  if (!file.size || file.size > MAX_PROOF) throw Error('Choose a nonempty trust file up to 2 MiB.')
  const text = await file.text()
  const local = await readTrust(text)
  if (expected && (expected.project !== local.project || expected.branch !== local.branch))
    throw Error('This trust file is for another project or release branch.')
  if (!from) {
    const { trust, ...summary } = local
    return { ...summary, file: trustFile(trust), node: undefined }
  }
  const { target, repo, origin } = from
  if (
    !expected ||
    target.project !== local.project ||
    target.releaseBranch !== local.branch ||
    target.policyId !== local.first
  )
    throw Error(
      'The node lists a different project, branch or starting policy. Keep your own file and check with the owners.',
    )
  const { offered, report, forked, logsLeftOut } = await nodeApi(
    origin,
    deadline ? AbortSignal.any([deadline, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    undefined,
    request,
  ).ownership(repo, target)
  // Only the signed evidence goes to the shared reader. The operator's policy and choices stay in this report.
  const logs = offered.logs.map((log) => ({ log, source: origin }))
  const changes = offered.changes.map((record) => ({ record, source: origin }))
  const { trust, ...summary } = await readTrust(text, { offered: { logs, changes } })
  return {
    ...summary,
    file: trustFile(trust),
    node: {
      origin,
      report,
      forked,
      logsLeftOut,
      added: summary.changesAdded,
      ignored: summary.changesIgnored,
      logsIgnored: summary.logsIgnored,
    },
  }
}
export type OwnerReview = Awaited<ReturnType<typeof reviewOwners>>

// A file download is the only effect of a choice. A separate selection is needed for it to affect playback.
export async function chooseRival(input: ReviewInput, id: string) {
  const current = await reviewOwners(input)
  if (
    current.walk.status !== 'conflict' ||
    !current.walk.ids.includes(id) ||
    !current.rivals.some((rival) => rival.id === id)
  )
    throw Error('Choose one of the competing records in this trust file.')
  const prior = await trustFromJson(await current.file.text())
  const ids = current.walk.ids
  if (prior.follow.some((pick) => ids.includes(pick)))
    throw Error('Your file already records a choice for this version. Check the earlier choice first.')
  const next = trustToJson({ ...prior, follow: [...prior.follow, id].toSorted() })
  const checked = await readTrust(next)
  const walk = checked.walk
  // Picking a decision can reveal a different set of competing changes at this same version.
  const unresolved =
    walk.status === 'conflict' &&
    (walk.version < current.walk.version ||
      (walk.version === current.walk.version &&
        walk.ids.length === ids.length &&
        walk.ids.every((item, i) => item === ids[i])))
  if (checked.stale || walk.status === 'invalid' || walk.status === 'cannot-verify' || unresolved)
    throw Error('This choice does not work with your records or last accepted release. Keep your current trust file.')
  return trustFile(next, 'trust-choice.json')
}
