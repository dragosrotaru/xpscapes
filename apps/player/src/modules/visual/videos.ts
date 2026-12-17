import type { VideoUse } from '@xpscapes/scape-core/lisp/compile'
import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import type { LiveEnv } from '../studio/live/env.ts'
import type { Renderer } from './renderer.ts'

/**
 * Plays the video files of the Scape, for the layer `(video name)`.
 * Each video plays in a loop with no sound, and each new frame goes to the graphics card.
 */

/** The speed of a video changes only by a step this large, so the player is not told on each frame. */
const SPEED_STEP = 0.03

type Player = {
  key: string
  use: VideoUse
  address: string | undefined
  element: HTMLVideoElement | null
  texture: GPUTexture | null
  speed: number
}

export class VideoStore {
  /** For each texture place of the picture that holds a video. */
  private readonly players = new Map<number, Player>()

  constructor(
    private readonly renderer: Renderer,
    private readonly env: LiveEnv,
  ) {}

  private close(player: Player): void {
    player.element?.pause()
    player.element?.removeAttribute('src')
    player.element?.load()
    player.element = null
    // The renderer owns the texture and destroys it when another picture takes the place.
    player.texture = null
  }

  private open(index: number, player: Player, address: string): void {
    const element = document.createElement('video')
    element.muted = true
    element.loop = true
    element.playsInline = true
    element.preload = 'auto'
    element.src = address
    player.element = element
    element.addEventListener('loadeddata', () => {
      if (player.element !== element) return
      const texture = this.renderer.device.createTexture({
        size: [element.videoWidth, element.videoHeight, 1],
        format: 'rgba8unorm-srgb',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      })
      player.texture = texture
      this.renderer.setImage(index, { texture, aspect: element.videoWidth / element.videoHeight, frames: 1 })
      this.env.clear(player.use.name)
    })
    element.addEventListener('error', () => {
      if (player.element === element)
        this.env.fault(player.use.name, new Error('The browser cannot play this video file.'))
    })
    // A video with no sound can start with no click of the user.
    void element.play().catch(() => {})
  }

  /** `uses` is the list of videos from the compiler. Starts each new video and stops each one that is gone. */
  sync(uses: readonly VideoUse[]): void {
    for (const [index, player] of this.players) {
      if (uses.some((use) => use.index === index && use.key === player.key)) continue
      this.close(player)
      this.players.delete(index)
    }
    for (const use of uses) {
      let player = this.players.get(use.index)
      if (!player) {
        player = { key: use.key, use, address: undefined, element: null, texture: null, speed: 1 }
        this.players.set(use.index, player)
      }
      const address = this.env.media(use.name, 'video')?.url
      if (player.address === address) continue
      this.close(player)
      player.address = address
      if (address !== undefined) this.open(use.index, player, address)
    }
  }

  /** Sends the frame that each video shows now to the graphics card, and sets the speed of each video. */
  copy(signals: Scope['signals']): void {
    for (const player of this.players.values()) {
      const { element, texture } = player
      if (!element || !texture || element.readyState < 2) continue
      let speed = 1
      try {
        speed = evalNumber(player.use.speed, { signals, lookup: this.env.form })
      } catch {
        // The compiler checked the form. A fault here is an entry that changed and is about to compile again.
      }
      speed = Math.min(4, Math.max(0.1, speed))
      if (Math.abs(speed - player.speed) > SPEED_STEP) {
        player.speed = speed
        element.playbackRate = speed
      }
      if (element.paused) void element.play().catch(() => {})
      this.renderer.device.queue.copyExternalImageToTexture(
        { source: element },
        { texture, premultipliedAlpha: true },
        [element.videoWidth, element.videoHeight],
      )
    }
  }
}
