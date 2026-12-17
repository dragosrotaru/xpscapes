import type { LiveEnv } from '../studio/live/env.ts'

/**
 * The sound files of the Scape, ready to play. A file loads the first time that something asks for it,
 * so the first hit of a new sample can be silent.
 */
export class SampleBank {
  /** By the address of the file. `null` is a file that loads now, or one that has a fault. */
  private readonly buffers = new Map<string, AudioBuffer | null>()

  constructor(
    private readonly ctx: AudioContext,
    private readonly env: LiveEnv,
  ) {}

  /** The sound of a sound entry, or nothing while it loads or when the entry is not a sound. */
  get(name: string): AudioBuffer | undefined {
    const address = this.env.media(name, 'sound')?.url
    if (address === undefined) return undefined
    const known = this.buffers.get(address)
    if (known !== undefined) return known ?? undefined
    this.buffers.set(address, null)
    fetch(address)
      .then((response) => {
        if (!response.ok) throw new Error(`The file did not load (${response.status}).`)
        return response.arrayBuffer()
      })
      .then((data) => this.ctx.decodeAudioData(data))
      .then(
        (buffer) => {
          this.buffers.set(address, buffer)
          if (this.env.sound(name) === address) this.env.clear(name)
        },
        (error: unknown) => {
          if (this.env.sound(name) === address)
            this.env.fault(name, error instanceof Error ? error.message : 'The browser cannot read this sound file.')
        },
      )
    return undefined
  }
}
