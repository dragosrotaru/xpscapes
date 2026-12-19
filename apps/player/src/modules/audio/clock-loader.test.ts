import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLOCK_WORKLET_STATIC_URL,
  loadClockWorklet,
  resolveClockWorkletCandidates,
  type ClockWorkletHost,
} from './engine.ts'

const SAMPLE_WORKLET_SOURCE =
  'registerProcessor("rave-clock", class extends AudioWorkletProcessor { process() { return true } })'
const EXPECTED_DATA_URL = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(SAMPLE_WORKLET_SOURCE)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolveClockWorkletCandidates', () => {
  it('prioritizes static same-origin script on non-opaque http and https origins', () => {
    expect(resolveClockWorkletCandidates({ protocol: 'https:', origin: 'https://xpscapes.com' })).toEqual([
      'static',
      'blob',
      'data',
    ])
    expect(resolveClockWorkletCandidates({ protocol: 'http:', origin: 'http://localhost:5173' })).toEqual([
      'static',
      'blob',
      'data',
    ])
    expect(resolveClockWorkletCandidates({ origin: 'https://xpscapes.com' })).toEqual(['static', 'blob', 'data'])
  })

  it('skips static candidate when staticUrl is null or empty', () => {
    expect(
      resolveClockWorkletCandidates({ protocol: 'https:', origin: 'https://xpscapes.com' }, { staticUrl: null }),
    ).toEqual(['blob', 'data'])
    expect(
      resolveClockWorkletCandidates({ protocol: 'https:', origin: 'https://xpscapes.com' }, { staticUrl: '' }),
    ).toEqual(['blob', 'data'])
  })

  it('skips static candidate for opaque origins, file:, blob:, and missing locations', () => {
    expect(resolveClockWorkletCandidates({ protocol: 'https:', origin: 'null' })).toEqual(['blob', 'data'])
    expect(resolveClockWorkletCandidates({ origin: 'null' })).toEqual(['blob', 'data'])
    expect(resolveClockWorkletCandidates({ protocol: 'file:', origin: 'null' })).toEqual(['blob', 'data'])
    expect(resolveClockWorkletCandidates({ protocol: 'file:', origin: 'file://' })).toEqual(['blob', 'data'])
    expect(resolveClockWorkletCandidates({ protocol: 'file:' })).toEqual(['blob', 'data'])
    expect(resolveClockWorkletCandidates({ protocol: 'blob:', origin: 'https://xpscapes.com' })).toEqual([
      'blob',
      'data',
    ])
    expect(resolveClockWorkletCandidates(null)).toEqual(['blob', 'data'])
  })
})

describe('loadClockWorklet', () => {
  it('tries /clock.worklet.js first on https://xpscapes.com and succeeds without creating a Blob URL', async () => {
    const calls: string[] = []
    const worklet: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        calls.push(url)
      }),
    }
    const createSpy = vi.spyOn(URL, 'createObjectURL')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL')

    const loaded = await loadClockWorklet(worklet, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'https://xpscapes.com' },
    })

    expect(loaded).toBe(true)
    expect(calls).toEqual([CLOCK_WORKLET_STATIC_URL])
    expect(createSpy).not.toHaveBeenCalled()
    expect(revokeSpy).not.toHaveBeenCalled()
  })

  it('falls back from /clock.worklet.js to blob: (revoking object URL) and then to data:', async () => {
    const createdBlobs: Blob[] = []
    const revokedUrls: string[] = []
    const blobUrl = 'blob:https://xpscapes.com/clock-1'

    // Case 1: static rejects, blob succeeds.
    const callsToBlob: string[] = []
    const workletBlobOk: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        callsToBlob.push(url)
        if (url === CLOCK_WORKLET_STATIC_URL) throw new Error('404 Not Found')
      }),
    }

    const loadedViaBlob = await loadClockWorklet(workletBlobOk, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'https://xpscapes.com' },
      createObjectURL: (blob) => {
        createdBlobs.push(blob)
        return blobUrl
      },
      revokeObjectURL: (url) => {
        revokedUrls.push(url)
      },
    })

    expect(loadedViaBlob).toBe(true)
    expect(callsToBlob).toEqual([CLOCK_WORKLET_STATIC_URL, blobUrl])
    expect(createdBlobs).toHaveLength(1)
    expect(createdBlobs[0]?.type).toBe('text/javascript')
    expect(await createdBlobs[0]?.text()).toBe(SAMPLE_WORKLET_SOURCE)
    expect(revokedUrls).toEqual([blobUrl])

    // Case 2: static and blob both reject, data: succeeds (blob URL is still revoked in finally).
    const callsToData: string[] = []
    const revokedUrls2: string[] = []
    const blobUrl2 = 'blob:https://xpscapes.com/clock-2'
    const workletDataOk: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        callsToData.push(url)
        if (url === CLOCK_WORKLET_STATIC_URL || url === blobUrl2) throw new Error('blocked')
      }),
    }

    const loadedViaData = await loadClockWorklet(workletDataOk, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'https://xpscapes.com' },
      createObjectURL: () => blobUrl2,
      revokeObjectURL: (url) => {
        revokedUrls2.push(url)
      },
    })

    expect(loadedViaData).toBe(true)
    expect(callsToData).toEqual([CLOCK_WORKLET_STATIC_URL, blobUrl2, EXPECTED_DATA_URL])
    expect(revokedUrls2).toEqual([blobUrl2])
  })

  it('uses global URL.createObjectURL and revokes in finally when falling back to blob:', async () => {
    const calls: string[] = []
    const createSpy = vi.spyOn(URL, 'createObjectURL')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL')
    const worklet: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        calls.push(url)
        if (url === CLOCK_WORKLET_STATIC_URL) throw new Error('404 Not Found')
      }),
    }

    const loaded = await loadClockWorklet(worklet, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'https://xpscapes.com' },
    })

    expect(loaded).toBe(true)
    expect(createSpy).toHaveBeenCalledTimes(1)
    const createdBlobUrl = createSpy.mock.results[0]?.value as string
    expect(createdBlobUrl).toMatch(/^blob:/)
    expect(calls).toEqual([CLOCK_WORKLET_STATIC_URL, createdBlobUrl])
    expect(revokeSpy).toHaveBeenCalledWith(createdBlobUrl)
  })

  it('skips /clock.worklet.js on opaque origin (origin: "null") and goes straight to blob: -> data:', async () => {
    const calls: string[] = []
    const revoked: string[] = []
    const blobUrl = 'blob:null/clock-opaque'
    const worklet: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        calls.push(url)
        if (url === blobUrl) throw new Error('blob blocked')
      }),
    }

    const loaded = await loadClockWorklet(worklet, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'null' },
      createObjectURL: () => blobUrl,
      revokeObjectURL: (url) => {
        revoked.push(url)
      },
    })

    expect(loaded).toBe(true)
    expect(calls).toEqual([blobUrl, EXPECTED_DATA_URL])
    expect(calls).not.toContain(CLOCK_WORKLET_STATIC_URL)
    expect(revoked).toEqual([blobUrl])
  })

  it('skips /clock.worklet.js on file: origin and goes straight to blob: -> data:', async () => {
    const calls: string[] = []
    const revoked: string[] = []
    const blobUrl = 'blob:null/clock-file'
    const worklet: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        calls.push(url)
      }),
    }

    const loaded = await loadClockWorklet(worklet, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'file:', origin: 'null' },
      createObjectURL: () => blobUrl,
      revokeObjectURL: (url) => {
        revoked.push(url)
      },
    })

    expect(loaded).toBe(true)
    expect(calls).toEqual([blobUrl])
    expect(calls).not.toContain(CLOCK_WORKLET_STATIC_URL)
    expect(revoked).toEqual([blobUrl])
  })

  it('skips /clock.worklet.js when staticUrl is explicitly null', async () => {
    const calls: string[] = []
    const blobUrl = 'blob:https://xpscapes.com/no-static'
    const worklet: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        calls.push(url)
      }),
    }

    const loaded = await loadClockWorklet(worklet, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'https://xpscapes.com' },
      staticUrl: null,
      createObjectURL: () => blobUrl,
      revokeObjectURL: vi.fn(),
    })

    expect(loaded).toBe(true)
    expect(calls).toEqual([blobUrl])
  })

  it('falls through to data: when createObjectURL throws', async () => {
    const calls: string[] = []
    const worklet: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        calls.push(url)
        if (url === CLOCK_WORKLET_STATIC_URL) throw new Error('404')
      }),
    }

    const loaded = await loadClockWorklet(worklet, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'https://xpscapes.com' },
      createObjectURL: () => {
        throw new Error('Blob URL creation blocked')
      },
    })

    expect(loaded).toBe(true)
    expect(calls).toEqual([CLOCK_WORKLET_STATIC_URL, EXPECTED_DATA_URL])
  })

  it('returns false without throwing when all candidates fail or worklet is unavailable', async () => {
    const calls: string[] = []
    const revoked: string[] = []
    const blobUrl = 'blob:https://xpscapes.com/fail-all'
    const failingWorklet: ClockWorkletHost = {
      addModule: vi.fn(async (url: string) => {
        calls.push(url)
        throw new Error(`failed: ${url}`)
      }),
    }

    const loaded = await loadClockWorklet(failingWorklet, SAMPLE_WORKLET_SOURCE, {
      location: { protocol: 'https:', origin: 'https://xpscapes.com' },
      createObjectURL: () => blobUrl,
      revokeObjectURL: (url) => {
        revoked.push(url)
      },
    })

    expect(loaded).toBe(false)
    expect(calls).toEqual([CLOCK_WORKLET_STATIC_URL, blobUrl, EXPECTED_DATA_URL])
    expect(revoked).toEqual([blobUrl])

    expect(await loadClockWorklet(undefined, SAMPLE_WORKLET_SOURCE)).toBe(false)
    expect(await loadClockWorklet(null, SAMPLE_WORKLET_SOURCE)).toBe(false)
  })
})
