import type { VideoUse } from '@xpscapes/scape-core/lisp/compile'
import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import type { LiveEnv } from '../studio/live/env.ts'
import type { VisualRenderer } from './backend.ts'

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
  ready: boolean
  speed: number
}

export class VideoStore {
  /** For each texture place of the picture that holds a video. */
  private readonly players = new Map<number, Player>()

  constructor(
    private readonly renderer: VisualRenderer,
    private readonly env: LiveEnv,
  ) {}

  private close(player: Player): void {
    const element = player.element
    // Detach before calling `load()` so synchronous `error` events from clearing `src` never report a false fault.
    player.element = null
    // The renderer owns the texture and destroys it when another picture takes the place.
    player.ready = false
    if (!element) return
    element.pause()
    element.removeAttribute('src')
    element.load()
  }

  private open(index: number, player: Player, address: string): void {
    const element = document.createElement('video')
    element.muted = true
    element.loop = true
    element.playsInline = true
    element.preload = 'auto'
    element.src = address
    player.element = element
    const markReady = (): void => {
      if (player.element !== element || player.ready) return
      if (element.videoWidth <= 0 || element.videoHeight <= 0) return
      this.renderer.allocateTextureArray(
        index,
        element.videoWidth,
        element.videoHeight,
        1,
        element.videoWidth / element.videoHeight,
      )
      player.ready = true
      this.env.clear(player.use.name)
    }
    element.addEventListener('loadeddata', markReady)
    element.addEventListener('canplay', markReady)
    element.addEventListener('error', () => {
      if (player.element === element) {
        this.env.fault(player.use.name, new Error('The browser cannot play this video file.'))
      }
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
        player = { key: use.key, use, address: undefined, element: null, ready: false, speed: 1 }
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
    for (const [index, player] of this.players) {
      const { element } = player
      if (!element || !player.ready || element.readyState < 2) continue
      if (element.videoWidth <= 0 || element.videoHeight <= 0) continue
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
      this.renderer.updateTextureFrame(index, 0, element, element.videoWidth, element.videoHeight)
    }
  }
}
