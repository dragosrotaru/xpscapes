import { AudioAnalyzer, type AudioAnalysis } from './_domain/analysis.ts'

export const MIN_INPUT_GAIN = 0.25
export const MAX_INPUT_GAIN = 4.0
const ANALYSER_FFT_SIZE = 2048

export type AudioInputDevice = {
  deviceId: string
  label: string
}

export type AudioInputState = 'idle' | 'starting' | 'active' | 'reconnecting' | 'error'

export type AudioInputStatus = {
  state: AudioInputState
  deviceId: string
  deviceLabel: string
  devices: AudioInputDevice[]
  error: string
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

const EMPTY_ANALYSIS: AudioAnalysis = {
  rms: 0,
  energy: 0,
  rawRms: 0,
  peak: 0,
  clip: false,
  low: 0,
  bass: 0,
  mid: 0,
  high: 0,
  onset: 0,
  lowFlux: 0,
  kickHit: false,
  clapHit: false,
  hatHit: false,
}

/**
 * Live audio line/mic feed for VJ-Only mode.
 *
 * Audio graph:
 *   MediaStreamAudioSourceNode -> inputGain (0.25..4.0) -> AnalyserNode (fftSize=2048, smoothing=0)
 *                              -> zeroGain (0) -> ctx.destination
 *
 * The zero-gain sink keeps Chromium's audio graph pulling frames without EVER routing input audibly to speakers.
 */
export class AudioInput {
  private ctx: AudioContext | null = null
  private ownsCtx = false
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private inputGain: GainNode | null = null
  private analyser: AnalyserNode | null = null
  private zeroGain: GainNode | null = null
  private analyzer: AudioAnalyzer | null = null
  private freqBytes: Uint8Array<ArrayBuffer> = new Uint8Array(ANALYSER_FFT_SIZE / 2)
  private timeDomain: Float32Array<ArrayBuffer> = new Float32Array(ANALYSER_FFT_SIZE)

  private gain = 1.0
  private sensitivity = 0.5
  private wantedActive = false
  private selectedDeviceId = ''
  private activeLabel = ''
  private state: AudioInputState = 'idle'
  private error = ''
  private devices: AudioInputDevice[] = []
  private reconnecting = false

  private readonly statusListeners = new Set<(status: AudioInputStatus) => void>()
  private readonly handleDeviceChange = (): void => {
    void this.onDeviceChange()
  }

  constructor(private readonly sharedCtx?: () => AudioContext | null) {
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', this.handleDeviceChange)
    }
  }

  get active(): boolean {
    return this.state === 'active'
  }

  getStatus(): AudioInputStatus {
    return {
      state: this.state,
      deviceId: this.selectedDeviceId,
      deviceLabel: this.activeLabel,
      devices: this.devices,
      error: this.error,
    }
  }

  onStatus(listener: (status: AudioInputStatus) => void): () => void {
    this.statusListeners.add(listener)
    listener(this.getStatus())
    return () => this.statusListeners.delete(listener)
  }

  getGain(): number {
    return this.gain
  }

  setGain(value: number): void {
    this.gain = clamp(value, MIN_INPUT_GAIN, MAX_INPUT_GAIN)
    if (this.inputGain && this.ctx) {
      this.inputGain.gain.setTargetAtTime(this.gain, this.ctx.currentTime, 0.015)
    }
  }

  getSensitivity(): number {
    return this.sensitivity
  }

  setSensitivity(value: number): void {
    this.sensitivity = clamp(value, 0, 1)
    this.analyzer?.setSensitivity(this.sensitivity)
  }

  async listDevices(): Promise<AudioInputDevice[]> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      this.devices = []
      this.emitStatus()
      return []
    }
    try {
      const raw = await navigator.mediaDevices.enumerateDevices()
      let index = 1
      this.devices = raw
        .filter((d) => d.kind === 'audioinput')
        .map((d) => ({
          deviceId: d.deviceId,
          label: d.label.trim() || `Audio Input ${index++}`,
        }))
    } catch {
      this.devices = []
    }
    this.emitStatus()
    return this.devices
  }

  /**
   * Opens the requested audio input (or default system input when `deviceId` is empty) and builds the silent
   * analysis graph. Uses `channelCount: { ideal: 2 }` (never `exact`) so multi-channel mixers like the
   * Zoom LiveTrak L-12 work on Windows WDM/WASAPI as well as macOS CoreAudio.
   */
  async start(deviceId = this.selectedDeviceId): Promise<boolean> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      this.state = 'error'
      this.error = 'Audio input is unavailable in this browser context. Open over localhost or HTTPS.'
      this.emitStatus()
      return false
    }

    this.wantedActive = true
    this.selectedDeviceId = deviceId
    this.state = 'starting'
    this.error = ''
    this.teardownGraph()
    this.emitStatus()

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      ...(deviceId ? { deviceId: { ideal: deviceId } } : {}),
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false })
      if (!this.wantedActive) {
        for (const track of stream.getTracks()) track.stop()
        return false
      }
      const external = this.sharedCtx?.() ?? null
      const ctx = external ?? this.ctx ?? new AudioContext({ latencyHint: 'interactive' })
      this.ownsCtx = !external
      this.ctx = ctx
      if (ctx.state === 'suspended') await ctx.resume()

      const source = ctx.createMediaStreamSource(stream)
      const inputGain = ctx.createGain()
      inputGain.gain.value = this.gain

      const analyser = ctx.createAnalyser()
      analyser.fftSize = ANALYSER_FFT_SIZE
      analyser.smoothingTimeConstant = 0.0

      // Strictly muted sink: keeps Web Audio pulling analyser frames with zero audible speaker output.
      const zeroGain = ctx.createGain()
      zeroGain.gain.value = 0

      source.connect(inputGain)
      inputGain.connect(analyser)
      analyser.connect(zeroGain)
      zeroGain.connect(ctx.destination)

      this.stream = stream
      this.source = source
      this.inputGain = inputGain
      this.analyser = analyser
      this.zeroGain = zeroGain
      this.freqBytes = new Uint8Array(analyser.frequencyBinCount)
      this.timeDomain = new Float32Array(analyser.fftSize)
      this.analyzer = new AudioAnalyzer({
        sampleRate: ctx.sampleRate,
        fftSize: analyser.fftSize,
        sensitivity: this.sensitivity,
      })

      const track = stream.getAudioTracks()[0]
      this.activeLabel = track?.label || 'Live Audio Input'
      const trackSettings = track?.getSettings?.()
      if (!this.selectedDeviceId && trackSettings?.deviceId) {
        this.selectedDeviceId = trackSettings.deviceId
      }
      if (track) {
        track.addEventListener(
          'ended',
          () => {
            if (!this.wantedActive || this.stream !== stream) return
            this.teardownGraph()
            this.state = 'reconnecting'
            this.error = 'Audio interface disconnected. Waiting for USB reconnect…'
            this.emitStatus()
          },
          { once: true },
        )
      }

      this.state = 'active'
      this.error = ''
      // Refresh device list now that permission has unlocked real device labels.
      await this.listDevices()
      return true
    } catch (err) {
      this.teardownGraph()
      this.wantedActive = false
      this.state = 'error'
      this.error = err instanceof Error ? err.message : String(err)
      this.emitStatus()
      return false
    }
  }

  stop(): void {
    this.wantedActive = false
    this.teardownGraph()
    this.state = 'idle'
    this.error = ''
    this.activeLabel = ''
    this.emitStatus()
  }

  sample(nowMs = performance.now()): AudioAnalysis {
    if (this.state !== 'active' || !this.analyser || !this.analyzer) return EMPTY_ANALYSIS
    this.analyser.getByteFrequencyData(this.freqBytes)
    this.analyser.getFloatTimeDomainData(this.timeDomain)
    return this.analyzer.analyzeBytes(this.freqBytes, this.timeDomain, nowMs)
  }

  dispose(): void {
    this.stop()
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
      navigator.mediaDevices.removeEventListener('devicechange', this.handleDeviceChange)
    }
    if (this.ownsCtx && this.ctx) {
      void this.ctx.close().catch(() => {})
      this.ctx = null
      this.ownsCtx = false
    }
    this.statusListeners.clear()
  }

  private teardownGraph(): void {
    try {
      this.source?.disconnect()
      this.inputGain?.disconnect()
      this.analyser?.disconnect()
      this.zeroGain?.disconnect()
    } catch {
      // Ignore disconnect errors when context or stream already closed.
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop()
    }
    this.stream = null
    this.source = null
    this.inputGain = null
    this.analyser = null
    this.zeroGain = null
    this.analyzer?.reset()
  }

  private async onDeviceChange(): Promise<void> {
    const devices = await this.listDevices()
    if (!this.wantedActive || this.reconnecting) return

    const activeTrack = this.stream?.getAudioTracks()[0]
    const needsReconnect = this.state === 'reconnecting' || !activeTrack || activeTrack.readyState === 'ended'
    if (!needsReconnect) return

    const preferredPresent =
      !this.selectedDeviceId || devices.some((device) => device.deviceId === this.selectedDeviceId)
    if (!preferredPresent && devices.length === 0) return

    this.reconnecting = true
    try {
      await this.start(preferredPresent ? this.selectedDeviceId : '')
    } finally {
      this.reconnecting = false
    }
  }

  private emitStatus(): void {
    const status = this.getStatus()
    for (const listener of this.statusListeners) listener(status)
  }
}
