import { createSocket, type Socket } from 'node:dgram'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ARTNET_PACKET_BYTES, ARTNET_PORT, SACN_PACKET_BYTES, SACN_PORT, encodeFrameBatch } from '@xpscapes/plugins/dmx'
import { DmxBridge, isAllowedDmxHost } from './bridge.ts'

const tempDirs: string[] = []
const activeSockets: Socket[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xpscapes-dmx-bridge-'))
  tempDirs.push(dir)
  return dir
}

async function bindLoopbackReceiver(): Promise<{
  socket: Socket
  port: number
  received: Uint8Array[]
} | null> {
  const socket = createSocket('udp4')
  const received: Uint8Array[] = []
  socket.on('message', (msg) => {
    received.push(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength).slice())
  })

  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.bind(0, '127.0.0.1', () => {
        socket.off('error', reject)
        resolve()
      })
    })
  } catch (error) {
    socket.close()
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') return null
    throw error
  }

  const address = socket.address()
  // Probe a 1-byte loopback send to detect sandboxes that allow bind() but deny udp4 send() with EPERM.
  const probe = createSocket('udp4')
  try {
    await new Promise<void>((resolve, reject) => {
      probe.send(new Uint8Array([0]), address.port, '127.0.0.1', (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  } catch (error) {
    probe.close()
    socket.close()
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') return null
    throw error
  }
  probe.close()
  await waitForCount(received, 1, 200)
  received.length = 0

  activeSockets.push(socket)
  return { socket, port: address.port, received }
}

async function waitForCount(list: readonly unknown[], expected: number, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (list.length < expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

afterEach(() => {
  while (activeSockets.length > 0) {
    const sock = activeSockets.pop()!
    try {
      sock.close()
    } catch {
      // ignore already closed socket
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('DmxBridge host/config validation & persistence', () => {
  it('restricts hosts to loopback and RFC1918 private LAN IPv4 addresses', () => {
    expect(isAllowedDmxHost('127.0.0.1')).toBe(true)
    expect(isAllowedDmxHost('127.0.1.5')).toBe(true)
    expect(isAllowedDmxHost('10.0.0.42')).toBe(true)
    expect(isAllowedDmxHost('172.16.4.10')).toBe(true)
    expect(isAllowedDmxHost('172.31.255.1')).toBe(true)
    expect(isAllowedDmxHost('192.168.1.50')).toBe(true)

    expect(isAllowedDmxHost('8.8.8.8')).toBe(false)
    expect(isAllowedDmxHost('1.1.1.1')).toBe(false)
    expect(isAllowedDmxHost('172.32.0.1')).toBe(false)
    expect(isAllowedDmxHost('192.168.1.255')).toBe(false)
    expect(isAllowedDmxHost('255.255.255.255')).toBe(false)
    expect(isAllowedDmxHost('0.0.0.0')).toBe(false)
    expect(isAllowedDmxHost('224.0.0.1')).toBe(false)
    expect(isAllowedDmxHost('localhost')).toBe(false)
    expect(isAllowedDmxHost('127.0.0.01')).toBe(false)
    expect(isAllowedDmxHost('::1')).toBe(false)
  })

  it('persists validated config to dmx.json and rejects bad hosts, ports, and protocols', async () => {
    const liveDir = makeTempDir()
    const bridge = new DmxBridge({ liveDir, sendPacket: () => {} })

    expect(bridge.getStatus().config.port).toBe(ARTNET_PORT)
    expect(bridge.getStatus().config.enabled).toBe(false)

    // Switching protocol without explicit port updates default port Art-Net -> sACN
    bridge.updateConfig({ protocol: 'sacn', host: '192.168.1.25', enabled: true })
    expect(bridge.getStatus().config.port).toBe(SACN_PORT)

    const disk = JSON.parse(readFileSync(join(liveDir, 'dmx.json'), 'utf8')) as {
      protocol: string
      host: string
      port: number
      enabled: boolean
    }
    expect(disk.protocol).toBe('sacn')
    expect(disk.host).toBe('192.168.1.25')
    expect(disk.port).toBe(SACN_PORT)

    expect(() => bridge.updateConfig({ host: '8.8.8.8' })).toThrow(/host/i)
    expect(() => bridge.updateConfig({ port: 0 })).toThrow(/port/i)
    expect(() => bridge.updateConfig({ port: 70000 })).toThrow(/port/i)
    expect(() => bridge.updateConfig({ universeOffset: -1 })).toThrow(/universeOffset/i)

    // Reloading a second bridge from the same liveDir restores persisted config
    const reloaded = new DmxBridge({ liveDir, sendPacket: () => {} })
    expect(reloaded.getStatus().config.host).toBe('192.168.1.25')
    expect(reloaded.getStatus().config.protocol).toBe('sacn')

    await bridge.close()
    await reloaded.close()
  })
})

describe('DmxBridge packet transmission & watchdog safety', () => {
  it('transmits 2-universe Art-Net & sACN frames and triggers watchdog laser-blanking after timeout', async () => {
    const sent: Uint8Array[] = []
    const bridge = new DmxBridge({
      watchdogMs: 60,
      config: {
        enabled: true,
        protocol: 'artnet',
        host: '127.0.0.1',
        port: ARTNET_PORT,
        laserSafetyChannels: [{ universe: 2, channel: 1, offValue: 23 }],
      },
      sendPacket: (pkt) => {
        sent.push(pkt.slice())
      },
    })

    const u1 = new Uint8Array(512)
    u1[0] = 255
    u1[484] = 200
    const u2 = new Uint8Array(512)
    u2[0] = 128 // armed laser activeVal
    u2[1] = 40 // pattern
    u2[2] = 64 // color

    bridge.sendFrameBatch(
      encodeFrameBatch(
        new Map([
          [1, u1],
          [2, u2],
        ]),
      ),
    )

    expect(sent).toHaveLength(2)
    expect(sent[0]!.byteLength).toBe(ARTNET_PACKET_BYTES)
    expect(sent[1]!.byteLength).toBe(ARTNET_PACKET_BYTES)
    expect(sent[0]![14]).toBe(0) // Art-Net universe 0 (1-based Univ 1)
    expect(sent[0]![18]).toBe(255)
    expect(sent[1]![14]).toBe(1) // Art-Net universe 1 (1-based Univ 2)
    expect(sent[1]![18]).toBe(128)

    // Wait for watchdog timeout (60 ms) to transmit safe blanking frames across Univ 1 & Univ 2
    await waitForCount(sent, 4, 1000)
    expect(sent).toHaveLength(4)
    expect(bridge.getStatus().watchdogTripped).toBe(true)
    expect(bridge.getStatus().watchdogTrips).toBe(1)

    const blankU1 = sent[2]!
    const blankU2 = sent[3]!
    expect(blankU1[18]).toBe(0)
    expect(blankU1[18 + 484]).toBe(0)
    // Laser safety channel 1 on Universe 2 explicitly set to offValue (23), pattern/color zeroed
    expect(blankU2[18]).toBe(23)
    expect(blankU2[19]).toBe(0)
    expect(blankU2[20]).toBe(0)

    // Switch to sACN and verify 638-byte packets across 2 universes
    bridge.updateConfig({ protocol: 'sacn' })
    bridge.sendFrameBatch(
      encodeFrameBatch(
        new Map([
          [1, u1],
          [2, u2],
        ]),
      ),
    )
    expect(sent).toHaveLength(6)
    expect(sent[4]!.byteLength).toBe(SACN_PACKET_BYTES)
    expect(sent[5]!.byteLength).toBe(SACN_PACKET_BYTES)
    expect(new DataView(sent[4]!.buffer).getUint16(113, false)).toBe(1)
    expect(new DataView(sent[5]!.buffer).getUint16(113, false)).toBe(2)

    // Closing transmits final blackout packets
    await bridge.close()
    expect(sent.length).toBeGreaterThanOrEqual(8)
    expect(sent[sent.length - 1]![126]).toBe(23)
  })

  it('transmits immediate safe blackout on blackout() and when disabling bridge', async () => {
    const sent: Uint8Array[] = []
    const bridge = new DmxBridge({
      watchdogMs: 5000,
      config: {
        enabled: true,
        protocol: 'artnet',
        host: '127.0.0.1',
        port: ARTNET_PORT,
        laserSafetyChannels: [{ universe: 2, channel: 1, offValue: 31 }],
      },
      sendPacket: (pkt) => {
        sent.push(pkt.slice())
      },
    })

    const u1 = new Uint8Array(512).fill(200)
    const u2 = new Uint8Array(512).fill(150)
    bridge.sendFrameBatch(
      encodeFrameBatch(
        new Map([
          [1, u1],
          [2, u2],
        ]),
      ),
    )
    expect(sent).toHaveLength(2)

    const count = await bridge.blackout()
    expect(count).toBe(2)
    expect(bridge.getStatus().blackoutActive).toBe(true)
    expect(sent).toHaveLength(4)
    expect(sent[2]![18]).toBe(0)
    expect(sent[3]![18]).toBe(31)
    expect(sent[3]![19]).toBe(0)

    // Re-send live frame then disable via updateConfig -> auto-transmits safe blanking
    bridge.sendFrameBatch(
      encodeFrameBatch(
        new Map([
          [1, u1],
          [2, u2],
        ]),
      ),
    )
    expect(sent).toHaveLength(6)
    bridge.updateConfig({ enabled: false })
    expect(sent).toHaveLength(8)
    expect(sent[7]![18]).toBe(31)

    // While disabled, sendFrameBatch decodes & tracks universes but transmits 0 packets
    const res = bridge.sendFrameBatch(encodeFrameBatch(new Map([[1, u1]])))
    expect(res).toEqual({ sent: 0, universes: [1] })
    expect(sent).toHaveLength(8)

    await bridge.close()
  })

  it('delivers real loopback UDP Art-Net (530B), sACN (638B), and watchdog laser-blanking over 127.0.0.1', async () => {
    const receiver = await bindLoopbackReceiver()
    if (!receiver) {
      // Sandbox environment forbids local UDP socket bind (EPERM/EACCES); pure transport test above verifies logic.
      return
    }

    const bridge = new DmxBridge({
      watchdogMs: 80,
      config: {
        enabled: true,
        protocol: 'artnet',
        host: '127.0.0.1',
        port: receiver.port,
        laserSafetyChannels: [{ universe: 2, channel: 1, offValue: 19 }],
      },
    })

    const u1 = new Uint8Array(512)
    u1[0] = 255
    u1[1] = 180
    const u2 = new Uint8Array(512)
    u2[0] = 128
    u2[1] = 60
    u2[2] = 96

    // 1. Send 2 universes over Art-Net UDP
    bridge.sendFrameBatch(
      encodeFrameBatch(
        new Map([
          [1, u1],
          [2, u2],
        ]),
      ),
    )
    await waitForCount(receiver.received, 2)
    expect(receiver.received.length).toBeGreaterThanOrEqual(2)
    const artPkts = receiver.received.slice(0, 2)
    expect(artPkts.every((p) => p.byteLength === ARTNET_PACKET_BYTES)).toBe(true)
    const artByUniv = new Map(artPkts.map((p) => [p[14]!, p]))
    expect(artByUniv.get(0)?.[18]).toBe(255)
    expect(artByUniv.get(1)?.[18]).toBe(128)

    // 2. Wait for watchdog auto-blanking over real UDP
    await waitForCount(receiver.received, 4)
    expect(receiver.received.length).toBeGreaterThanOrEqual(4)
    const blankPkts = receiver.received.slice(2, 4)
    const blankByUniv = new Map(blankPkts.map((p) => [p[14]!, p]))
    expect(blankByUniv.get(0)?.[18]).toBe(0)
    expect(blankByUniv.get(1)?.[18]).toBe(19)
    expect(blankByUniv.get(1)?.[19]).toBe(0)
    expect(blankByUniv.get(1)?.[20]).toBe(0)

    // 3. Switch to sACN and verify 638-byte packets across 2 universes over real UDP
    bridge.updateConfig({ protocol: 'sacn', port: receiver.port })
    bridge.sendFrameBatch(
      encodeFrameBatch(
        new Map([
          [1, u1],
          [2, u2],
        ]),
      ),
    )
    await waitForCount(receiver.received, 6)
    const sacnPkts = receiver.received.slice(4, 6)
    expect(sacnPkts.every((p) => p.byteLength === SACN_PACKET_BYTES)).toBe(true)
    const sacnUniverses = sacnPkts.map((p) => new DataView(p.buffer).getUint16(113, false)).toSorted((a, b) => a - b)
    expect(sacnUniverses).toEqual([1, 2])

    await bridge.close()
  })
})
