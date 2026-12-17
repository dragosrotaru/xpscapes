import { readFileSync, statSync } from 'node:fs'
import { MAX_BYTES } from '@xpscapes/scape-core/package'
import { localSpace } from '@xpscapes/scape-core/space'
import { workerSpace } from '../../../packages/scape-core/src/modules/space/_services/worker.ts'

const [host, path, manifest, entry, ...extra] = process.argv.slice(2)
if (!path || !manifest || !entry || extra.length || (host !== 'local' && host !== 'worker'))
  throw Error('Use local|worker FILE sha256:… ENTRY')
if (statSync(path).size > MAX_BYTES) throw Error('Package is too large.')
const space = host === 'local' ? localSpace : workerSpace
const result = await space.run({ data: readFileSync(path), entry, manifest })
process.stdout.write(JSON.stringify(result) + '\n')
