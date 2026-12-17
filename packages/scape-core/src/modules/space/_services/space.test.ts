import { describe, it, expect } from 'vitest'
import { pack } from '../../package/_domain/package.ts'
import { localSpace, type Space } from './space.ts'
import { workerSpace } from './worker.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const fixture = () =>
  pack(
    new Map([
      ['scape.pal', bytes('(scape "Small" :language 2)')],
      ['content/control/light.pal', bytes('1e-7')],
      ['content/brightness.pal', bytes('(+ control/light (* 0.5 kick))')],
      ['content/picture.pal', bytes('(rings :glow brightness)')],
      ['public/screens/extra/index.html', bytes('This file stays inert.')],
    ]),
  )

describe('interchangeable execution hosts', () => {
  it('keeps the result and manifest when moving a Scape between hosts', async () => {
    const { data, id } = await fixture()
    const job = { data, manifest: id, entry: 'brightness', signals: { kick: 1 } }
    const evaluate = (space: Space) => space.run(job)
    const here = await evaluate(localSpace)
    const there = await evaluate(workerSpace)
    expect(there).toStrictEqual(here)
    expect(there).toMatchObject({ manifest: id, language: 2, entry: 'brightness', value: 0.5000001 })
    expect(await workerSpace.run({ ...job, signals: { kick: 0 } })).toMatchObject({ value: 1e-7 })
    expect((await workerSpace.run({ ...job, entry: 'picture' })).shader).toMatch(/^sha256:/)
    expect((await localSpace.run({ ...job, entry: 'picture' })).shader).toBe(
      (await workerSpace.run({ ...job, entry: 'picture' })).shader,
    )
  }, 15000)
  it('checks the pin at each host and refuses to run a program', async () => {
    const { data, id } = await fixture()
    for (const host of [localSpace, workerSpace]) {
      await expect(host.run({ data, manifest: id, entry: 'public/screens/extra/index.html' })).rejects.toThrow(/entry/)
      await expect(host.run({ data, manifest: '', entry: 'brightness' })).rejects.toThrow(/digest/)
      await expect(host.run({ data, manifest: 'sha256:' + 'a'.repeat(64), entry: 'brightness' })).rejects.toThrow(
        /digest/,
      )
    }
  }, 15000)
})
