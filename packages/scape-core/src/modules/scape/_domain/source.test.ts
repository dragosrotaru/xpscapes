import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveEnv } from '../../../../../../apps/player/src/modules/studio/live/env.ts'
import { memorySource, pageSource, type Snapshot } from './source.ts'
import { modelFormat } from './media.ts'
import { compilePicture } from '../../lisp/_domain/compile.ts'

const seed: Snapshot = {
  title: 'Night',
  language: 2,
  used: [],
  requires: [],
  texts: {
    scene: 'scene/sky',
    'scene/sky': '(oculus)',
    picture: '(stack scene (mist control/light))',
    'control/light': '0.55',
  },
  media: {
    bell: { kind: 'sound', mime: 'audio/wav', url: 'objects/012345' },
    mist: { kind: 'image', mime: 'image/gif', url: 'blob:example' },
    bird: { kind: 'model', mime: 'model/gltf-binary', url: 'objects/xyz.png?v=4' },
    dawn: { kind: 'video', mime: 'video/webm', url: 'objects/xyz' },
  },
}
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a Scape in memory', () => {
  it('reads a page, compiles a picture and edits a private copy without a server', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    vi.stubGlobal('EventSource', request)
    vi.stubGlobal('document', { title: 'Player', getElementById: () => ({ textContent: JSON.stringify(seed) }) })
    const env = await LiveEnv.connect(pageSource())
    expect(env.title).toBe(seed.title)
    expect(env.addresses).toEqual([])
    expect(
      compilePicture(
        env.form('picture')!,
        { lookup: env.form, isImage: () => false, isModel: () => false, isVideo: () => false, isWord: () => false },
        [],
        [],
      ).wgsl,
    ).toContain('fn root(')
    env.set('control/light', '0.75')
    expect(env.number('control/light', {})).toBe(0.75)
    await env.create('tone', '2')
    await env.keep({ name: 'tone', before: '2', after: '3' }, { scene: 'scene/sky' })
    expect(env.text('tone')).toBe('3')
    await expect(env.keep({ name: 'tone', before: '3', after: '5' }, { scene: 'different' })).rejects.toThrow()
    await expect(env.create('tone', '4')).rejects.toThrow()
    await expect(env.create('bell', '4')).rejects.toThrow()
    env.remove('tone')
    expect(env.text('tone')).toBeUndefined()
    const fresh = await LiveEnv.connect(pageSource())
    expect(fresh.snapshot()).toEqual(seed.texts)
    expect(request).not.toHaveBeenCalled()
  })

  it('shares one memory session between listeners and never mutates the input', async () => {
    const source = memorySource(seed)
    const first = await LiveEnv.connect(source)
    const second = await LiveEnv.connect(source)
    first.set('scene', 'scene/stars')
    expect(second.word('scene', '')).toBe('scene/stars')
    expect(seed.texts.scene).toBe('scene/sky')
    second.close()
    first.remove('scene')
    expect(second.word('scene', '')).toBe('scene/stars')
    expect((await source.all()).texts.scene).toBeUndefined()
  })

  it('uses declared types for extensionless, blob and misleading addresses', async () => {
    const env = await LiveEnv.connect(memorySource(seed))
    expect(env.soundNames()).toEqual(['bell'])
    expect(env.sound('bell')).toBe('objects/012345')
    expect(env.model('bird')).toBe('objects/xyz.png?v=4')
    expect(env.image('bird')).toBeUndefined()
    expect(modelFormat(env.media('bird', 'model')!.mime)).toBe('glb')
    expect(modelFormat('model/obj')).toBe('obj')
    expect(modelFormat('model/stl')).toBe('stl')
    expect(env.video('dawn')).toBe('objects/xyz')
    expect(env.image('mist')).toBe('blob:example')
    expect(env.media('mist', 'image')?.mime).toBe('image/gif')
  })
})
