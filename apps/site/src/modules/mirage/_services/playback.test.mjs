import { deepEqual, equal, ok } from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { playback, unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { memorySource } from '../../../../../../packages/scape-core/src/modules/scape/_domain/source.ts'
import { mirage } from '../../../../tools/assets.mjs'

const noop = () => {}

let cachedRuntime
async function loadRuntime() {
  if (cachedRuntime) return cachedRuntime
  const { build, normalizePath } = createRequire(new URL('../../../../../player/package.json', import.meta.url))('vite')
  const entry = normalizePath(fileURLToPath(new URL('playback-test-entry.js', import.meta.url)))
  const source = [
    "export { performanceOf } from './performance.ts'",
    "export { PROLOGUE_CAPTIONS, prologue } from './prologue.ts'",
    "export { Engine } from '../../../../../player/src/modules/audio/engine.ts'",
    "export { LiveEnv } from '../../../../../player/src/modules/studio/live/env.ts'",
    "export { readSound } from '../../../../../player/src/modules/studio/live/sound.ts'",
  ].join('\n')
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    plugins: [
      {
        name: 'playback-test-entry',
        resolveId: (id) => (id === entry ? id : null),
        load: (id) => (id === entry ? source : null),
      },
    ],
    build: { write: false, lib: { entry, formats: ['es'] } },
  })
  const { output } = Array.isArray(result) ? result[0] : result
  const code = output.find((part) => part.type === 'chunk').code
  cachedRuntime = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  return cachedRuntime
}

function makeParam(initial = 0) {
  return {
    value: initial,
    setValueAtTime: noop,
    setTargetAtTime: noop,
    linearRampToValueAtTime: noop,
    exponentialRampToValueAtTime: noop,
    cancelScheduledValues: noop,
  }
}

function makeNode(kind) {
  const listeners = new Map()
  const connections = []
  return {
    kind,
    connections,
    disconnected: false,
    stopped: false,
    gain: makeParam(1),
    frequency: makeParam(440),
    Q: makeParam(1),
    detune: makeParam(0),
    delayTime: makeParam(0),
    pan: makeParam(0),
    playbackRate: makeParam(1),
    threshold: makeParam(0),
    knee: makeParam(0),
    ratio: makeParam(1),
    attack: makeParam(0),
    release: makeParam(0),
    frequencyBinCount: 512,
    connect(target) {
      connections.push(target)
      return target
    },
    disconnect() {
      this.disconnected = true
    },
    start(when = 0) {
      this.startedAt = when
    },
    stop(when = 0) {
      this.stopped = true
      this.stoppedAt = when
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type)
      if (!list) return
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    emit(type, event = {}) {
      const list = listeners.get(type)
      if (!list) return
      for (const fn of list.slice()) fn(event)
    },
    getByteFrequencyData: noop,
  }
}

function makeAudioBuffer(duration = 10, sampleRate = 1000, channels = 2) {
  const length = Math.max(0, Math.round(duration * sampleRate))
  const data = Array.from({ length: channels }, () => new Float32Array(length))
  return {
    duration,
    length,
    sampleRate,
    numberOfChannels: channels,
    getChannelData: (c) => data[c],
  }
}

async function mirageEnv(t) {
  const { LiveEnv, readSound } = await loadRuntime()
  const { data } = await mirage()
  const item = await unpack(data)
  const view = playback(item)
  const env = await LiveEnv.connect(memorySource(view.snapshot))
  t.after(() => {
    env.close()
    view.close()
  })
  return { env, sound: { ...readSound(env, {}), pad: 0 }, data }
}

function makePrologueHarness({ state = 'running', currentTime = 0 } = {}) {
  const destination = { kind: 'destination' }
  const constants = []
  const gains = []
  const voiceSources = []
  let resumeCalls = 0
  const ctx = {
    state,
    currentTime,
    sampleRate: 1000,
    destination,
    createGain() {
      const node = makeNode('gain')
      gains.push(node)
      return node
    },
    createConstantSource() {
      const node = makeNode('constant')
      constants.push(node)
      return node
    },
    createBuffer(channels, length, sampleRate) {
      return makeAudioBuffer(length / sampleRate, sampleRate, channels)
    },
    resume() {
      resumeCalls++
      return Promise.resolve()
    },
    close() {
      ctx.state = 'closed'
      return Promise.resolve()
    },
  }
  const audio = {
    ctx,
    setStrip: noop,
    playSynth: noop,
    playSample() {
      const source = makeNode('sample')
      voiceSources.push(source)
      return source
    },
  }
  return {
    audio,
    ctx,
    destination,
    constants,
    gains,
    voiceSources,
    get resumeCalls() {
      return resumeCalls
    },
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('prologue connects every ConstantSourceNode cue to destination and cleans up after completion', async (t) => {
  const { PROLOGUE_CAPTIONS, prologue } = await loadRuntime()
  const { env, sound } = await mirageEnv(t)
  const harness = makePrologueHarness()
  const clip = makeAudioBuffer(10)
  const captions = []
  let ended = 0

  const cancel = prologue(
    harness.audio,
    env,
    sound,
    clip,
    (line) => captions.push(line),
    () => ended++,
    { monitorMs: 1000 },
  )
  t.after(cancel)

  equal(harness.constants.length, PROLOGUE_CAPTIONS.length + 1)
  equal(harness.gains.length, 1)
  const sink = harness.gains[0]
  equal(sink.gain.value, 0)
  deepEqual(sink.connections, [harness.destination])
  for (const node of harness.constants) deepEqual(node.connections, [sink])

  for (const node of harness.constants) node.emit('ended')
  deepEqual(captions, [0, 1, 2, 3])
  equal(ended, 1)
  equal(sink.disconnected, true)
  ok(harness.constants.every((node) => node.disconnected))
})

test('prologue delivers captions and advances once when WebKit skips ConstantSourceNode ended events', async (t) => {
  const { prologue } = await loadRuntime()
  const { env, sound } = await mirageEnv(t)
  const harness = makePrologueHarness({ state: 'running', currentTime: 0 })
  const clip = makeAudioBuffer(10)
  const captions = []
  let ended = 0

  const cancel = prologue(
    harness.audio,
    env,
    sound,
    clip,
    (line) => captions.push(line),
    () => ended++,
    { monitorMs: 5 },
  )
  t.after(cancel)

  // Advance audio clock without ever firing ConstantSourceNode ended events.
  for (const time of [1.2, 4.2, 5.4, 6.8]) {
    harness.ctx.currentTime = time
    await wait(15)
  }
  deepEqual(captions, [0, 1, 2, 3])
  equal(ended, 0)

  // Voice source ends when intro.mp3 finishes; monitor also sees elapsed >= duration. End must fire once.
  harness.ctx.currentTime = 10.2
  harness.voiceSources[0].emit('ended')
  await wait(15)
  equal(ended, 1)
})

test('prologue recovers via wall clock when mobile AudioContext stays suspended, and waits while tab is hidden', async (t) => {
  const { prologue } = await loadRuntime()
  const { env, sound } = await mirageEnv(t)
  const harness = makePrologueHarness({ state: 'suspended', currentTime: 0 })
  const clip = makeAudioBuffer(1.5)
  const captions = []
  let ended = 0
  let wall = 0

  const previousDocument = globalThis.document
  const visibilityListeners = new Set()
  const fakeDocument = {
    visibilityState: 'hidden',
    addEventListener(type, fn) {
      if (type === 'visibilitychange') visibilityListeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'visibilitychange') visibilityListeners.delete(fn)
    },
  }
  globalThis.document = fakeDocument
  t.after(() => {
    globalThis.document = previousDocument
  })

  const cancel = prologue(
    harness.audio,
    env,
    sound,
    clip,
    (line) => captions.push(line),
    () => ended++,
    { now: () => wall, monitorMs: 5, suspendedGraceMs: 20, stalledGraceMs: 40 },
  )
  t.after(cancel)

  // While tab is hidden and audio is suspended, the recording must not be cut short.
  for (let i = 0; i < 6; i++) {
    wall += 200
    await wait(8)
  }
  deepEqual(captions, [])
  equal(ended, 0)

  // Return to foreground with AudioContext still suspended: fallback advances cleanly to completion.
  fakeDocument.visibilityState = 'visible'
  for (const fn of visibilityListeners) fn()
  for (let i = 0; i < 20; i++) {
    if (ended > 0) break
    wall += 150
    await wait(8)
  }
  ok(harness.resumeCalls >= 1)
  deepEqual(captions, [0])
  equal(ended, 1)
  equal(visibilityListeners.size, 0)
})

test('prologue recovers cleanly if iOS interrupts audio mid-dialogue and freezes currentTime', async (t) => {
  const { prologue } = await loadRuntime()
  const { env, sound } = await mirageEnv(t)
  const harness = makePrologueHarness({ state: 'running', currentTime: 0 })
  const clip = makeAudioBuffer(8)
  const captions = []
  let ended = 0
  let wall = 0

  const cancel = prologue(
    harness.audio,
    env,
    sound,
    clip,
    (line) => captions.push(line),
    () => ended++,
    { now: () => wall, monitorMs: 5, suspendedGraceMs: 20, stalledGraceMs: 40 },
  )
  t.after(cancel)

  // Audio plays normally through line 2, then iOS interrupts and freezes currentTime at 5.3s.
  harness.ctx.currentTime = 5.3
  wall += 50
  await wait(15)
  deepEqual(captions, [0, 1, 2])
  equal(ended, 0)

  harness.ctx.state = 'interrupted'
  for (let i = 0; i < 30; i++) {
    if (ended > 0) break
    wall += 200
    await wait(8)
  }
  deepEqual(captions, [0, 1, 2, 3])
  equal(ended, 1)
})

test('Engine.create unlocks AudioContext synchronously before addModule and falls back cleanly on mobile', async (t) => {
  const { Engine } = await loadRuntime()
  const { sound } = await mirageEnv(t)
  const originalAudioContext = globalThis.AudioContext
  const originalAudioWorkletNode = globalThis.AudioWorkletNode
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL
  t.after(() => {
    globalThis.AudioContext = originalAudioContext
    globalThis.AudioWorkletNode = originalAudioWorkletNode
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
  })

  function installFakeAudio({
    workletMode = 'data',
    hangResume = false,
    silentWorklet = false,
    initialState = 'suspended',
  }) {
    const events = []
    const revoked = []
    let latestCtx
    URL.createObjectURL = () => 'blob:mock-clock'
    URL.revokeObjectURL = (url) => revoked.push(url)

    class FakeAudioContext {
      constructor() {
        events.push('construct')
        this.state = initialState
        this.currentTime = 0
        this.sampleRate = 1000
        this.destination = { kind: 'destination' }
        this.listeners = new Map()
        latestCtx = this
        if (workletMode !== 'missing') {
          this.audioWorklet = {
            addModule: async (url) => {
              events.push(
                url.startsWith('data:')
                  ? 'addModule:data'
                  : url.startsWith('blob:')
                    ? 'addModule:blob'
                    : 'addModule:static',
              )
              if (workletMode === 'data' && url.startsWith('blob:')) throw Error('blob URL blocked')
              if (workletMode === 'blob' && url.startsWith('data:')) throw Error('data URL blocked on WebKit')
              if (workletMode === 'fail') throw Error('worklet unavailable')
            },
          }
        }
      }
      resume() {
        events.push('resume')
        if (hangResume) return new Promise(noop)
        this.state = 'running'
        return Promise.resolve()
      }
      close() {
        this.state = 'closed'
        return Promise.resolve()
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      removeEventListener(type, fn) {
        const list = this.listeners.get(type)
        if (!list) return
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
      createBuffer(channels, length, sampleRate) {
        return makeAudioBuffer(length / sampleRate, sampleRate, channels)
      }
      createBufferSource() {
        const node = makeNode('buffer')
        const start = node.start.bind(node)
        node.start = (when = 0) => {
          events.push('pulse:start')
          start(when)
        }
        return node
      }
      createGain() {
        return makeNode('gain')
      }
      createBiquadFilter() {
        return makeNode('filter')
      }
      createWaveShaper() {
        return makeNode('shaper')
      }
      createDynamicsCompressor() {
        return makeNode('compressor')
      }
      createAnalyser() {
        return makeNode('analyser')
      }
      createConvolver() {
        return makeNode('convolver')
      }
      createDelay() {
        return makeNode('delay')
      }
      createStereoPanner() {
        return makeNode('panner')
      }
      createOscillator() {
        return makeNode('osc')
      }
    }

    class FakeAudioWorkletNode {
      constructor() {
        events.push('worklet:node')
        this.connections = []
        this.port = {
          addEventListener: noop,
          removeEventListener: noop,
          start: noop,
          postMessage: (msg) => {
            events.push('worklet:' + msg.type)
            if (silentWorklet) return
          },
        }
      }
      connect(target) {
        this.connections.push(target)
        return target
      }
      disconnect = noop
    }

    globalThis.AudioContext = FakeAudioContext
    globalThis.AudioWorkletNode = FakeAudioWorkletNode
    return {
      events,
      revoked,
      get ctx() {
        return latestCtx
      },
    }
  }

  // 1. Synchronous unlock before await + blob: -> data: worklet fallback + bounded wait on hung resume().
  const fallbackRun = installFakeAudio({ workletMode: 'data', hangResume: true, initialState: 'suspended' })
  const pending = Engine.create(sound, noop)
  // Before the microtask turn yields, construct, unlock pulse, and resume() must already have run synchronously.
  deepEqual(fallbackRun.events.slice(0, 3), ['construct', 'pulse:start', 'resume'])
  const fallbackEngine = await pending
  deepEqual(
    fallbackRun.events.filter((event) => event.startsWith('addModule:')),
    ['addModule:blob', 'addModule:data'],
  )
  deepEqual(fallbackRun.revoked, ['blob:mock-clock'])
  fallbackEngine.stop()
  await fallbackEngine.ctx.close()

  // 1b. WebKit path: blob: succeeds directly without touching blocked data: URLs.
  const blobRun = installFakeAudio({ workletMode: 'blob', initialState: 'running' })
  const blobEngine = await Engine.create(sound, noop)
  deepEqual(
    blobRun.events.filter((event) => event.startsWith('addModule:')),
    ['addModule:blob'],
  )
  deepEqual(blobRun.revoked, ['blob:mock-clock'])
  blobEngine.stop()
  await blobEngine.ctx.close()

  // 2. Missing AudioWorklet falls back to timer clock and emits steps cleanly.
  const timerRun = installFakeAudio({ workletMode: 'missing', initialState: 'running' })
  const ticks = []
  const timerEngine = await Engine.create(sound, (tick) => ticks.push(tick))
  timerEngine.start()
  timerRun.ctx.currentTime = 0.25
  await wait(40)
  ok(ticks.length >= 2)
  equal(ticks[0].step, 0)
  const countBeforeStop = ticks.length
  timerEngine.stop()
  timerRun.ctx.currentTime = 1
  await wait(40)
  equal(ticks.length, countBeforeStop)
  await timerEngine.ctx.close()

  // 3. Stalled AudioWorkletNode silently posting zero ticks fails over automatically to timer clock.
  const stalledRun = installFakeAudio({ workletMode: 'data', silentWorklet: true, initialState: 'running' })
  const failoverTicks = []
  const stalledEngine = await Engine.create(sound, (tick) => failoverTicks.push(tick))
  stalledEngine.start()
  stalledRun.ctx.currentTime = 0.5
  await wait(320)
  ok(failoverTicks.length >= 1)
  equal(failoverTicks[0].step, 0)
  stalledEngine.stop()
  await stalledEngine.ctx.close()
})

test('Mirage opening advances scene 0 -> 1 and starts playback on WebKit end, decode failure, and respects stop()', async (t) => {
  const { performanceOf, Engine } = await loadRuntime()
  const { data } = await mirage()

  // Case 1: WebKit skips ConstantSourceNode ended, voiceSource ends -> scene advances 0 -> 1 and drop() starts audio.
  const live = await performanceOf(data)
  t.after(() => live.close())
  let started = 0
  let harness1
  t.mock.method(Engine, 'create', async () => {
    harness1 = makePrologueHarness({ state: 'running', currentTime: 0 })
    // Exercise callback-style decodeAudioData used by older WebKit builds as well.
    harness1.ctx.decodeAudioData = (_buf, onSuccess) => {
      onSuccess(makeAudioBuffer(10))
    }
    return {
      ...harness1.audio,
      setSound: noop,
      setTrim: noop,
      start() {
        started++
      },
      stop: noop,
      levels: () => ({ rms: 0, low: 0, mid: 0, high: 0 }),
      toWall: Date.now,
    }
  })

  let sceneIndex = 0
  let entering = true
  const captions = []
  await live.play({
    caption: (line) => captions.push(line),
    finish() {
      entering = false
      sceneIndex = 1
      live.direct(live.original.story.scenes[1])
      return true
    },
  })
  equal(live.world, 'stone')
  equal(started, 0)
  // Simulate intro.mp3 finishing on iOS Safari while ConstantSourceNode never fires.
  harness1.ctx.currentTime = 10.1
  harness1.voiceSources[0].emit('ended')
  equal(entering, false)
  equal(sceneIndex, 1)
  equal(live.world, 'flood')
  equal(started, 1)
  live.stop()

  // Case 2: decodeAudioData fails on mobile -> still advances 0 -> 1 and drops into live synthesis without trapping user.
  const fallbackLive = await performanceOf(data)
  t.after(() => fallbackLive.close())
  let fallbackStarted = 0
  t.mock.method(Engine, 'create', async () => {
    const harness = makePrologueHarness({ state: 'running', currentTime: 0 })
    harness.ctx.decodeAudioData = async () => {
      throw Error('EncodingError')
    }
    return {
      ...harness.audio,
      setSound: noop,
      setTrim: noop,
      start() {
        fallbackStarted++
      },
      stop: noop,
      levels: () => ({ rms: 0, low: 0, mid: 0, high: 0 }),
      toWall: Date.now,
    }
  })
  let fallbackIndex = 0
  let fallbackEntering = true
  await fallbackLive.play({
    caption: noop,
    finish() {
      fallbackEntering = false
      fallbackIndex = 1
      fallbackLive.direct(fallbackLive.original.story.scenes[1])
      return true
    },
  })
  equal(fallbackEntering, false)
  equal(fallbackIndex, 1)
  equal(fallbackLive.world, 'flood')
  equal(fallbackStarted, 1)
  fallbackLive.stop()

  // Case 3: stopping mid-intro cancels prologue cleanly so finish() and drop() never run late.
  const stoppedLive = await performanceOf(data)
  t.after(() => stoppedLive.close())
  let stoppedHarness
  let stoppedStarted = 0
  t.mock.method(Engine, 'create', async () => {
    stoppedHarness = makePrologueHarness({ state: 'running', currentTime: 0 })
    stoppedHarness.ctx.decodeAudioData = async () => makeAudioBuffer(10)
    return {
      ...stoppedHarness.audio,
      setSound: noop,
      setTrim: noop,
      start() {
        stoppedStarted++
      },
      stop() {
        stoppedHarness.voiceSources[0]?.emit('ended')
      },
      levels: () => ({ rms: 0, low: 0, mid: 0, high: 0 }),
      toWall: Date.now,
    }
  })
  let lateFinish = 0
  await stoppedLive.play({
    caption: noop,
    finish() {
      lateFinish++
      return true
    },
  })
  stoppedLive.stop()
  equal(lateFinish, 0)
  equal(stoppedStarted, 0)
})
