export function music() {
  const ctx = new AudioContext(),
    out = ctx.createGain(),
    limit = ctx.createDynamicsCompressor(),
    verb = ctx.createConvolver()
  out.connect(limit).connect(ctx.destination)
  verb.connect(out)
  const impulse = ctx.createBuffer(2, ctx.sampleRate * 4, ctx.sampleRate)
  for (let ch = 0; ch < 2; ch++) {
    const a = impulse.getChannelData(ch)
    for (let i = 0; i < a.length; i++) a[i] = (Math.random() * 2 - 1) * (1 - i / a.length) ** 4
  }
  verb.buffer = impulse
  let mood = 'gate',
    beat = 0,
    next = ctx.currentTime,
    near = ''
  function tone(f, t, len, level, wave = 'sine', attack = 0.012, drop = 1) {
    const osc = ctx.createOscillator(),
      gain = ctx.createGain()
    osc.type = wave
    osc.frequency.setValueAtTime(f, t)
    osc.frequency.exponentialRampToValueAtTime(f * drop, t + len * 0.63)
    gain.gain.setValueAtTime(0, t)
    gain.gain.linearRampToValueAtTime(level, t + attack)
    gain.gain.exponentialRampToValueAtTime(0.0001, t + len)
    osc.connect(gain)
    gain.connect(verb)
    gain.connect(out)
    osc.start(t)
    osc.stop(t + len)
  }
  function bell(f, t, v) {
    ;[1, 2.01, 2.73, 4.14, 5.43, 8.1].forEach((k, i) => tone(f * k, t, 6 / (1 + i * 0.5), v / (i + 1)))
  }
  function pulse(t) {
    const dark = mood === 'feast' || mood === 'throne',
      dawn = mood === 'dawn'
    const line = dawn ? [0, 5, 7, 0] : [0, -2, -4, -5, 0, 3, 1, -5]
    const bar = Math.floor(beat / 8) % line.length,
      root = 73.416 * 2 ** (line[bar] / 12)
    if (beat % 8 === 0) {
      tone(root / 2, t, 7, 0.32, 'sine', 0.48)
      for (const n of [0, 7, 12, dawn ? 16 : 15, 19]) {
        const f = root * 2 ** (n / 12)
        tone(f, t, 6, 0.059, 'triangle', 0.85)
        tone(f * 2.006, t, 6, 0.036, 'sine', 1.4)
        tone(f * 1.994, t, 6, 0.031, 'sine', 1.1)
      }
      if (bar % 2 === 0) bell(146.83, t, 0.071)
    }
    if (dark && beat % 2 === 0) {
      tone(113, t, 0.68, 0.41, 'sine', 0.009, 0.31)
      tone(250, t, 0.16, 0.045, 'triangle', 0.003, 0.27)
    }
    if (beat % 2 === 0 || dark || near === 'archive') {
      const f = root * 2 ** ([12, 19, 24, 27, 19, 24, 31, 19][beat % 8] / 12)
      tone(f, t, 1.6, near === 'kitchen' ? 0.09 : 0.039, 'triangle')
      if (near === 'belfry' && beat % 4 === 0) bell(f, t, 0.08)
    }
    beat++
  }
  setInterval(() => {
    next = Math.max(ctx.currentTime, next)
    while (next < ctx.currentTime + 0.12) {
      pulse(next)
      next += ['feast', 'throne'].includes(mood) ? 0.32 : 0.54
    }
  }, 60)
  return {
    level(muted) {
      ctx.resume()
      out.gain.setTargetAtTime(muted ? 0 : 0.78, ctx.currentTime, 0.04)
    },
    change(art) {
      if (art !== mood) {
        mood = art
        near = ''
        beat = 0
        bell(art === 'dawn' ? 293.66 : art === 'hall' ? 110 : 73.42, ctx.currentTime, 0.14)
      }
    },
    step(id) {
      near = id
      tone(103, ctx.currentTime, 0.21, 0.14, 'triangle', 0.014, 0.37)
    },
  }
}
