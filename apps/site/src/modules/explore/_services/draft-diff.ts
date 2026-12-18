import type { DraftInfo } from '../_domain/drafts.ts'
import { differences, draftIndex } from '../_domain/draft-diff.ts'
import { loadDraft, storageMessage } from '../_repo/drafts.ts'
import { MAX_BYTES } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'

export type CompareDrafts = { op: 'draftDiff'; from: DraftInfo; to: DraftInfo }

export async function compareDrafts({ from, to }: CompareDrafts, read = loadDraft) {
  if (from.id === to.id) throw Error('Choose two different saved drafts.')
  async function check(info: DraftInfo, label: string) {
    try {
      if (info.size > MAX_BYTES) throw Error('Choose a package no larger than 256 MiB.')
      const { file } = await read(info)
      return await draftIndex(new Uint8Array(await file.arrayBuffer()), info.id)
    } catch (error) {
      throw Error(label + ' could not be checked. ' + storageMessage(error), { cause: error })
    }
  }
  const before = await check(from, 'The first draft')
  const after = await check(to, 'The second draft')
  return differences(before, after)
}
