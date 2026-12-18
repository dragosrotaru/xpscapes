import { createSocket, type Socket } from 'node:dgram'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ARTNET_PORT,
  CHRISTIAAN_NYE_PATCH,
  DMX_UNIVERSE_CHANNELS,
  SACN_PORT,
  decodeFrameBatch,
  encodeArtDmx,
  encodeSacn,
  getLaserSafetyChannels,
  type LaserSafetyChannel,
} from '@xpscapes/plugins/dmx'

export type DmxProtocol = 'artnet' | 'sacn'

export type DmxBridgeConfig = {
  enabled: boolean
  protocol: DmxProtocol
  host: string
  port: number
  universeOffset: number
  laserSafetyChannels: LaserSafetyChannel[]
}

export type DmxBridgeStatus = {
  config: DmxBridgeConfig
  activeUniverses: number[]
  framesSent: number
  packetsSent: number
  lastFrameAt: number | null
  blackoutActive: boolean
  watchdogTripped: boolean
  watchdogTrips: number
  lastError: string | null
  closed: boolean
}

export type DmxUdpSender = (packet: Uint8Array, port: number, host: string) => void | Promise<void>

export type DmxBridgeOptions = {
  /** Directory where `dmx.json` is persisted (typically `.scape-live`). Omit to disable disk persistence. */
  liveDir?: string
  /** Watchdog timeout in ms before transmitting safe blanking frames (default 1500). */
  watchdogMs?: number
  /** Optional initial config overrides (applied on top of disk config/defaults and validated). */
  config?: Partial<DmxBridgeConfig>
  /** Optional sACN source name (default `'XP Scapes DMX'`). */
  sourceName?: string
  /** Optional custom packet sender override for deterministic testing. */
  sendPacket?: DmxUdpSender
}

export const DEFAULT_WATCHDOG_MS = 1500
export const MAX_LASER_SAFETY_CHANNELS = 32
const MAX_UNIVERSE_OFFSET = 1024
const DMX_CONFIG_FILE = 'dmx.json'

export const DEFAULT_DMX_BRIDGE_CONFIG: DmxBridgeConfig = {
  enabled: false,
  protocol: 'artnet',
  host: '127.0.0.1',
  port: ARTNET_PORT,
  universeOffset: 0,
  laserSafetyChannels: getLaserSafetyChannels(CHRISTIAAN_NYE_PATCH),
}

const IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/

/**
 * Allows only IPv4 loopback (`127.0.0.0/8`) and RFC1918 private LAN addresses
 * (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`). Rejects hostnames, public IPs,
 * broadcast, multicast, and malformed addresses to prevent UDP amplification/SSRF.
 */
export function isAllowedDmxHost(host: string): boolean {
  if (typeof host !== 'string') return false
  const parts = host.split('.')
  if (parts.length !== 4) return false

  const octets: number[] = []
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) return false
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return false
    octets.push(n)
  }

  const a = octets[0]!
  const b = octets[1]!
  const d = octets[3]!

  // Reject network/broadcast endpoints on private subnets (.255 broadcast)
  if (a === 127) return true
  if (a === 10) return d !== 255
  if (a === 172 && b >= 16 && b <= 31) return d !== 255
  if (a === 192 && b === 168) return d !== 255
  return false
}

function validateSafetyChannels(input: unknown): LaserSafetyChannel[] {
  if (!Array.isArray(input) || input.length > MAX_LASER_SAFETY_CHANNELS) {
    throw new Error(`laserSafetyChannels must be an array of at most ${MAX_LASER_SAFETY_CHANNELS} entries.`)
  }
  return input.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`laserSafetyChannels[${idx}] must be an object.`)
    }
    const { universe, channel, offValue } = entry as Record<string, unknown>
    if (typeof universe !== 'number' || !Number.isInteger(universe) || universe < 1 || universe > 32768) {
      throw new Error(`laserSafetyChannels[${idx}].universe must be an integer in 1..32768.`)
    }
    if (typeof channel !== 'number' || !Number.isInteger(channel) || channel < 1 || channel > DMX_UNIVERSE_CHANNELS) {
      throw new Error(`laserSafetyChannels[${idx}].channel must be an integer in 1..512.`)
    }
    if (typeof offValue !== 'number' || !Number.isInteger(offValue) || offValue < 0 || offValue > 255) {
      throw new Error(`laserSafetyChannels[${idx}].offValue must be an integer in 0..255.`)
    }
    return { universe, channel, offValue }
  })
}

/** Validates and returns a defensive clone of a `DmxBridgeConfig`. */
export function validateDmxBridgeConfig(candidate: unknown): DmxBridgeConfig {
  if (!candidate || typeof candidate !== 'object') {
    throw new Error('DMX config must be an object.')
  }
  const raw = candidate as Record<string, unknown>

  if (typeof raw.enabled !== 'boolean') {
    throw new Error('DMX config "enabled" must be a boolean.')
  }
  if (raw.protocol !== 'artnet' && raw.protocol !== 'sacn') {
    throw new Error('DMX config "protocol" must be "artnet" or "sacn".')
  }
  if (typeof raw.host !== 'string' || !isAllowedDmxHost(raw.host)) {
    throw new Error('DMX config "host" must be a loopback (127.x.x.x) or RFC1918 private IPv4 address.')
  }
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
    throw new Error('DMX config "port" must be an integer in 1..65535.')
  }
  if (
    typeof raw.universeOffset !== 'number' ||
    !Number.isInteger(raw.universeOffset) ||
    raw.universeOffset < 0 ||
    raw.universeOffset > MAX_UNIVERSE_OFFSET
  ) {
    throw new Error(`DMX config "universeOffset" must be an integer in 0..${MAX_UNIVERSE_OFFSET}.`)
  }

  const laserSafetyChannels = validateSafetyChannels(raw.laserSafetyChannels)

  return {
    enabled: raw.enabled,
    protocol: raw.protocol,
    host: raw.host,
    port: raw.port,
    universeOffset: raw.universeOffset,
    laserSafetyChannels,
  }
}

function createCid(): Uint8Array {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  // RFC 4122 version 4 UUID bits
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  return bytes
}

function cloneConfig(config: DmxBridgeConfig): DmxBridgeConfig {
  return {
    ...config,
    laserSafetyChannels: config.laserSafetyChannels.map((entry) => ({ ...entry })),
  }
}

/**
 * Multi-universe Art-Net 4 / sACN E1.31 UDP bridge with `.scape-live/dmx.json`
 * persistence and an automatic 1.5 s safety watchdog that blanks LEDs and lasers
 * if browser frames stop arriving.
 */
export class DmxBridge {
  private readonly liveDir: string | undefined
  private readonly watchdogMs: number
  private readonly sourceName: string
  private readonly customSender: DmxUdpSender | undefined
  private readonly cid: Uint8Array
  private readonly sequences = new Map<number, number>()
  private readonly activeUniverses = new Set<number>()

  private config: DmxBridgeConfig
  private socket: Socket | null = null
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null
  private framesSent = 0
  private packetsSent = 0
  private lastFrameAt: number | null = null
  private blackoutActive = false
  private watchdogTripped = false
  private watchdogTrips = 0
  private lastError: string | null = null
  private closed = false

  constructor(options: DmxBridgeOptions = {}) {
    this.liveDir = options.liveDir
    this.watchdogMs =
      options.watchdogMs !== undefined && Number.isFinite(options.watchdogMs) && options.watchdogMs >= 20
        ? Math.round(options.watchdogMs)
        : DEFAULT_WATCHDOG_MS
    this.sourceName = options.sourceName ?? 'XP Scapes DMX'
    this.customSender = options.sendPacket
    this.cid = createCid()

    const loaded = this.loadPersistedConfig()
    const base = loaded ?? cloneConfig(DEFAULT_DMX_BRIDGE_CONFIG)
    this.config = options.config ? this.mergeConfig(base, options.config) : base

    for (const safety of this.config.laserSafetyChannels) {
      this.activeUniverses.add(safety.universe)
    }
  }

  private configPath(): string | null {
    return this.liveDir ? join(this.liveDir, DMX_CONFIG_FILE) : null
  }

  private loadPersistedConfig(): DmxBridgeConfig | null {
    const file = this.configPath()
    if (!file || !existsSync(file)) return null
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      return validateDmxBridgeConfig(parsed)
    } catch (error) {
      this.lastError = `Ignored invalid ${DMX_CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`
      return null
    }
  }

  private persistConfig(): void {
    const file = this.configPath()
    if (!file || !this.liveDir) return
    mkdirSync(this.liveDir, { recursive: true })
    writeFileSync(file, JSON.stringify(this.config, null, 2) + '\n', 'utf8')
  }

  private mergeConfig(base: DmxBridgeConfig, partial: Partial<DmxBridgeConfig>): DmxBridgeConfig {
    let nextPort = partial.port ?? base.port
    const nextProtocol = partial.protocol ?? base.protocol
    // When toggling protocol without specifying a custom port, flip between standard Art-Net/sACN ports.
    if (partial.protocol !== undefined && partial.port === undefined) {
      if (nextProtocol === 'sacn' && base.port === ARTNET_PORT) nextPort = SACN_PORT
      if (nextProtocol === 'artnet' && base.port === SACN_PORT) nextPort = ARTNET_PORT
    }

    return validateDmxBridgeConfig({
      enabled: partial.enabled ?? base.enabled,
      protocol: nextProtocol,
      host: partial.host ?? base.host,
      port: nextPort,
      universeOffset: partial.universeOffset ?? base.universeOffset,
      laserSafetyChannels: partial.laserSafetyChannels ?? base.laserSafetyChannels,
    })
  }

  private ensureSocket(): Socket {
    if (this.socket) return this.socket
    const sock = createSocket('udp4')
    sock.on('error', (error) => {
      this.lastError = error.message
    })
    sock.unref()
    this.socket = sock
    return sock
  }

  private nextSequence(universe: number): number {
    const prev = this.sequences.get(universe) ?? 0
    // Art-Net uses 1..255 (0 disables sequence checking); sACN accepts 0..255.
    const next = prev >= 255 ? 1 : prev + 1
    this.sequences.set(universe, next)
    return next
  }

  private encodeUniverse(universeOneBased: number, dmx512: Uint8Array): Uint8Array {
    const seq = this.nextSequence(universeOneBased)
    if (this.config.protocol === 'sacn') {
      return encodeSacn(universeOneBased + this.config.universeOffset, seq, dmx512, this.cid, this.sourceName)
    }
    return encodeArtDmx(universeOneBased - 1 + this.config.universeOffset, seq, dmx512)
  }

  private transmitPacket(packet: Uint8Array): Promise<void> {
    if (this.customSender) {
      try {
        const res = this.customSender(packet, this.config.port, this.config.host)
        this.packetsSent += 1
        return Promise.resolve(res)
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        return Promise.resolve()
      }
    }

    const sock = this.ensureSocket()
    return new Promise((resolve) => {
      sock.send(packet, this.config.port, this.config.host, (error) => {
        if (error) {
          this.lastError = error.message
        } else {
          this.packetsSent += 1
          this.lastError = null
        }
        resolve()
      })
    })
  }

  private buildBlankUniverses(): Map<number, Uint8Array> {
    const targets = new Set<number>(this.activeUniverses)
    for (const safety of this.config.laserSafetyChannels) {
      targets.add(safety.universe)
    }
    if (targets.size === 0) targets.add(1)

    const blanks = new Map<number, Uint8Array>()
    for (const universe of targets) {
      blanks.set(universe, new Uint8Array(DMX_UNIVERSE_CHANNELS))
    }
    for (const safety of this.config.laserSafetyChannels) {
      const buf = blanks.get(safety.universe)
      if (buf) buf[safety.channel - 1] = safety.offValue
    }
    return blanks
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }

  private armWatchdog(): void {
    this.clearWatchdog()
    if (!this.config.enabled || this.closed) return
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null
      if (!this.config.enabled || this.closed) return
      this.watchdogTripped = true
      this.watchdogTrips += 1
      this.blackoutActive = true
      void this.transmitBlankFrames()
    }, this.watchdogMs)
    this.watchdogTimer.unref()
  }

  private async transmitBlankFrames(): Promise<number> {
    const blanks = this.buildBlankUniverses()
    const sends: Promise<void>[] = []
    for (const [universe, dmx] of [...blanks.entries()].toSorted((a, b) => a[0] - b[0])) {
      sends.push(this.transmitPacket(this.encodeUniverse(universe, dmx)))
    }
    await Promise.all(sends)
    return sends.length
  }

  /** Returns a snapshot of current config, telemetry counters, and safety state. */
  getStatus(): DmxBridgeStatus {
    return {
      config: cloneConfig(this.config),
      activeUniverses: [...this.activeUniverses].toSorted((a, b) => a - b),
      framesSent: this.framesSent,
      packetsSent: this.packetsSent,
      lastFrameAt: this.lastFrameAt,
      blackoutActive: this.blackoutActive,
      watchdogTripped: this.watchdogTripped,
      watchdogTrips: this.watchdogTrips,
      lastError: this.lastError,
      closed: this.closed,
    }
  }

  /** Validates, applies, and persists partial configuration changes. */
  updateConfig(partial: Partial<DmxBridgeConfig>): DmxBridgeStatus {
    if (this.closed) throw new Error('DMX bridge is closed.')
    const wasEnabled = this.config.enabled
    const next = this.mergeConfig(this.config, partial)

    // If transitioning from enabled -> disabled, transmit safe blanking frames before going quiet.
    if (wasEnabled && !next.enabled) {
      this.clearWatchdog()
      this.blackoutActive = true
      void this.transmitBlankFrames()
    }

    this.config = next
    for (const safety of next.laserSafetyChannels) {
      this.activeUniverses.add(safety.universe)
    }
    if (!next.enabled) {
      this.clearWatchdog()
    }
    this.persistConfig()
    return this.getStatus()
  }

  /**
   * Decodes a validated binary DMX frame batch and transmits Art-Net or sACN UDP packets
   * when enabled. Resets the 1.5 s safety watchdog timer on every received batch.
   */
  sendFrameBatch(bytes: Uint8Array): { sent: number; universes: number[] } {
    if (this.closed) throw new Error('DMX bridge is closed.')
    const universes = decodeFrameBatch(bytes)
    const ids = [...universes.keys()].toSorted((a, b) => a - b)
    for (const id of ids) this.activeUniverses.add(id)

    if (!this.config.enabled) {
      return { sent: 0, universes: ids }
    }

    for (const id of ids) {
      const dmx = universes.get(id)!
      void this.transmitPacket(this.encodeUniverse(id, dmx))
    }

    this.framesSent += 1
    this.lastFrameAt = Date.now()
    this.blackoutActive = false
    this.watchdogTripped = false
    this.armWatchdog()

    return { sent: ids.length, universes: ids }
  }

  /** Immediately transmits safe zeroed LEDs + laser safety `offValue` frames across all active universes. */
  async blackout(): Promise<number> {
    this.clearWatchdog()
    this.blackoutActive = true
    if (this.closed || !this.config.enabled) return 0
    return this.transmitBlankFrames()
  }

  /** Transmits final safety blanking frames (when enabled), stops watchdog, and closes the UDP socket. */
  async close(): Promise<void> {
    if (this.closed) return
    this.clearWatchdog()
    if (this.config.enabled) {
      this.blackoutActive = true
      await this.transmitBlankFrames()
    }
    this.closed = true
    const sock = this.socket
    this.socket = null
    if (sock) {
      await new Promise<void>((resolve) => {
        try {
          sock.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
  }
}
