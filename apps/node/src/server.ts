import { startNode } from './app.ts'
import { parsePeerList, PeerMirrorScheduler } from './modules/federation/_services/scheduler.ts'

const node = await startNode()
process.stdout.write(`XP Scapes Node (xpscapes-node@1) listening on ${node.url} (origin: ${node.origin})\n`)
process.stdout.write(`Node Key: ${node.nodeKey}\n`)
process.stdout.write(`Data directory: ${node.dataDir}\n`)

const peers = parsePeerList(process.env.XPS_NODE_PEERS ?? '')
const intervalSec = Number(process.env.XPS_NODE_MIRROR_INTERVAL_SEC ?? 300)
let scheduler: PeerMirrorScheduler | null = null
if (peers.length > 0 && Number.isFinite(intervalSec) && intervalSec >= 10) {
  scheduler = new PeerMirrorScheduler({
    peers,
    intervalMs: intervalSec * 1000,
    syncPeer: (peerUrl) => node.syncAllFromPeer(peerUrl),
    onCycle: (report) => {
      process.stdout.write(`xpscapes-node mirror cycle: ${JSON.stringify(report)}\n`)
    },
  })
  scheduler.start()
  process.stdout.write(`Peer mirror scheduler active (${peers.length} peer(s), every ${intervalSec}s)\n`)
}

const shutdown = () => {
  scheduler?.stop()
  void node.stop().finally(() => process.exit(0))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
