import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pack, unpack, MAX_BYTES, playback } from '../src/viewer/package.ts'
import { readSelection } from './selection.ts'

const [action, file, source, selection, ...rest] = process.argv.slice(2)
if (!file || rest.length) throw Error('Use pack FILE ROOT LIST.json or check FILE [sha256:…].')
if (action === 'pack' && source && selection) {
  const list = JSON.parse(readFileSync(selection, 'utf8'))
  const { data, id } = await pack(readSelection(resolve(source), list))
  const item = await unpack(data, id)
  if (item.book === undefined) playback(item).close()
  writeFileSync(file, data, { flag: 'wx' })
  process.stdout.write(id + '\n')
} else if (action === 'check' && !selection) {
  if (statSync(file).size > MAX_BYTES) throw Error('Package is too large.')
  const item = await unpack(readFileSync(file), source)
  if (item.book === undefined) playback(item).close()
  process.stdout.write(
    JSON.stringify(
      { id: item.id, pinMatched: !!source, files: [...item.files.keys()], programs: [...item.programs.keys()] },
      null,
      2,
    ) + '\n',
  )
} else throw Error('Use pack FILE ROOT LIST.json or check FILE [sha256:…].')
