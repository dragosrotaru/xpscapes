import { describe, expect, it } from 'vitest'
import { compilePicture } from './compile.ts'
import { evalNumber, patternAt, REST, type Scope } from './eval.ts'
import { LispError, parse, show, type Ast } from './parse.ts'

function scope(entries: Record<string, string> = {}, signals: Record<string, number> = {}): Scope {
  const forms = new Map(Object.entries(entries).map(([name, text]) => [name, parse(text)]))
  return { signals, lookup: (name) => forms.get(name) }
}

describe('parse', () => {
  it('reads numbers, words, texts and lists', () => {
    expect(parse('(stack scene (mist .5) "a b") ; note')).toEqual(['stack', 'scene', ['mist', 0.5], { text: 'a b' }])
    expect(parse('-2')).toBe(-2)
    expect(parse('c#')).toBe('c#')
  })

  it('keeps "." and "-" as words', () => {
    expect(parse('(x . . -)')).toEqual(['x', '.', '.', '-'])
  })

  it('refuses a file that is empty, not closed, or has two forms', () => {
    expect(() => parse('  ; only a note')).toThrow(LispError)
    expect(() => parse('(a (b)')).toThrow(LispError)
    expect(() => parse('1 2')).toThrow(LispError)
  })

  it('writes a form back', () => {
    expect(show(parse('(+ 1 (* 2 kick))'))).toBe('(+ 1 (* 2 kick))')
  })
})

describe('evalNumber', () => {
  it('computes with the music and with other entries', () => {
    const s = scope({ 'look/mist': '(* 2 kick)', glow: 'look/mist' }, { kick: 0.25 })
    expect(evalNumber(parse('(+ 1 glow)'), s)).toBe(1.5)
    expect(evalNumber(parse('(if (> kick 0.5) 1 (- 3))'), s)).toBe(-3)
    expect(evalNumber(parse('(mod -1 4)'), s)).toBe(3)
  })

  it('gives 0 for a music word that the caller does not have', () => {
    expect(evalNumber(parse('clap'), scope())).toBe(0)
  })

  it('names the fault', () => {
    expect(() => evalNumber(parse('(+ 1 nope)'), scope())).toThrow('"nope" is not a known word.')
    expect(() => evalNumber(parse('(mosaic)'), scope())).toThrow('"mosaic" is not a number function.')
    expect(() => evalNumber(parse('a'), scope({ a: 'b', b: 'a' }))).toThrow('loop')
    expect(() => evalNumber(parse('constructor'), scope())).toThrow('not a known word')
  })
})

describe('patternAt', () => {
  it('reads a row of steps and repeats a short one', () => {
    const row = parse('(x . .)')
    expect([0, 1, 2, 3].map((step) => patternAt(row, step, scope()))).toEqual([1, REST, REST, 1])
    expect(patternAt(parse('(. 3 . 5)'), 1, scope())).toBe(3)
  })

  it('reads a rule with the word step', () => {
    const rule = parse('(if (= (mod step 4) 0) 1 0)')
    expect([0, 1, 4].map((step) => patternAt(rule, step, scope()))).toEqual([1, 0, 1])
  })

  it('follows the name of another entry', () => {
    expect(patternAt(parse('pattern/1/kick'), 0, scope({ 'pattern/1/kick': '(x .)' }))).toBe(1)
  })
})

describe('compilePicture', () => {
  const entries: Record<string, string> = {
    scene: 'scene/mosaic',
    'scene/mosaic': '(mosaic :tiles 20)',
    'look/mist': '(+ 0.2 kick)',
  }
  const forms = new Map(Object.entries(entries).map(([name, text]) => [name, parse(text)]))
  const lookup = (name: string): Ast | undefined => forms.get(name)
  const theShow = {
    lookup,
    isImage: (name: string) => name === 'assets/warrior',
    isModel: (name: string) => name === 'assets/statue',
    isVideo: (name: string) => name === 'assets/herd',
    isWord: (name: string) => name === 'peak',
  }

  it('makes one function for each layer and a root', () => {
    const { wgsl } = compilePicture(parse('(stack scene (kaleid 6 (garden)) (mist look/mist))'), theShow, [], [])
    expect(wgsl).toContain('mosaic(p, 20.0, (0.2 * u.res_time.z))')
    expect(wgsl).toContain('(kaleid(p, 6.0))')
    expect(wgsl).toContain('fn root(p: vec2f) -> vec3f')
  })

  it('gives an entry a slot and keeps it for the next picture', () => {
    const slots: string[] = []
    expect(compilePicture(parse('(mist look/mist)'), theShow, slots, []).wgsl).toContain('mistLayer(p, u.k[0].x)')
    expect(slots).toEqual(['look/mist'])
    forms.set('glow', 0.5)
    expect(compilePicture(parse('(stack (mist glow) (steam look/mist))'), theShow, slots, []).wgsl).toContain(
      'u.k[0].y',
    )
    expect(slots).toEqual(['look/mist', 'glow'])
  })

  it('takes a number as a shade, with the position', () => {
    expect(compilePicture(parse('(sin (* 10 r))'), theShow, [], []).wgsl).toContain('pal(sin((10.0 * length(p))))')
  })

  it('gives an image a texture and keeps it for the next picture', () => {
    const images: string[] = []
    const { wgsl } = compilePicture(
      parse('(zoom 0.5 (image assets/warrior :ink 1 :frame (* 8 beat)))'),
      theShow,
      [],
      images,
    )
    expect(wgsl).toContain('imageLayer(p, tex0, u.img[0], (8.0 * u.beat.x), 0.0, 0.0, 1.0)')
    expect(images).toEqual(['assets/warrior'])
    expect(compilePicture(parse('(stack (mosaic) assets/warrior)'), theShow, [], images).wgsl).toContain('tex0')
    expect(() => compilePicture(parse('(image assets/none)'), theShow, [], [])).toThrow('is not an image')
  })

  it('gives each use of a model a texture and the forms that turn it', () => {
    const images: string[] = []
    const picture = compilePicture(
      parse('(stack (model assets/statue :turn (* 0.5 time) :tint kick) (zoom 0.5 assets/statue))'),
      theShow,
      [],
      images,
    )
    expect(picture.wgsl).toContain('imageLayer(p, tex0, u.img[0], 0.0, 0.0, u.hits.x, 0.0)')
    expect(picture.models.map((use) => [use.index, use.name, use.turn])).toEqual([
      [0, 'assets/statue', ['*', 0.5, 'time']],
      [1, 'assets/statue', 0],
    ])
    expect(() => compilePicture(parse('(model assets/statue :turn x)'), theShow, [], [])).toThrow(
      'does not use the position',
    )
    expect(() => compilePicture(parse('(model assets/warrior)'), theShow, [], [])).toThrow('is not a 3D model')
  })

  it('compiles a video, the 3D worlds and a number that is not an entry', () => {
    const picture = compilePicture(
      parse(
        '(stack (field :herd assets/warrior :count 4 :dusk peak) (hue (* 0.1 bars) (video assets/herd :speed (+ 1 kick))) (ocean :swell 2))',
      ),
      theShow,
      [],
      [],
    )
    expect(picture.wgsl).toContain(
      'fieldLayer(p, vec2f(0.0, (3.0 * u.res_time.z)), 1.7, vec3f(0.0, 0.0, 0.0), u.k[0].x, tex0, u.img[0], 4.0,',
    )
    expect(picture.wgsl).toContain(
      'oceanLayer(p, vec3f((1.5 * u.res_time.z), 1.5, -1.5), vec3f(0.5, 0.0, 0.0), 0.0, 2.0)',
    )
    expect(picture.slots).toEqual(['peak'])
    expect(picture.videos.map((use) => [use.index, use.name])).toEqual([[1, 'assets/herd']])
    expect(() => compilePicture(parse('(video assets/statue)'), theShow, [], [])).toThrow('is not a video')
  })

  it('compiles a generated land and the fractals', () => {
    const picture = compilePicture(
      parse(
        '(stack (land :seed 4 :green (- 1 kick) :water 0) (mandel :zoom (* 0.2 time)) (julia :cx 0.3) (sponge :twist 0.2) (bulb :power 6 :turn 1))',
      ),
      theShow,
      [],
      [],
    )
    expect(picture.wgsl).toContain(
      'landLayer(p, vec2f(0.0, (8.0 * u.res_time.z)), 6.0, vec3f(0.0, 0.0, 0.0), 0.0, vec4f(4.0, 1.0, 0.5, 0.0), vec2f(0.6, (1.0 - u.hits.x)))',
    )
    expect(picture.wgsl).toContain(
      'fractalLayer(p, vec2f(-0.7436439, 0.1318259), (0.2 * u.res_time.z), 0.0, vec2f(0.0), 0.0, 0.0)',
    )
    expect(picture.wgsl).toContain('fractalLayer(p, vec2f(0.0, 0.0), 0.0, 0.0, vec2f(0.3, 0.156), 1.0, 0.0)')
    expect(picture.wgsl).toContain('spongeLayer(p, (0.5 * u.res_time.z), vec3f(0.0, 0.0, 0.0), 0.2, 0.0)')
    expect(picture.wgsl).toContain('bulbLayer(p, 6.0, vec2f(1.0, 0.3), 2.6, 0.0)')
    expect(() => compilePicture(parse('(land :trees 1)'), theShow, [], [])).toThrow('"land" has no ":trees"')
  })

  it('names the fault', () => {
    expect(() => compilePicture(parse('(stak (mosaic))'), theShow, [], [])).toThrow('"stak" is not a layer')
    expect(() => compilePicture(parse('(mosaic :size 3)'), theShow, [], [])).toThrow('has no ":size"')
    expect(() => compilePicture(parse('(zoom scene (garden))'), theShow, [], [])).toThrow('is a layer')
    forms.set('loop', ['stack', 'loop'])
    expect(() => compilePicture(parse('loop'), theShow, [], [])).toThrow('names itself')
  })
})
