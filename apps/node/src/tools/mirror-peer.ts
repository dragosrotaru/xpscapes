import { parseArgs } from 'node:util'
import { startNode } from '../app.ts'
import { loadPeersFromFile, PeerMirrorScheduler } from '../modules/federation/_services/scheduler.ts'

const { values } = parseArgs({
  options: {
    peer: { type: 'string', multiple: true },
    peers: { type: 'string' },
    repo: { type: 'string' },
    all: { type: 'boolean', default: false },
    interval: { type: 'string' },
    data: { type: 'string' },
    'allow-software-keys': { type: 'boolean', default: false },
  },
})

const peerUrls = [...(values.peer ?? []), ...(values.peers ? loadPeersFromFile(values.peers) : [])]
const intervalSec = values.interval !== undefined ? Number(values.interval) : 0

if (peerUrls.length === 0 || (!values.repo && !values.all)) {
  process.stderr.write(
    'Usage: node apps/node/src/tools/mirror-peer.ts (--peer <url>... | --peers <file>) (--repo <name> | --all) [--interval <sec>] [--data <dir>]\n',
  )
  process.exit(1)
}
if (values.interval !== undefined && (!Number.isFinite(intervalSec) || intervalSec < 1)) {
  process.stderr.write('--interval must be a positive number of seconds.\n')
  process.exit(1)
}

const node = await startNode({
  dataDir: values.data,
  host: '127.0.0.1',
  port: 0,
  requireHardware: !values['allow-software-keys'],
})

if (intervalSec > 0) {
  const scheduler = new PeerMirrorScheduler({
    peers: peerUrls,
    intervalMs: intervalSec * 1000,
    syncPeer: (peerUrl) =>
      values.all
        ? node.syncAllFromPeer(peerUrl)
        : node.syncFromPeer(peerUrl, values.repo!).then((r) => ({ peer: peerUrl, results: [r], errors: [] })),
    onCycle: (report) => {
      process.stdout.write(JSON.stringify(report) + '\n')
    },
  })
  const shutdown = () => {
    scheduler.stop()
    void node.stop().finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  scheduler.start()
} else {
  try {
    const out = []
    for (const peerUrl of peerUrls) {
      out.push(values.all ? await node.syncAllFromPeer(peerUrl) : await node.syncFromPeer(peerUrl, values.repo!))
    }
    process.stdout.write(JSON.stringify(out.length === 1 ? out[0] : out, null, 2) + '\n')
  } finally {
    await node.stop()
  }
}
