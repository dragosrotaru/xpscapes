import type { Track } from '@xpscapes/scape-core/scape/state'

/**
 * The messages from the control window to the output window.
 * Each time is wall-clock milliseconds (`wallNow`), so the two windows share one clock.
 */
export type Message =
  /**
   * From an output window (TV or Ceiling), each two seconds. `frames` and `hits` count what it drew and what it showed
   * since the last hello, so the control window can tell an output window that is open from one that works.
   */
  | { type: 'hello'; frames: number; hits: number; out?: string }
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
  | { type: 'entry'; name: string; text: string }

/**
 * The system clock. Do not use `performance.now()` here: in Chrome on macOS it stops while the Mac sleeps,
 * so a window that was open before a sleep runs behind a window that opened after it.
 */
export function wallNow(): number {
  return Date.now()
}

export function openBus(onMessage: (m: Message) => void): { send: (m: Message) => void } {
  const channel = new BroadcastChannel('rave')
  channel.addEventListener('message', (e: MessageEvent<Message>) => onMessage(e.data))
  return { send: (m) => channel.postMessage(m) }
}
