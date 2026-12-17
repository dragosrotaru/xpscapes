import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pack, unpack, MAX_BYTES, playback } from '@xpscapes/scape-core/package'
import { MAX_PROOF, openRelease } from '@xpscapes/scape-core/proof'
import { readIdeas } from '@xpscapes/scape-core/ideas'
import { readSelection } from '@xpscapes/scape-core/selection'

function verification(path: string) {
  if (statSync(path).size > MAX_PROOF) throw Error('Verification file is too large.')
  return readFileSync(path, 'utf8')
}
const [action, file, source, selection, ...rest] = process.argv.slice(2)
if (!file || rest.length)
  throw Error('Use pack FILE ROOT LIST.json or check FILE [sha256:…] or verify FILE PROOF.json TRUST.json.')
if (action === 'pack' && source && selection) {
  const list = JSON.parse(readFileSync(selection, 'utf8'))
  const { data, id } = await pack(readSelection(resolve(source), list))
  const item = await unpack(data, id)
  await readIdeas(item.files)
  if (item.book === undefined) playback(item).close()
  writeFileSync(file, data, { flag: 'wx' })
  process.stdout.write(id + '\n')
} else if (action === 'verify' && source && selection) {
  if (statSync(file).size > MAX_BYTES) throw Error('Package is too large.')
  const { item, release, project, branch } = await openRelease(
    readFileSync(file),
    verification(source),
    verification(selection),
  )
  if (item.book === undefined) playback(item).close()
  process.stdout.write(JSON.stringify({ project, branch, release }, null, 2) + '\n')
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
} else throw Error('Use pack FILE ROOT LIST.json or check FILE [sha256:…] or verify FILE PROOF.json TRUST.json.')
