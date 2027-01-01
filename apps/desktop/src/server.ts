import { startDesktopApp } from './app.ts'

const app = await startDesktopApp()
if (app.launchProof) {
  process.stdout.write(
    `${JSON.stringify({ xpscapesDesktopReady: true, port: app.port, launchProof: app.launchProof })}\n`,
  )
  process.stderr.write(`XP Scapes Unified App listening on ${app.url}\n`)
  process.stderr.write(`Local store: ${app.homeDir}\n`)
  process.stderr.write(`Config file: ${app.configPath}\n`)
} else {
  process.stdout.write(`XP Scapes Unified App listening on ${app.url}\n`)
  process.stdout.write(`Local store: ${app.homeDir}\n`)
  process.stdout.write(`Config file: ${app.configPath}\n`)
}

const shutdown = () => {
  void app.stop().finally(() => process.exit(0))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
