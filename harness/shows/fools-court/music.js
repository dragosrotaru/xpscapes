// The bass, offbeat chords, percussion and the three soloists share an audio clock.
export function orchestra() {
  let ctx,
    bus,
    echo,
    drum,
    clock,
    beat = 0,
    period = 0.68,
    muted = false,
    loop = false
  function tone(hz, t, len, amp, type = 'sine', end = hz, pan = 0, wet = 0.06) {
    if (!ctx) return
    const osc = ctx.createOscillator(),
      env = ctx.createGain(),
      side = ctx.createStereoPanner()
    osc.type = type
    osc.frequency.setValueAtTime(hz, t)
    osc.frequency.exponentialRampToValueAtTime(end, t + len * 0.75)
    env.gain.setValueAtTime(0.00001, t)
    env.gain.linearRampToValueAtTime(amp, t + Math.min(0.009, len * 0.17))
    env.gain.exponentialRampToValueAtTime(0.0001, t + len)
    side.pan.value = pan
    osc.connect(env).connect(side).connect(bus)
    const send = ctx.createGain()
    send.gain.value = wet
    side.connect(send).connect(echo)
    osc.start(t)
    osc.stop(t + len + 0.014)
  }
  function hiss(t, length, level, freq) {
    const source = ctx.createBufferSource(),
      filter = ctx.createBiquadFilter(),
      gain = ctx.createGain()
    source.buffer = drum
    filter.type = 'bandpass'
    filter.frequency.value = freq
    gain.gain.setValueAtTime(level, t)
    gain.gain.exponentialRampToValueAtTime(0.0001, t + length)
    source.connect(filter).connect(gain).connect(bus)
    source.start(t)
    source.stop(t + length)
  }
  function start() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive' })
      const limit = ctx.createDynamicsCompressor()
      limit.threshold.value = -9
      limit.ratio.value = 8
      bus = ctx.createGain()
      bus.gain.value = muted ? 0 : 0.75
      bus.connect(limit).connect(ctx.destination)
      echo = ctx.createDelay()
      echo.delayTime.value = 0.179
      echo.connect(bus)
      drum = ctx.createBuffer(1, ctx.sampleRate * 0.6, ctx.sampleRate)
      const x = drum.getChannelData(0)
      for (let i = 0; i < x.length; i++) x[i] = Math.random() * 2 - 1
    }
    return ctx.resume()
  }
  const freq = (n) => 440 * 2 ** ((n - 69) / 12)
  function band(i, t) {
    const bar = Math.floor(i / 4) % 8,
      pos = i % 4
    const [root, third, fifth] = [
      [38, 3, 7],
      [38, 3, 7],
      [34, 4, 7],
      [33, 4, 7],
      [38, 3, 7],
      [31, 3, 7],
      [33, 4, 7],
      [33, 4, 7],
    ][bar]
    const bass = freq(root + (pos === 2 ? 7 : 0))
    if (pos % 2 === 0) {
      tone(119, t, 0.18, 0.33, 'sine', 43)
      tone(bass, t, 0.58 * period, 0.31, 'sine', bass)
      tone(bass * 2, t, 0.43 * period, 0.11, 'triangle', bass * 2)
    } else {
      hiss(t, 0.14, 0.14, 1900)
      tone(167, t, 0.14, 0.088, 'triangle', 139)
    }
    for (const j of [0, third, fifth])
      tone(freq(root + 24 + j), t + period * 0.56, 0.18, 0.038, 'triangle', freq(root + 24 + j), -0.16)
    hiss(t + period * 0.56, 0.075, 0.072, 7200)
    if (period < 0.57) {
      hiss(t + period * 0.79, 0.061, 0.05, 5100)
      const note = freq(root + 36 + [0, third, fifth, third][pos])
      tone(note, t + period * 0.8, 0.116, 0.029, 'sine', note, 0.5)
    }
  }
  function pump() {
    if (!loop || !ctx) return
    if (clock < ctx.currentTime - 0.18) clock = ctx.currentTime + 0.03
    while (clock < ctx.currentTime + 0.11) {
      band(beat++, clock)
      clock += period
    }
  }
  setInterval(pump, 25)
  const now = () => ctx?.currentTime || 0
  function solo(k, t = now()) {
    if (!ctx) return
    const n = [293.665, 440, 698.456][k],
      pan = (k - 1) * 0.42
    if (k === 0) {
      tone(n, t, 0.5, 0.38, 'triangle', n, pan, 0.18)
      tone(n * 2, t, 0.25, 0.17, 'sine', n * 2, pan)
      tone(n * 3, t, 0.091, 0.09, 'sine', n * 3, pan)
    } else if (k === 1) {
      tone(n * 0.46, t, 0.105, 0.16, 'sawtooth', n * 0.5, pan)
      tone(n * 0.5, t + 0.063, 0.32, 0.17, 'triangle', n * 0.496, pan)
      tone(n, t, 0.37, 0.22, 'sine', n, pan)
    } else {
      for (const [ratio, level] of [
        [1, 0.3],
        [2, 0.13],
        [3.01, 0.052],
        [4.23, 0.035],
      ])
        tone(n * ratio, t, 0.63, level, 'sine', n * ratio, pan, 0.14)
    }
  }
  return {
    start,
    now,
    solo,
    begin(length) {
      period = length
      beat = 0
      clock = now() + 0.12
      loop = true
      pump()
      return clock - period
    },
    next() {
      return clock
    },
    end() {
      loop = false
    },
    mute(m) {
      muted = m
      if (ctx) bus.gain.setTargetAtTime(m ? 0 : 0.75, now(), 0.023)
    },
    tick(t) {
      tone(1060, t, 0.079, 0.066, 'sine', 705)
    },
    hiccup(t) {
      tone(320, t, 0.105, 0.105, 'triangle', 90)
      tone(187, t + 0.076, 0.16, 0.12, 'triangle', 74)
    },
    fail() {
      const t = now()
      ;[57, 56, 55, 50].forEach((n, i) =>
        tone(freq(n), t + i * 0.186, i === 3 ? 0.73 : 0.25, 0.14, 'sawtooth', freq(n - 1)),
      )
    },
    cheer(big) {
      const t = now()
      ;(big ? [62, 66, 69, 74, 78, 81, 86] : [62, 65, 69, 74]).forEach((n, i) =>
        tone(freq(n), t + i * 0.097, 0.61, 0.21, 'triangle', freq(n), 0, 0.22),
      )
      if (big) for (let i = 0; i < 75; i++) hiss(t + Math.random() * 1.8, 0.18, 0.052, 800 + Math.random() * 1900)
    },
  }
}
