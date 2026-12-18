import { decodeMidiPacket, type MidiPacket } from '../_domain/map.ts'

export type MidiStatus = 'unavailable' | 'disconnected' | 'ready' | 'denied' | 'error'

export type MidiPortInfo = {
  id: string
  name: string
  manufacturer: string
  state: string
  type: 'input' | 'output'
}

export type MidiSnapshot = {
  status: MidiStatus
  inputs: MidiPortInfo[]
  outputs: MidiPortInfo[]
  error: string
}

type PacketListener = (packet: MidiPacket, deviceName: string) => void
type StateListener = (snapshot: MidiSnapshot) => void

/**
 * Web MIDI manager (`navigator.requestMIDIAccess({ sysex: false })`) with USB hot-plug recovery,
 * optional LED pad feedback, and graceful degradation when Web MIDI is unavailable.
 */
export class MidiService {
  private access: MIDIAccess | null = null
  private status: MidiStatus = MidiService.isSupported() ? 'disconnected' : 'unavailable'
  private error = ''
  private inputs: MidiPortInfo[] = []
  private outputs: MidiPortInfo[] = []
  private readonly boundInputs = new Map<MIDIInput, EventListener>()
  private readonly ledCache = new Map<string, number>()
  private readonly handleStateChange = (): void => this.syncPorts()

  private readonly packetListeners = new Set<PacketListener>()
  private readonly stateListeners = new Set<StateListener>()

  static isSupported(): boolean {
    return typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function'
  }

  getSnapshot(): MidiSnapshot {
    return {
      status: this.status,
      inputs: this.inputs,
      outputs: this.outputs,
      error: this.error,
    }
  }

  onPacket(listener: PacketListener): () => void {
    this.packetListeners.add(listener)
    return () => this.packetListeners.delete(listener)
  }

  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener)
    listener(this.getSnapshot())
    return () => this.stateListeners.delete(listener)
  }

  async connect(): Promise<boolean> {
    if (!MidiService.isSupported()) {
      this.status = 'unavailable'
      this.error = 'Web MIDI is not supported in this browser. Use Google Chrome.'
      this.emitState()
      return false
    }
    if (this.access) {
      this.syncPorts()
      return true
    }
    try {
      const access = await navigator.requestMIDIAccess({ sysex: false })
      this.access = access
      this.status = 'ready'
      this.error = ''
      access.addEventListener('statechange', this.handleStateChange)
      this.syncPorts()
      return true
    } catch (err) {
      const name = err instanceof Error ? err.name : ''
      this.status = name === 'SecurityError' || name === 'NotAllowedError' ? 'denied' : 'error'
      this.error = err instanceof Error ? err.message : String(err)
      this.emitState()
      return false
    }
  }

  /**
   * Sends optional LED pad feedback (Note On velocity 0..127) to connected MIDI outputs.
   * Deduplicates unchanged values so USB MIDI buses are never flooded.
   */
  sendLedFeedback(channel: number, note: number, velocity: number, deviceName?: string): void {
    if (!this.access) return
    const ch = Math.max(1, Math.min(16, Math.round(channel)))
    const num = Math.max(0, Math.min(127, Math.round(note)))
    const vel = Math.max(0, Math.min(127, Math.round(velocity)))
    const status = 0x90 | ((ch - 1) & 0x0f)

    for (const output of this.access.outputs.values()) {
      if (output.state !== 'connected') continue
      const outName = (output.name ?? '').trim()
      if (deviceName && outName !== deviceName) continue
      const cacheKey = `${output.id}:${ch}:${num}`
      if (this.ledCache.get(cacheKey) === vel) continue
      this.ledCache.set(cacheKey, vel)
      try {
        output.send([status, num, vel])
      } catch {
        // Ignore transient write errors during USB hot-unplug.
      }
    }
  }

  clearLedCache(): void {
    this.ledCache.clear()
  }

  dispose(): void {
    for (const [input, listener] of this.boundInputs) input.removeEventListener('midimessage', listener)
    this.boundInputs.clear()
    if (this.access) {
      this.access.removeEventListener('statechange', this.handleStateChange)
      this.access = null
    }
    this.ledCache.clear()
    this.packetListeners.clear()
    this.stateListeners.clear()
  }

  private syncPorts(): void {
    if (!this.access) return

    const liveInputs = new Set<MIDIInput>()
    const inputList: MidiPortInfo[] = []
    for (const input of this.access.inputs.values()) {
      const name = (input.name ?? 'MIDI Input').trim() || 'MIDI Input'
      if (input.state === 'connected') {
        liveInputs.add(input)
        if (!this.boundInputs.has(input)) {
          const listener: EventListener = (rawEvent: Event) => {
            const event = rawEvent as MIDIMessageEvent
            if (!event.data) return
            const packet = decodeMidiPacket(event.data)
            if (!packet) return
            for (const packetListener of this.packetListeners) packetListener(packet, name)
          }
          input.addEventListener('midimessage', listener)
          this.boundInputs.set(input, listener)
        }
        inputList.push({
          id: input.id,
          name,
          manufacturer: (input.manufacturer ?? '').trim(),
          state: input.state,
          type: 'input',
        })
      }
    }
    // Detach unplugged USB MIDI ports so re-plugging re-binds cleanly.
    for (const [old, listener] of this.boundInputs) {
      if (!liveInputs.has(old)) {
        old.removeEventListener('midimessage', listener)
        this.boundInputs.delete(old)
      }
    }

    const outputList: MidiPortInfo[] = []
    for (const output of this.access.outputs.values()) {
      if (output.state !== 'connected') continue
      outputList.push({
        id: output.id,
        name: (output.name ?? 'MIDI Output').trim() || 'MIDI Output',
        manufacturer: (output.manufacturer ?? '').trim(),
        state: output.state,
        type: 'output',
      })
    }

    this.inputs = inputList
    this.outputs = outputList
    this.ledCache.clear()
    this.emitState()
  }

  private emitState(): void {
    const snapshot = this.getSnapshot()
    for (const listener of this.stateListeners) listener(snapshot)
  }
}
