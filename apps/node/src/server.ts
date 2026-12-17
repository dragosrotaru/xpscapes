import { startNode } from './app.ts'

const node = await startNode()
process.stdout.write(`XP Scapes Node (xpscapes-node@1) listening on ${node.url} (origin: ${node.origin})\n`)
process.stdout.write(`Data directory: ${node.dataDir}\n`)

const shutdown = () => {
  void node.stop().finally(() => process.exit(0))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
