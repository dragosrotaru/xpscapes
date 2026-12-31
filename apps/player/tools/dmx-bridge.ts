/**
 * Standalone multi-universe DMX512 soundcheck CLI (Art-Net 4 / sACN E1.31).
 *
 * Usage:
 *   node apps/player/tools/dmx-bridge.ts --test-chase --patch content/dmx.pal --protocol artnet|sacn --host 127.0.0.1
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ARTNET_PORT,
  CHRISTIAAN_NYE_PATCH,
  DMX_UNIVERSE_CHANNELS,
  MAX_BATCH_UNIVERSES,
  SACN_PORT,
  encodeFrameBatch,
  getLaserSafetyChannels,
  linearToDmxByte,
  parseDmxPatch,
  renderBlankUniverses,
  renderDmxUniverses,
  type DmxPatch,
  type RgbColor,
} from '@xpscapes/plugins/dmx'
import { EMPTY_DMX_PATCH } from '../src/modules/dmx/_domain/default-patch.ts'
import { DmxBridge, isAllowedDmxHost, type DmxProtocol } from '../src/modules/dmx/_server/bridge.ts'

type CliOptions = {
  mode: 'chase' | 'blackout' | 'help'
  protocol: DmxProtocol
  host: string
  port: number
  universes: number
  durationSec: number
  fps: number
  armLaser: boolean
  patchPath: string | null
  samplePatch: boolean
}

const USAGE = `XP Scapes DMX512 Soundcheck CLI (Art-Net 4 / sACN E1.31)

Usage:
  node apps/player/tools/dmx-bridge.ts --test-chase [options]
  node apps/player/tools/dmx-bridge.ts --blackout [options]

Options:
  --test-chase           Run 10s 4-stage soundcheck chase against your DMX patch
  --blackout             Transmit safe zeroed LEDs + laser blanking frames and exit
  --protocol artnet|sacn UDP lighting protocol (default: artnet)
  --host <ipv4>          Loopback or RFC1918 LAN IPv4 address (default: 127.0.0.1)
  --port <1..65535>      UDP destination port (default: 6454 artnet, 5568 sacn)
  --universes <1..16>    Number of DMX universes to transmit (default: 2)
  --duration <seconds>   Total chase duration in seconds (default: 10)
  --fps <1..44>          Frame rate in Hz (default: 35)
  --arm-laser            Arm laser output during stage 4 (OFF by default)
  --patch <path>         Path to a content/dmx.pal patch file
  --sample-patch         Use the built-in multi-fixture sample rig patch
  -h, --help             Show this help message
`

const SOUNDCHECK_PALETTE: readonly RgbColor[] = [
  [0.06, 0.02, 0.14],
  [0.65, 0.08, 0.25],
  [0.95, 0.42, 0.05],
  [1.0, 0.94, 0.68],
]

const BAR_ID_COLORS: readonly RgbColor[] = [
  [1, 0.05, 0.05], // bar1: Red
  [0.05, 1, 0.12], // bar2: Green
  [0.08, 0.35, 1], // bar3: Blue
  [1, 0.78, 0.1], // bar4: Gold
]

function parseArgs(argv: readonly string[]): CliOptions {
  let mode: CliOptions['mode'] = 'help'
  let protocol: DmxProtocol = 'artnet'
  let host = '127.0.0.1'
  let explicitPort: number | null = null
  let universes = 2
  let durationSec = 10
  let fps = 35
  let armLaser = false
  let patchPath: string | null = null
  let samplePatch = false

  const needValue = (flag: string, i: number): string => {
    const val = argv[i + 1]
    if (!val || val.startsWith('-')) throw new Error(`Option ${flag} requires a value.`)
    return val
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    switch (arg) {
      case '-h':
      case '--help':
        mode = 'help'
        break
      case '--test-chase':
        mode = 'chase'
        break
      case '--blackout':
        mode = 'blackout'
        break
      case '--arm-laser':
        armLaser = true
        break
      case '--protocol': {
        const val = needValue(arg, i).toLowerCase()
        i += 1
        if (val !== 'artnet' && val !== 'sacn') {
          throw new Error(`Invalid --protocol "${val}". Use "artnet" or "sacn".`)
        }
        protocol = val
        break
      }
      case '--host': {
        host = needValue(arg, i)
        i += 1
        if (!isAllowedDmxHost(host)) {
          throw new Error(`Host "${host}" must be a loopback (127.x.x.x) or RFC1918 LAN IPv4 address.`)
        }
        break
      }
      case '--port': {
        const val = Number(needValue(arg, i))
        i += 1
        if (!Number.isInteger(val) || val < 1 || val > 65535) {
          throw new Error(`Invalid --port "${val}". Expected integer 1..65535.`)
        }
        explicitPort = val
        break
      }
      case '--universes': {
        const val = Number(needValue(arg, i))
        i += 1
        if (!Number.isInteger(val) || val < 1 || val > MAX_BATCH_UNIVERSES) {
          throw new Error(`Invalid --universes "${val}". Expected integer 1..${MAX_BATCH_UNIVERSES}.`)
        }
        universes = val
        break
      }
      case '--duration': {
        const val = Number(needValue(arg, i))
        i += 1
        if (!Number.isFinite(val) || val <= 0 || val > 300) {
          throw new Error(`Invalid --duration "${val}". Expected number in (0, 300].`)
        }
        durationSec = val
        break
      }
      case '--fps': {
        const val = Number(needValue(arg, i))
        i += 1
        if (!Number.isInteger(val) || val < 1 || val > 44) {
          throw new Error(`Invalid --fps "${val}". Expected integer 1..44.`)
        }
        fps = val
        break
      }
      case '--patch': {
        patchPath = needValue(arg, i)
        i += 1
        break
      }
      case '--sample-patch':
        samplePatch = true
        break
      default:
        throw new Error(`Unknown option "${arg}". Pass --help for usage.`)
    }
  }

  const port = explicitPort ?? (protocol === 'sacn' ? SACN_PORT : ARTNET_PORT)
  return { mode, protocol, host, port, universes, durationSec, fps, armLaser, patchPath, samplePatch }
}

function fitUniverses(rendered: Map<number, Uint8Array>, count: number): Map<number, Uint8Array> {
  const out = new Map<number, Uint8Array>()
  for (let u = 1; u <= count; u++) {
    out.set(u, rendered.get(u) ?? new Uint8Array(DMX_UNIVERSE_CHANNELS))
  }
  return out
}

function renderStage1BarId(patch: DmxPatch, progress: number): Map<number, Uint8Array> {
  const universes = renderBlankUniverses(patch)
  const barCount = Math.max(1, patch.pixelBars.length)
  const activeBarIdx = Math.min(barCount - 1, Math.floor(progress * barCount))
  const bar = patch.pixelBars[activeBarIdx]
  if (!bar) return universes

  const buf = universes.get(bar.universe)!
  const base = bar.address - 1
  const color = BAR_ID_COLORS[activeBarIdx % BAR_ID_COLORS.length]!
  const r = linearToDmxByte(color[0])
  const g = linearToDmxByte(color[1])
  const b = linearToDmxByte(color[2])

  let pxBase = base
  if (bar.master === 'first') {
    buf[base] = bar.masterValue
    pxBase = base + 1
  } else if (bar.master === 'last') {
    buf[base + bar.pixels * 3] = bar.masterValue
  }

  for (let px = 0; px < bar.pixels; px++) {
    buf[pxBase + px * 3] = r
    buf[pxBase + px * 3 + 1] = g
    buf[pxBase + px * 3 + 2] = b
  }
  return universes
}

function renderStage3ParStep(patch: DmxPatch, progress: number, elapsedSec: number): Map<number, Uint8Array> {
  const rendered = renderDmxUniverses(patch, {
    signals: {
      low: 0.55,
      mid: 0.55,
      high: 0.55,
      rms: 0.5,
      kick: Math.abs(Math.sin(elapsedSec * Math.PI * 2)),
      clap: Math.abs(Math.cos(elapsedSec * Math.PI * 2)),
      hat: 0.4,
      beat: (elapsedSec * 2) % 1,
      bar: progress,
      energy: 0.55,
      onset: 0.4,
    },
    palette: SOUNDCHECK_PALETTE,
    fx: { strobe: false, blackout: false, rise: 0, drop: 0 },
    controls: { dimmer: 0.65, dmxBlackout: false, layoutOverride: 'grid-4x40', laserArmed: false },
    timeSec: elapsedSec,
  })

  // Step highlight cleanly across PAR 1..8 so each PAR address (485..508) is individually identifiable
  const parCount = patch.rgbPars.length
  if (parCount > 0) {
    const activeParIdx = Math.min(parCount - 1, Math.floor(progress * parCount))
    for (let i = 0; i < parCount; i++) {
      const par = patch.rgbPars[i]!
      const buf = rendered.get(par.universe)!
      const base = par.address - 1
      if (i === activeParIdx) {
        buf[base] = 255
        buf[base + 1] = 255
        buf[base + 2] = 255
      } else {
        buf[base] = Math.round(buf[base]! * 0.2)
        buf[base + 1] = Math.round(buf[base + 1]! * 0.2)
        buf[base + 2] = Math.round(buf[base + 2]! * 0.2)
      }
    }
  }
  return rendered
}

async function run(): Promise<void> {
  let opts: CliOptions
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }

  if (opts.mode === 'help') {
    process.stdout.write(USAGE)
    return
  }

  const patch: DmxPatch = opts.patchPath
    ? parseDmxPatch(readFileSync(resolve(opts.patchPath), 'utf8'))
    : opts.samplePatch
      ? CHRISTIAAN_NYE_PATCH
      : EMPTY_DMX_PATCH

  const safetyChannels = getLaserSafetyChannels(patch).filter((ch) => ch.universe <= opts.universes)
  const bridge = new DmxBridge({
    watchdogMs: 1500,
    config: {
      enabled: true,
      protocol: opts.protocol,
      host: opts.host,
      port: opts.port,
      universeOffset: 0,
      laserSafetyChannels: safetyChannels,
    },
  })

  if (opts.mode === 'blackout') {
    const blanks = fitUniverses(renderBlankUniverses(patch), opts.universes)
    bridge.sendFrameBatch(encodeFrameBatch(blanks))
    await bridge.blackout()
    await bridge.close()
    process.stdout.write(
      `Transmitted safe DMX blackout (${opts.protocol.toUpperCase()} -> ${opts.host}:${opts.port}, ${opts.universes} universes).\n`,
    )
    return
  }

  process.stdout.write(
    `Starting ${opts.durationSec}s DMX soundcheck chase (${opts.protocol.toUpperCase()} -> ${opts.host}:${opts.port}, ` +
      `${opts.universes} universes @ ${opts.fps} Hz, laser=${opts.armLaser ? 'ARMED (stage 4)' : 'SAFE OFF'}).\n`,
  )

  const controller = new AbortController()
  const handleSignal = (): void => {
    controller.abort()
  }
  process.once('SIGINT', handleSignal)
  process.once('SIGTERM', handleSignal)

  const frameMs = Math.max(20, Math.round(1000 / opts.fps))
  const totalFrames = Math.max(1, Math.round(opts.durationSec * opts.fps))
  const startedAt = Date.now()
  let lastStage = 0

  try {
    for (let frame = 0; frame < totalFrames; frame++) {
      if (controller.signal.aborted) break
      const progress = frame / totalFrames
      const elapsedSec = (Date.now() - startedAt) / 1000
      let rendered: Map<number, Uint8Array>

      if (progress < 0.25) {
        if (lastStage !== 1) {
          lastStage = 1
          process.stdout.write('  [1/4] Bar ID check: bar1 Red -> bar2 Green -> bar3 Blue -> bar4 Gold (U1 1..484)\n')
        }
        rendered = renderStage1BarId(patch, progress / 0.25)
      } else if (progress < 0.5) {
        if (lastStage !== 2) {
          lastStage = 2
          process.stdout.write('  [2/4] 160-pixel strip chase across all 4 bars (strip-160)\n')
        }
        const stageP = (progress - 0.25) / 0.25
        rendered = renderDmxUniverses(patch, {
          signals: {
            low: 0.75,
            mid: 0.65,
            high: 0.55,
            rms: 0.7,
            kick: Math.max(0, Math.sin(stageP * Math.PI * 8)),
            clap: 0.4,
            hat: 0.5,
            beat: (stageP * 4) % 1,
            bar: stageP,
            energy: 0.72,
            onset: 0.6,
          },
          palette: SOUNDCHECK_PALETTE,
          fx: { strobe: false, blackout: false, rise: 0, drop: 0 },
          controls: { dimmer: 1, dmxBlackout: false, layoutOverride: 'strip-160', laserArmed: false },
          timeSec: elapsedSec,
        })
      } else if (progress < 0.75) {
        if (lastStage !== 3) {
          lastStage = 3
          process.stdout.write('  [3/4] 8 RGB PAR walk (U1 485..508) + 4x40 matrix (grid-4x40)\n')
        }
        rendered = renderStage3ParStep(patch, (progress - 0.5) / 0.25, elapsedSec)
      } else {
        if (lastStage !== 4) {
          lastStage = 4
          const laserMsg =
            opts.armLaser && opts.universes >= 2
              ? 'Universe 2 laser ARMED (allowlisted patterns/colors)'
              : 'Universe 2 laser SAFE OFF (pass --arm-laser to test)'
          process.stdout.write(`  [4/4] Full rave energy sweep + ${laserMsg}\n`)
        }
        const stageP = (progress - 0.75) / 0.25
        rendered = renderDmxUniverses(patch, {
          signals: {
            low: 0.9,
            mid: 0.8,
            high: 0.75,
            rms: 0.85,
            kick: Math.max(0, Math.sin(stageP * Math.PI * 8)),
            clap: Math.max(0, Math.cos(stageP * Math.PI * 4)),
            hat: 0.7,
            beat: (stageP * 4) % 1,
            bar: stageP,
            energy: 0.85,
            onset: 0.75,
          },
          palette: SOUNDCHECK_PALETTE,
          fx: { strobe: false, blackout: false, rise: stageP * 0.5, drop: stageP > 0.7 ? 1 : 0 },
          controls: {
            dimmer: 1,
            dmxBlackout: false,
            layoutOverride: 'zones-4',
            laserArmed: opts.armLaser && opts.universes >= 2,
          },
          timeSec: elapsedSec,
        })
      }

      bridge.sendFrameBatch(encodeFrameBatch(fitUniverses(rendered, opts.universes)))
      await new Promise((resolveTimer) => setTimeout(resolveTimer, frameMs))
    }
  } finally {
    process.off('SIGINT', handleSignal)
    process.off('SIGTERM', handleSignal)
    await bridge.blackout()
    const status = bridge.getStatus()
    await bridge.close()
    process.stdout.write(
      `Soundcheck ${controller.signal.aborted ? 'interrupted' : 'complete'}: ${status.framesSent} frames (${status.packetsSent} UDP packets), safe blackout sent.\n`,
    )
    if (status.lastError) {
      process.stderr.write(`Last UDP socket warning: ${status.lastError}\n`)
    }
  }
}

void run()
