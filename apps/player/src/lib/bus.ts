import type { Track } from '@xpscapes/scape-core/scape/state'

/** Shared BroadcastChannel name linking the studio control window with external output windows. */
export const BUS_CHANNEL = 'xpscapes-output'

/**
 * The messages from the control window to external output windows.
 * Each time is wall-clock milliseconds (`wallNow`), so the windows share one clock.
 */
export type Message =
  /**
   * From an output window, each two seconds. `frames` and `hits` count what it drew and what it showed
   * since the last hello, so the control window can tell an output window that is open from one that works.
   */
  | {
      type: 'hello'
      frames: number
      hits: number
      out?: string
      label?: string
      width?: number
      height?: number
      fullscreen?: boolean
    }
  /** The two switches that are not in the Scape: they last only while a button is down or on. */
  | { type: 'fx'; strobe: boolean; blackout: boolean }
  | { type: 'transport'; playing: boolean; bpm: number; step?: number; paused?: boolean; seek?: boolean }
  /** A 16th-note step that starts at `at`. `step` counts up from 0 at each start of the transport. */
  | { type: 'step'; step: number; at: number }
  /** A note that will sound at `at`. `note` is 0 to 1 for the rolls, 0 for the drums. */
  | { type: 'hit'; track: Track; at: number; note: number }
  /** A sample player (the entry `name`) starts its sound at `at`. */
  | { type: 'play'; name: string; at: number }
  /** How far a rise is, 0 to 1. The control window sends it on each step while the Rise button is down. */
  | { type: 'rise'; level: number }
  /** The drop at the end of a rise, at `at`. */
  | { type: 'drop'; at: number }
  | {
      type: 'levels'
      rms: number
      low: number
      mid: number
      high: number
      bass?: number
      onset?: number
      bpm?: number
    }
  /** Fast-path transient entry update (<1 ms over BroadcastChannel) for rapid MIDI CC sweeps. */
  | { type: 'entry'; name: string; text: string; version?: number; at?: number }
  /** Immediate playback session word sync (scene / look/palette / look/change) for newly connected outputs. */
  | { type: 'session'; name: 'scene' | 'look/change' | 'look/palette'; value: string | null }
  /** High-rate 60 Hz in-memory live signal overrides (zero disk writes, zero shader recompiles). */
  | { type: 'signals'; values: Record<string, number>; replace?: boolean }
  /** Flash an identification overlay on one output window (or all outputs when `out` is omitted). */
  | { type: 'identify'; out?: string; label?: string; durationMs?: number }
  /** Request fullscreen toggle or highlight fullscreen affordance on a target output window. */
  | { type: 'fullscreen'; out?: string }
  /** Request a target output window to close cleanly. */
  | { type: 'close'; out: string }

/**
 * The system clock. Do not use `performance.now()` here: in Chrome on macOS it stops while the Mac sleeps,
 * so a window that was open before a sleep runs behind a window that opened after it.
 */
export function wallNow(): number {
  return Date.now()
}

export function openBus(onMessage: (m: Message) => void): { send: (m: Message) => void; close: () => void } {
  const channel = new BroadcastChannel(BUS_CHANNEL)
  channel.addEventListener('message', (e: MessageEvent<Message>) => onMessage(e.data))
  return {
    send: (m) => channel.postMessage(m),
    close: () => channel.close(),
  }
}
