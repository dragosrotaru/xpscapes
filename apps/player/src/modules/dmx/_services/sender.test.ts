import { describe, expect, it } from 'vitest'
import { CHRISTIAAN_NYE_PATCH, decodeFrameBatch, type DmxRenderInput } from '@xpscapes/plugins/dmx'
import { DmxSender } from './sender.ts'

function makeInput(beat: number): DmxRenderInput {
  return {
    signals: {
      low: 0.7,
      mid: 0.5,
      high: 0.4,
      rms: 0.6,
      kick: beat,
      clap: 0.3,
      hat: 0.2,
      beat,
      bar: 0.25,
      energy: 0.6,
      onset: 0.4,
    },
    palette: [
      [0.05, 0.02, 0.1],
      [0.5, 0.1, 0.2],
      [0.8, 0.4, 0.1],
      [1, 0.9, 0.7],
    ],
    fx: { strobe: false, blackout: false, rise: 0, drop: 0 },
    controls: { dimmer: 1, dmxBlackout: false, laserArmed: false },
  }
}

describe('DmxSender drop-oldest single-flight backpressure', () => {
  it('allows only one in-flight PUT and drops stale frames in favor of the latest frame', async () => {
    let beat = 0.1
    const resolvers: Array<() => void> = []
    const receivedBatches: Uint8Array[] = []
    let concurrent = 0
    let maxConcurrent = 0

    const mockFetch: typeof fetch = async (_url, init) => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      const body = init?.body
      if (body instanceof Uint8Array) {
        receivedBatches.push(new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice())
      }
      await new Promise<void>((resolve) => {
        resolvers.push(resolve)
      })
      concurrent -= 1
      return new Response(null, { status: 204 })
    }

    const sender = new DmxSender({
      getPatch: () => CHRISTIAAN_NYE_PATCH,
      getFrameInput: () => makeInput(beat),
      fetchImpl: mockFetch,
    })

    sender.setStreaming(true)

    // Frame 1 starts immediately (kick = 0.1)
    beat = 0.1
    sender.tick()
    expect(resolvers).toHaveLength(1)
    expect(maxConcurrent).toBe(1)

    // Frames 2, 3, 4 arrive while Frame 1 is still in flight -> Frames 2 & 3 dropped, Frame 4 kept!
    beat = 0.3
    sender.tick()
    beat = 0.6
    sender.tick()
    beat = 1.0
    sender.tick()

    expect(resolvers).toHaveLength(1)
    expect(sender.getStats().droppedFrames).toBe(2)

    // Finish Frame 1 -> Frame 4 (kick = 1.0) should immediately be dispatched next
    resolvers.shift()!()
    await new Promise((r) => setTimeout(r, 10))
    expect(resolvers).toHaveLength(1)
    expect(maxConcurrent).toBe(1)

    // Finish Frame 4
    resolvers.shift()!()
    await new Promise((r) => setTimeout(r, 10))

    expect(receivedBatches).toHaveLength(2)
    expect(sender.getStats().sentFrames).toBe(2)
    expect(sender.getStats().inFlight).toBe(false)

    // Verify 1st batch had kick=0.1 (ch 20 = 26) and 2nd batch had kick=1.0 (ch 20 = 255)
    const firstU2 = decodeFrameBatch(receivedBatches[0]!).get(2)!
    const latestU2 = decodeFrameBatch(receivedBatches[1]!).get(2)!
    expect(firstU2[19]).toBe(Math.round(0.1 * 255))
    expect(latestU2[19]).toBe(255)
  })
})
