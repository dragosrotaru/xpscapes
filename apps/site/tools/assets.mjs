import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { portable } from './offline.mjs'
import { verifierHtml } from './verifier.mjs'
import { nobleLicense, viewerHtml } from '../../player/tools/viewer.ts'
import { readSelection } from '../../../packages/scape-core/src/modules/package/_services/selection.ts'
import { pack, playback, unpack } from '../../../packages/scape-core/src/modules/package/_domain/package.ts'

/** The showcase includes only the named demo files. Never copy a working Scape or its history. */
export async function mirage() {
  const root = fileURLToPath(new URL('../examples/mirage/', import.meta.url))
  const list = JSON.parse(await readFile(resolve(root, 'selection.json'), 'utf8'))
  const result = await pack(readSelection(root, list))
  playback(await unpack(result.data, result.id)).close()
  return result
}

export async function assets() {
  const [viewer, bridge, style, worklet, demo, template, verifier] = await Promise.all([
    viewerHtml(),
    readFile(new URL('handoff.js', import.meta.url), 'utf8'),
    readFile(new URL('player.css', import.meta.url), 'utf8'),
    readFile(new URL('../../player/src/modules/audio/clock.worklet.js', import.meta.url), 'utf8'),
    mirage(),
    portable(),
    verifierHtml(),
  ])
  if (!viewer.endsWith('</body></html>') || !viewer.includes('</head>')) throw Error('Unexpected viewer markup.')
  const player = viewer
    .replace('</head>', () => '<style>' + style + '</style></head>')
    .replace(/<\/body><\/html>$/, () => '<script>' + bridge + '</script></body></html>')
  return {
    'verify.html': verifier,
    'noble-license.txt': nobleLicense,
    'viewer.html': viewer,
    'player.html': player,
    'clock.worklet.js': worklet,
    'mirage.scape': demo.data,
    'story.template': template,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = new URL('../public/', import.meta.url)
  const files = await assets()
  await mkdir(dir, { recursive: true })
  for (const [name, data] of Object.entries(files)) await writeFile(new URL(name, dir), data)
}
