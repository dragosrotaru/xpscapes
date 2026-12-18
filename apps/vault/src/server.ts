import { startVaultApp } from './app.ts'

const app = await startVaultApp()
if (app.launchProof) {
  process.stdout.write(
    `${JSON.stringify({ xpscapesVaultReady: true, port: app.port, launchProof: app.launchProof })}\n`,
  )
}
process.stdout.write(`XP SCAPES Companion Vault listening on ${app.url}\n`)
process.stdout.write(`Local store: ${app.homeDir}\n`)

const shutdown = () => {
  void app.stop().finally(() => process.exit(0))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
