import { parseArgs } from 'node:util'
import { startNode } from '../app.ts'

const { values } = parseArgs({
  options: {
    peer: { type: 'string' },
    repo: { type: 'string' },
    data: { type: 'string' },
    'allow-software-keys': { type: 'boolean', default: false },
  },
})

if (!values.peer || !values.repo) {
  process.stderr.write('Usage: node apps/node/src/tools/mirror-peer.ts --peer <url> --repo <name> [--data <dir>]\n')
  process.exit(1)
}

const node = await startNode({
  dataDir: values.data,
  host: '127.0.0.1',
  port: 0,
  requireHardware: !values['allow-software-keys'],
})
try {
  const result = await node.syncFromPeer(values.peer, values.repo)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
} finally {
  await node.stop()
}
