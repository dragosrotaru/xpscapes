import type { Patch } from './patch.ts'
import type { Note } from '../../scape-core/src/modules/scape/_domain/plugins.ts'

type Hit = { end: number; stop: (time: number) => void }

export class Synth {
  private hits: Hit[] = []
  stop(time: number) {
    for (const hit of this.hits) hit.stop(time)
    this.hits = []
  }

  play(
    ctx: BaseAudioContext,
    out: AudioNode,
    time: number,
    note: Note,
    patch: Patch,
    sample: (name: string) => AudioBuffer | undefined,
  ) {
    const { attack, decay, sustain, release } = patch.env
    const hold = Math.min(30, note.gate * note.stepSeconds)
    if (!Number.isFinite(hold + note.midi)) return
    const end = time + hold + Math.max(0.005, release)
    const nodes: AudioScheduledSourceNode[] = []
    const input = ctx.createGain()
    const pitches = (note.chord.length ? note.chord : [0]).slice(0, 8)
    const count = patch.sources.reduce((sum, s) => sum + (s.kind === 'osc' ? s.voices : 1), 0)
    input.gain.value = (note.accent ? 0.32 : 0.22) / Math.sqrt(count * pitches.length)
    function oscillator(hz: number) {
      const osc = ctx.createOscillator()
      osc.frequency.value = Math.min(ctx.sampleRate / 2, hz)
      nodes.push(osc)
      osc.start(time)
      osc.stop(end)
      return osc
    }
    function modulate(param: AudioParam, rate: number, amount: number) {
      const depth = ctx.createGain()
      depth.gain.value = amount
      oscillator(rate).connect(depth).connect(param)
    }
    let tail: AudioNode = input
    for (const effect of patch.effects) {
      if (effect.kind === 'filter') {
        const filter = ctx.createBiquadFilter()
        filter.type = effect.type
        filter.frequency.value = effect.cutoff
        filter.Q.value = effect.res * 12
        if (effect.depth) modulate(filter.detune, effect.rate, effect.depth * 1200)
        tail = tail.connect(filter)
      } else if (effect.kind === 'pan') {
        const panner = ctx.createStereoPanner()
        panner.pan.value = effect.position
        const width = effect.depth * (1 - Math.abs(effect.position))
        if (width) modulate(panner.pan, effect.rate, width)
        tail = tail.connect(panner)
      } else if (effect.kind === 'drive') {
        const drive = ctx.createWaveShaper()
        drive.curve = Float32Array.from({ length: 1025 }, (_, i) => Math.tanh((i / 512 - 1) * (1 + effect.amount * 12)))
        tail = tail.connect(drive)
      } else if (effect.kind === 'chorus') {
        const delay = ctx.createDelay(0.05)
        delay.delayTime.value = 0.015
        modulate(delay.delayTime, effect.rate, 0.004 * effect.depth)
        const mix = ctx.createGain()
        mix.gain.value = 0.5
        tail.connect(delay).connect(mix)
        tail.connect(mix)
        tail = mix
      } else {
        const amp = ctx.createGain()
        amp.gain.value = 1 - effect.depth / 2
        modulate(amp.gain, effect.rate, effect.depth / 2)
        tail = tail.connect(amp)
      }
    }
    // End the current envelope segment at the gate, even for a short note.
    const envelope = ctx.createGain()
    const gain = envelope.gain
    const rise = Math.max(0.003, attack)
    const fall = Math.max(0.003, decay)
    gain.setValueAtTime(0, time)
    gain.linearRampToValueAtTime(Math.min(1, hold / rise), time + Math.min(hold, rise))
    if (hold > rise)
      gain.linearRampToValueAtTime(
        1 - (1 - sustain) * Math.min(1, (hold - rise) / fall),
        time + Math.min(hold, rise + fall),
      )
    if (hold > rise + fall) gain.setValueAtTime(sustain, time + hold)
    gain.linearRampToValueAtTime(0, end)
    const master = ctx.createGain()
    tail.connect(envelope).connect(master).connect(out)
    let grains = 256
    for (const source of patch.sources) {
      if (source.kind === 'grain') {
        const buffer = sample(source.sound)
        if (!buffer) continue
        for (let start = time; start < end && grains > 0; start += 1 / source.density) {
          for (const pitch of pitches) {
            if (grains-- <= 0) break
            const grain = ctx.createBufferSource()
            grain.buffer = buffer
            const rate = Math.min(8, Math.max(0.125, 2 ** ((note.midi + pitch - 60) / 12)))
            grain.playbackRate.value = rate
            const length = Math.min(source.size, buffer.duration / rate, end - start)
            const position = Math.max(0, Math.min(1, source.position + (Math.random() - 0.5) * source.spread))
            const window = ctx.createGain()
            window.gain.setValueAtTime(0, start)
            window.gain.linearRampToValueAtTime(1 / Math.max(1, (length * source.density) / 2), start + length / 2)
            window.gain.linearRampToValueAtTime(0, start + length)
            grain.connect(window).connect(input)
            grain.start(start, position * Math.max(0, buffer.duration - length * rate))
            grain.stop(start + length)
            nodes.push(grain)
          }
        }
        continue
      }
      const level = ctx.createGain()
      level.gain.value = source.level
      level.connect(input)
      const table =
        source.wave === 'table'
          ? ctx.createPeriodicWave(new Float32Array(source.levels.length + 1), new Float32Array([0, ...source.levels]))
          : undefined
      for (const pitch of pitches) {
        const hz = Math.min(20000, 440 * 2 ** ((note.midi + pitch + source.pitch - 69) / 12))
        for (let i = 0; i < source.voices; i++) {
          const osc = oscillator(hz)
          if (table) osc.setPeriodicWave(table)
          else if (source.wave !== 'table') osc.type = source.wave === 'saw' ? 'sawtooth' : source.wave
          osc.detune.value = source.voices === 1 ? 0 : source.detune * 100 * ((2 * i) / (source.voices - 1) - 1)
          if (source.fm) modulate(osc.frequency, hz * source.ratio, hz * source.fm)
          osc.connect(level)
        }
      }
    }
    this.hits = this.hits.filter((hit) => hit.end > time)
    if (this.hits.length >= 16) this.hits.shift()!.stop(time)
    this.hits.push({
      end,
      stop(at) {
        master.gain.setValueAtTime(1, at)
        master.gain.linearRampToValueAtTime(0, at + 0.008)
        for (const node of nodes) node.stop(Math.min(end, at + 0.008))
      },
    })
  }
}
