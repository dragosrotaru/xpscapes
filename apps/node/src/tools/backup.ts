import { parseArgs } from 'node:util'
import { createNodeBackup, restoreNodeBackup, verifyNodeBackup } from '../modules/backup/_services/backup-service.ts'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    force: { type: 'boolean', default: false },
  },
})

const [action, first, second] = positionals

const USAGE = `Usage:
  node apps/node/src/tools/backup.ts create <dataDir> <backupDir>
  node apps/node/src/tools/backup.ts verify <backupDir>
  node apps/node/src/tools/backup.ts restore <backupDir> <targetDataDir> [--force]
`

if (action === 'create' && first && second) {
  const manifest = createNodeBackup(first, second)
  process.stdout.write(JSON.stringify(manifest, null, 2) + '\n')
} else if (action === 'verify' && first) {
  const result = verifyNodeBackup(first)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (!result.ok) process.exit(1)
} else if (action === 'restore' && first && second) {
  const result = restoreNodeBackup(first, second, { force: values.force })
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
} else {
  process.stderr.write(USAGE)
  process.exit(1)
}
