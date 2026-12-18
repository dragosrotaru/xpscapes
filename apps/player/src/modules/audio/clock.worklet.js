// The step clock. It runs on the audio thread, so a busy or hidden window cannot make the beat late.
// It is JavaScript, not TypeScript: the browser loads this file as it is, with no build step.
// Each message names a 16th-note step and the audio time at which that step must sound.

const LOOK_AHEAD_SECONDS = 0.1

function clampStep(step) {
  return typeof step === 'number' && Number.isFinite(step) ? Math.max(0, Math.floor(step)) : 0
}

class RaveClock extends AudioWorkletProcessor {
  constructor() {
    super()
    this.playing = false
    this.bpm = 122
    this.swing = 0
    this.step = 0
    this.gridTime = 0
    this.epoch = 0
    this.port.addEventListener('message', (event) => {
      const message = event.data
      if (message.type === 'start') {
        this.playing = true
        if (message.step !== undefined) this.step = clampStep(message.step)
        if (typeof message.epoch === 'number') this.epoch = message.epoch
        this.gridTime = currentTime + 0.08
      } else if (message.type === 'pause') {
        this.playing = false
      } else if (message.type === 'stop') {
        this.playing = false
        this.step = 0
      } else if (message.type === 'seek') {
        this.step = clampStep(message.step)
        if (typeof message.epoch === 'number') this.epoch = message.epoch
        if (this.playing) this.gridTime = currentTime + 0.02
      } else if (message.type === 'tempo') {
        this.bpm = message.bpm
        this.swing = message.swing
      }
    })
    this.port.start()
  }

  process() {
    if (!this.playing) return true
    const horizon = currentTime + LOOK_AHEAD_SECONDS
    for (;;) {
      const stepSeconds = 60 / this.bpm / 4
      // Swing moves each second 16th note later.
      const time = this.gridTime + (this.step % 2 === 1 ? this.swing * stepSeconds * 0.5 : 0)
      if (time >= horizon) break
      this.port.postMessage({ step: this.step, time, stepSeconds, epoch: this.epoch })
      this.step += 1
      this.gridTime += stepSeconds
    }
    return true
  }
}

registerProcessor('rave-clock', RaveClock)
