import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pack, unpack, MAX_BYTES, playback } from '@xpscapes/scape-core/package'
import { acceptedTrust, MAX_PROOF, openRelease } from '@xpscapes/scape-core/proof'
import { readIdeas } from '@xpscapes/scape-core/ideas'
import { readSelection } from '@xpscapes/scape-core/selection'

function verification(path: string) {
  if (statSync(path).size > MAX_PROOF) throw Error('Verification file is too large.')
  return readFileSync(path, 'utf8')
}
const USAGE =
  'Use pack FILE ROOT LIST.json or check FILE [sha256:…] or verify FILE PROOF.json TRUST.json [LATER.json…] ' +
  'or accept FILE PROOF.json TRUST.json NEW-TRUST.json [LATER.json…].'
const [action, file, source, selection, ...rest] = process.argv.slice(2)
if (!file || (rest.length && action !== 'verify' && action !== 'accept')) throw Error(USAGE)
if (action === 'pack' && source && selection) {
  const list = JSON.parse(readFileSync(selection, 'utf8'))
  const { data, id } = await pack(readSelection(resolve(source), list))
  const item = await unpack(data, id)
  await readIdeas(item.files)
  if (item.book === undefined) playback(item).close()
  writeFileSync(file, data, { flag: 'wx' })
  process.stdout.write(id + '\n')
} else if ((action === 'verify' || (action === 'accept' && rest.length)) && source && selection) {
  if (statSync(file).size > MAX_BYTES) throw Error('Package is too large.')
  // `accept` writes the next trust file of the reader. Its first extra argument is the path of that file.
  const target = action === 'accept' ? rest[0]! : undefined
  // Proofs of later releases of the branch, in any order.
  const later = (action === 'accept' ? rest.slice(1) : rest).map(verification)
  const trust = verification(selection)
  const opened = await openRelease(readFileSync(file), verification(source), trust, undefined, { later })
  const { item, release, project, branch, first, policy, rotation, warnings, steps, need } = opened
  if (item.book === undefined) playback(item).close()
  if (target !== undefined) writeFileSync(target, (await acceptedTrust(trust, opened)) + '\n', { flag: 'wx' })
  process.stdout.write(
    JSON.stringify({ project, branch, first, policy, rotation, warnings, steps, need, release }, null, 2) + '\n',
  )
} else if (action === 'check' && !selection) {
  if (statSync(file).size > MAX_BYTES) throw Error('Package is too large.')
  const item = await unpack(readFileSync(file), source)
  const ideas = await readIdeas(item.files)
  if (item.book === undefined) playback(item).close()
  process.stdout.write(
    JSON.stringify(
      { id: item.id, pinMatched: !!source, ideas, files: [...item.files.keys()], programs: [...item.programs.keys()] },
      null,
      2,
    ) + '\n',
  )
} else throw Error(USAGE)
