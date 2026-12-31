import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LAYERS } from '@xpscapes/plugins'
import { compilePicture, compilePictureGlsl, MAX_IMAGES, type Scape } from './compile.ts'
import { CONSTANTS, GLSL_PLACES, OPS, PLACES, SIGNALS } from './ops.ts'
import { LispError, parse, type Ast } from './parse.ts'

const LIB_WGSL = readFileSync(join(import.meta.dirname, '../../../../../plugins/visuals/lib.wgsl'), 'utf8')
const LIB_GLSL = readFileSync(join(import.meta.dirname, '../../../../../plugins/visuals/lib.glsl'), 'utf8')
const STDLIB_DOC_PATH = join(import.meta.dirname, '../../../../../../docs/packages/scape-core/stdlib.md')
const FIRST_LIGHT_CONTENT = join(import.meta.dirname, '../../../../../../examples/first-light/content')
const CORPUS_PATH = join(import.meta.dirname, '../../../../test-vectors/pal-corpus-v1.json')

/** Minimal realistic GLSL ES 3.00 post-processing epilogue matching `post.wgsl` + WebGL 2 Y-axis convention. */
const POST_GLSL_STUB = `
out vec4 fragColor;

void main() {
  vec2 res = u.res_time.xy;
  vec2 frag = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  vec2 p = (frag - 0.5 * res) / res.y * 2.0;
  p.y = -p.y;
  vec3 col = root(p);
  vec2 trailUv = vec2(frag.x / res.x, 1.0 - frag.y / res.y);
  vec3 old = textureLod(lastFrame, trailUv, 0.0).rgb;
  col = mix(col, old, clamp(u.trail.x, 0.0, 0.985));
  fragColor = vec4(col, 1.0);
}
`

const GLSL_ES300_BUILTINS = new Set([
  // Type constructors
  'float',
  'int',
  'uint',
  'bool',
  'vec2',
  'vec3',
  'vec4',
  'ivec2',
  'ivec3',
  'ivec4',
  'uvec2',
  'uvec3',
  'uvec4',
  'bvec2',
  'bvec3',
  'bvec4',
  'mat2',
  'mat3',
  'mat4',
  // Angle & trig
  'radians',
  'degrees',
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'sinh',
  'cosh',
  'tanh',
  'asinh',
  'acosh',
  'atanh',
  // Exponential
  'pow',
  'exp',
  'log',
  'exp2',
  'log2',
  'sqrt',
  'inversesqrt',
  // Common
  'abs',
  'sign',
  'floor',
  'trunc',
  'round',
  'roundEven',
  'ceil',
  'fract',
  'mod',
  'modf',
  'min',
  'max',
  'clamp',
  'mix',
  'step',
  'smoothstep',
  'isnan',
  'isinf',
  // Geometric
  'length',
  'distance',
  'dot',
  'cross',
  'normalize',
  'faceforward',
  'reflect',
  'refract',
  // Matrix / Vector
  'matrixCompMult',
  'outerProduct',
  'transpose',
  'determinant',
  'inverse',
  'lessThan',
  'lessThanEqual',
  'greaterThan',
  'greaterThanEqual',
  'equal',
  'notEqual',
  'any',
  'all',
  'not',
  // Texture
  'texture',
  'textureLod',
  'textureSize',
  'texelFetch',
  'textureProj',
  'textureOffset',
  // Control keywords that precede `(`
  'if',
  'for',
  'while',
  'switch',
  'return',
  'layout',
])

const GLSL_ES300_RESERVED = new Set([
  'common',
  'partition',
  'active',
  'asm',
  'class',
  'union',
  'enum',
  'typedef',
  'template',
  'this',
  'packed',
  'goto',
  'inline',
  'noinline',
  'public',
  'static',
  'extern',
  'external',
  'interface',
  'long',
  'short',
  'double',
  'half',
  'fixed',
  'unsigned',
  'superp',
  'input',
  'output',
  'hvec2',
  'hvec3',
  'hvec4',
  'dvec2',
  'dvec3',
  'dvec4',
  'fvec2',
  'fvec3',
  'fvec4',
  'sampler3DRect',
  'filter',
  'sizeof',
  'cast',
  'namespace',
  'using',
  'row_major',
  'sample',
])

const WGSL_FORBIDDEN_PATTERNS: readonly [string, RegExp][] = [
  ['vec2f', /\bvec2f\b/],
  ['vec3f', /\bvec3f\b/],
  ['vec4f', /\bvec4f\b/],
  ['vec2i', /\bvec2i\b/],
  ['vec3i', /\bvec3i\b/],
  ['vec4i', /\bvec4i\b/],
  ['vec2u', /\bvec2u\b/],
  ['vec3u', /\bvec3u\b/],
  ['vec4u', /\bvec4u\b/],
  ['mat2x2f', /\bmat2x2f\b/],
  ['f32(', /\bf32\s*\(/],
  ['i32(', /\bi32\s*\(/],
  ['u32(', /\bu32\s*\(/],
  ['fn ', /\bfn\s+[A-Za-z_]/],
  ['let ', /\blet\s+[A-Za-z_]/],
  ['var ', /\bvar\s+[A-Za-z_]/],
  ['->', /->/],
  ['select(', /\bselect\s*\(/],
  ['atan2(', /\batan2\s*\(/],
  ['textureSample', /\btextureSample(?:Level)?\b/],
  ['WGSL attribute', /@(?:group|binding|vertex|fragment|builtin|location)\b/],
  ['non-finite JS literal', /\b(?:NaN|Infinity|undefined)\b/],
]

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n')
}

function isBalanced(code: string): boolean {
  const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' }
  const stack: string[] = []
  for (const ch of code) {
    if (ch === '(' || ch === '{' || ch === '[') stack.push(ch)
    else if (ch in pairs && stack.pop() !== pairs[ch]) return false
  }
  return stack.length === 0
}

/** Splits top-level comma-separated arguments inside `(...)` starting right after `(`. */
function countCallArgs(code: string, openIndex: number): number {
  let depth = 1
  let hasContent = false
  let commas = 0
  for (let i = openIndex + 1; i < code.length; i++) {
    const ch = code[i]
    if (ch === '(') {
      depth++
      hasContent = true
    } else if (ch === ')') {
      depth--
      if (depth === 0) return hasContent ? commas + 1 : 0
    } else if (ch === ',' && depth === 1) {
      commas++
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      hasContent = true
    }
  }
  return -1
}

type ParsedFn = {
  returnType: string
  name: string
  arity: number
  headerEnd: number
  body: string
}

/** Extracts top-level GLSL function definitions with exact bodies and parameter arities. */
function parseGlslFunctions(code: string): ParsedFn[] {
  const fns: ParsedFn[] = []
  const headerRe = /^(void|float|int|uint|bool|vec[234]|ivec[234]|uvec[234]|mat[234])\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm
  let match: RegExpExecArray | null
  while ((match = headerRe.exec(code)) !== null) {
    const returnType = match[1]!
    const name = match[2]!
    const openParen = match.index + match[0].length - 1
    let depth = 1
    let closeParen = -1
    for (let i = openParen + 1; i < code.length; i++) {
      if (code[i] === '(') depth++
      else if (code[i] === ')') {
        depth--
        if (depth === 0) {
          closeParen = i
          break
        }
      }
    }
    if (closeParen < 0) continue
    const params = code.slice(openParen + 1, closeParen).trim()
    const arity = params === '' ? 0 : params.split(',').filter((part) => part.trim() !== '').length
    let braceOpen = closeParen + 1
    while (braceOpen < code.length && /\s/.test(code[braceOpen]!)) braceOpen++
    if (code[braceOpen] !== '{') continue
    let braceDepth = 1
    let braceClose = -1
    for (let i = braceOpen + 1; i < code.length; i++) {
      if (code[i] === '{') braceDepth++
      else if (code[i] === '}') {
        braceDepth--
        if (braceDepth === 0) {
          braceClose = i
          break
        }
      }
    }
    if (braceClose < 0) continue
    fns.push({
      returnType,
      name,
      arity,
      headerEnd: braceOpen,
      body: code.slice(braceOpen + 1, braceClose),
    })
    headerRe.lastIndex = braceClose + 1
  }
  return fns
}

/** Parse top-level `fn name(arg1: T, ...)` signatures from `lib.wgsl`. */
function parseWgslFunctions(source: string): Map<string, number> {
  const map = new Map<string, number>()
  for (const match of source.matchAll(/^fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/gm)) {
    const params = match[2]!.trim()
    const count = params === '' ? 0 : params.split(',').filter((part) => part.trim() !== '').length
    map.set(match[1]!, count)
  }
  return map
}

/**
 * Structural GLSL ES 3.00 static validator checking:
 * - `#version 300 es` header & precision qualifiers
 * - balanced delimiters and zero trailing commas
 * - zero WGSL-only tokens and zero GLSL ES 3.10+ `layout(binding = ...)` qualifiers
 * - exact `layout(std140) uniform U { ... } u;` float layout matching `UNIFORM_FLOATS = 132`
 * - zero duplicate function names, strict define-before-use ordering, valid built-in/user calls & exact arity
 * - zero descending constant `smoothstep(hi, lo, ...)` calls (UB in GLSL ES 3.00)
 * - zero reserved GLSL ES 3.00 keywords used as local declarations
 */
function validateGlslEs300(source: string): { functions: Map<string, number>; uboFloats: number } {
  const firstLine = source.split('\n')[0]
  expect(firstLine).toBe('#version 300 es')
  expect(source.match(/#version\b/g)?.length).toBe(1)
  expect(source).toContain('precision highp float;')
  expect(source).toContain('precision highp sampler2DArray;')

  const code = stripComments(source)
  expect(isBalanced(code)).toBe(true)

  // GLSL ES 3.00 forbids trailing commas in parameter/argument lists.
  expect(code).not.toMatch(/,\s*[)\]]/)
  // GLSL ES 3.00 forbids `layout(binding = N)` (added in ES 3.10).
  expect(code).not.toMatch(/layout\s*\([^)]*\bbinding\s*=/)

  for (const [label, pattern] of WGSL_FORBIDDEN_PATTERNS) {
    const hit = pattern.exec(code)
    expect(hit, `Forbidden WGSL token "${label}" found in GLSL output: ${hit?.[0] ?? ''}`).toBeNull()
  }

  // Validate std140 UBO layout matches driver.ts UNIFORM_FLOATS = 132 exactly.
  const uboMatch = /layout\s*\(\s*std140\s*\)\s*uniform\s+U\s*\{([\s\S]*?)\}\s*u\s*;/.exec(code)
  expect(uboMatch).not.toBeNull()
  const fieldOffsets = new Map<string, number>()
  let floats = 0
  for (const rawLine of uboMatch![1]!.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const field = /^vec4\s+([A-Za-z_][A-Za-z0-9_]*)(?:\[(\d+)\])?\s*;$/.exec(line)
    expect(field, `Unexpected non-vec4 std140 UBO field: "${line}"`).not.toBeNull()
    const name = field![1]!
    const arrayLen = field![2] ? Number(field![2]) : 1
    fieldOffsets.set(name, floats)
    floats += 4 * arrayLen
  }
  expect(floats).toBe(132)
  expect(fieldOffsets.get('res_time')).toBe(0)
  expect(fieldOffsets.get('k')).toBe(48)
  expect(fieldOffsets.get('img')).toBe(80)
  expect(fieldOffsets.get('change')).toBe(128)

  // Validate all functions: uniqueness, define-before-use, known targets, exact user-function arities.
  const parsed = parseGlslFunctions(code)
  const declared = new Map<string, number>()
  for (const fn of parsed) {
    expect(declared.has(fn.name), `Duplicate GLSL function "${fn.name}"`).toBe(false)
    // Check every call inside the body refers only to built-ins or previously-declared functions.
    const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g
    let call: RegExpExecArray | null
    while ((call = callRe.exec(fn.body)) !== null) {
      const callee = call[1]!
      const openIdx = call.index + call[0].length - 1
      if (GLSL_ES300_BUILTINS.has(callee)) {
        if (callee === 'smoothstep') {
          const argSlice = fn.body.slice(openIdx + 1)
          const constEdges = /^\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*,\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*,/.exec(
            argSlice,
          )
          if (constEdges) {
            const e0 = Number(constEdges[1])
            const e1 = Number(constEdges[2])
            expect(e0, `Descending/equal smoothstep(${e0}, ${e1}, ...) in ${fn.name}`).toBeLessThan(e1)
          }
        }
        continue
      }
      expect(
        declared.has(callee),
        `Function "${fn.name}" calls undeclared or forward-referenced symbol "${callee}"`,
      ).toBe(true)
      const expectedArity = declared.get(callee)!
      const actualArity = countCallArgs(fn.body, openIdx)
      expect(
        actualArity,
        `Function "${fn.name}" calls "${callee}" with ${actualArity} args (expected ${expectedArity})`,
      ).toBe(expectedArity)
    }

    // Check no local declarations use GLSL ES 3.00 reserved keywords.
    for (const declMatch of fn.body.matchAll(
      /\b(?:float|int|uint|bool|vec[234]|ivec[234]|uvec[234]|mat[234])\s+([A-Za-z_][A-Za-z0-9_]*)\b/g,
    )) {
      expect(
        GLSL_ES300_RESERVED.has(declMatch[1]!),
        `Reserved GLSL ES 3.00 keyword "${declMatch[1]}" declared in ${fn.name}`,
      ).toBe(false)
    }

    declared.set(fn.name, fn.arity)
  }

  return { functions: declared, uboFloats: floats }
}

function makeScape(
  entries: Record<string, string> = {},
  opts: {
    images?: readonly string[]
    models?: readonly string[]
    videos?: readonly string[]
    words?: readonly string[]
  } = {},
): Scape {
  const forms = new Map(Object.entries(entries).map(([name, text]) => [name, parse(text)]))
  const imageSet = new Set(opts.images ?? ['assets/warrior', 'assets/poster'])
  const modelSet = new Set(opts.models ?? ['assets/statue'])
  const videoSet = new Set(opts.videos ?? ['assets/herd'])
  const wordSet = new Set(opts.words ?? ['peak', 'bpm'])
  return {
    lookup: (name) => forms.get(name),
    isImage: (name) => imageSet.has(name),
    isModel: (name) => modelSet.has(name),
    isVideo: (name) => videoSet.has(name),
    isWord: (name) => wordSet.has(name),
  }
}

function loadPalDir(dir: string, prefix = ''): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, item.name)
    if (item.isDirectory()) {
      Object.assign(entries, loadPalDir(full, prefix ? `${prefix}/${item.name}` : item.name))
    } else if (item.name.endsWith('.pal')) {
      const name = (prefix ? `${prefix}/${item.name}` : item.name).slice(0, -'.pal'.length)
      entries[name] = readFileSync(full, 'utf8').trim()
    }
  }
  return entries
}

function extractLispBlocks(markdown: string): { heading: string; code: string }[] {
  const blocks: { heading: string; code: string }[] = []
  let heading = 'top'
  let inBlock = false
  let buffer: string[] = []
  for (const line of markdown.split('\n')) {
    if (!inBlock && /^#{1,4}\s+/.test(line)) heading = line.replace(/^#{1,4}\s+/, '').trim()
    if (!inBlock && /^```(?:lisp|pal)\s*$/.test(line.trim())) {
      inBlock = true
      buffer = []
      continue
    }
    if (inBlock && /^```\s*$/.test(line.trim())) {
      blocks.push({ heading, code: buffer.join('\n').trim() })
      inBlock = false
      buffer = []
      continue
    }
    if (inBlock) buffer.push(line)
  }
  return blocks
}

describe('GLSL ES 3.00 library parity (`lib.glsl` vs `lib.wgsl`)', () => {
  it('defines every non-vertex helper and layer from lib.wgsl with exact arity and passes static GLSL ES 3.00 validation', () => {
    const wgslFns = parseWgslFunctions(LIB_WGSL)
    // Vertex shader `vs` is separate in WebGL 2; every fragment helper/layer must exist in `lib.glsl`.
    wgslFns.delete('vs')
    expect(wgslFns.size).toBeGreaterThanOrEqual(35)

    const { functions: glslFns, uboFloats } = validateGlslEs300(
      `${LIB_GLSL}\nvec3 root(vec2 p) {\n  return vec3(0.0);\n}\n${POST_GLSL_STUB}`,
    )
    expect(uboFloats).toBe(132)

    for (const [name, arity] of wgslFns) {
      expect(glslFns.has(name), `lib.glsl is missing function "${name}" from lib.wgsl`).toBe(true)
      expect(glslFns.get(name), `Arity mismatch for "${name}"`).toBe(arity)
    }

    // Extra GLSL-only parity helpers
    expect(glslFns.get('wgslMod')).toBe(2)
    expect(glslFns.get('smoothstepSafe')).toBe(3)

    // Exact sampler bindings tex0..tex11 + lastFrame
    for (let i = 0; i < MAX_IMAGES; i++) {
      expect(LIB_GLSL).toContain(`uniform highp sampler2DArray tex${i};`)
    }
    expect(LIB_GLSL).toContain('uniform highp sampler2D lastFrame;')
  })
})

describe('compilePictureGlsl — full OPS, SIGNALS, PLACES, CONSTANTS, and LAYERS parity', () => {
  it('compiles every op in OPS (all 40 ops) to valid GLSL ES 3.00 with zero WGSL leaks', () => {
    const scape = makeScape()
    const opNames = Object.keys(OPS)
    expect(opNames.length).toBeGreaterThanOrEqual(34)

    for (const name of opNames) {
      const op = OPS[name]!
      const args = Array.from({ length: op.min }, (_, i) => String((i + 1) * 0.25)).join(' ')
      const ast = parse(`(${name} ${args})`)

      const wgslPic = compilePicture(ast, scape, [], [])
      const glslPic = compilePictureGlsl(ast, scape, [], [])

      expect(glslPic.slots).toEqual(wgslPic.slots)
      expect(glslPic.images).toEqual(wgslPic.images)
      expect(glslPic.missing).toEqual(wgslPic.missing)
      expect(glslPic.glsl).toContain('vec3 root(vec2 p)')

      validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
    }

    // Spot-check key WGSL vs GLSL divergences in ops
    expect(compilePictureGlsl(parse('(smoothstep 0.5 0.0 r)'), scape, [], []).glsl).toContain(
      'smoothstepSafe(0.5, 0.0, length(p))',
    )
    expect(compilePictureGlsl(parse('(if (> x 0) 1 0)'), scape, [], []).glsl).toContain(
      '((((p.x > 0.0) ? 1.0 : 0.0) > 0.0) ? (1.0) : (0.0))',
    )
    expect(compilePictureGlsl(parse('(noise x y)'), scape, [], []).glsl).toContain('vnoise(vec2(p.x, p.y))')
    expect(compilePictureGlsl(parse('(sd-seg x y 0 0 1 1)'), scape, [], []).glsl).toContain(
      'sdSeg(vec2(p.x, p.y), vec2(0.0, 0.0), vec2(1.0, 1.0))',
    )
    // Verify WGSL output remains untouched for the same ops
    expect(compilePicture(parse('(smoothstep 0.5 0.0 r)'), scape, [], []).wgsl).toContain(
      'smoothstep(0.5, 0.0, length(p))',
    )
    expect(compilePicture(parse('(if (> x 0) 1 0)'), scape, [], []).wgsl).toContain(
      'select(0.0, 1.0, select(0.0, 1.0, p.x > 0.0) > 0.0)',
    )
  })

  it('compiles every signal in SIGNALS, every place in PLACES, and every constant in CONSTANTS', () => {
    const scape = makeScape()
    expect(Object.keys(GLSL_PLACES).toSorted()).toEqual(Object.keys(PLACES).toSorted())

    for (const signal of Object.keys(SIGNALS)) {
      const ast = parse(signal)
      const glslPic = compilePictureGlsl(ast, scape, [], [])
      expect(glslPic.glsl).toContain(SIGNALS[signal]!)
      validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
    }

    for (const place of Object.keys(PLACES)) {
      const ast = parse(place)
      const wgslPic = compilePicture(ast, scape, [], [])
      const glslPic = compilePictureGlsl(ast, scape, [], [])
      expect(wgslPic.wgsl).toContain(PLACES[place]!)
      expect(glslPic.glsl).toContain(GLSL_PLACES[place]!)
      validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
    }

    // Explicitly check `a` uses `atan` in GLSL and `atan2` in WGSL
    expect(compilePictureGlsl(parse('a'), scape, [], []).glsl).toContain('atan(p.y, p.x)')
    expect(compilePicture(parse('a'), scape, [], []).wgsl).toContain('atan2(p.y, p.x)')

    for (const constant of Object.keys(CONSTANTS)) {
      const glslPic = compilePictureGlsl(parse(constant), scape, [], [])
      validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
    }
  })

  it('compiles every single registered layer in LAYERS with 100% metadata parity and valid GLSL ES 3.00', () => {
    const scape = makeScape({
      'look/glow': '(+ 0.3 (* 0.5 kick))',
      'scene/bg': '(mosaic :tiles 24)',
    })

    const layerExamples: Record<string, string> = {
      stack: '(stack (mosaic) (mist look/glow) (steam 0.4))',
      mosaic: '(mosaic :tiles 20 :spin (* 0.3 time))',
      caldarium: '(caldarium :heat (+ 0.8 kick))',
      garden: '(garden :fold 0.9 :turn 0.4)',
      oculus: '(oculus :panels 18 :eye (+ 0.15 (* 0.1 kick)))',
      columns: '(columns look/glow :width 0.12 :glow 1.2)',
      mist: '(mist look/glow)',
      steam: '(steam 0.6)',
      shade: '(shade (+ 0.2 (* 0.6 r)) (ease level))',
      rgb: '(rgb 0.9 0.4 0.2 (fill (sd-circle x y 0.4) 0.01))',
      light: '(light (* kick (stroke (sd-ring x y 0.5 0.02) 0.01)))',
      add: '(add (particles :count 24))',
      fade: '(fade (* 0.5 (+ 1 (sin a))) (garden))',
      bright: '(bright (+ 1.0 kick) (oculus))',
      blend: '(blend (ease beat) (mosaic) (caldarium))',
      image: '(image assets/warrior :frame (* 8 beat) :repeat 1 :tint 0.5 :ink 0)',
      model: '(model assets/statue :turn (* 0.5 time) :tilt 0.2 :light 0.7 :tint kick)',
      video: '(video assets/herd :speed (+ 1 (* 0.2 kick)) :tint 0.3 :repeat 0)',
      text: '(text "BAR {}" :value (+ 1 (floor bars)) :digits 0 :size 0.14 :align 0 :weight 700 :mono 1 :box 0.8 :tint kick :repeat 0)',
      field: '(field :herd assets/warrior :count 4 :dusk peak :along (* 2 time))',
      ocean: '(ocean :swell (+ 1 low) :dusk 0.4)',
      land: '(land :seed 4 :peaks 1.2 :rough 0.6 :water 0.3 :snow 0.5 :green (- 1 kick))',
      mandel: '(mandel :zoom (* 0.2 time) :shift 0.1)',
      julia: '(julia :cx -0.7 :cy 0.27 :zoom 0.5)',
      bulb: '(bulb :power 8 :turn (* 0.3 time) :tilt 0.2 :far 2.4 :shift 0.2)',
      sponge: '(sponge :forward (* 0.6 time) :twist 0.15 :shift 0.1)',
      particles: '(particles :count 48 :speed (+ 0.5 bass) :size 0.025 :spread 1.1 :drift 0.4 :glow 0.8 :seed 3)',
      stars: '(stars :density 1.4 :speed 0.5 :twinkle 0.7 :warp (+ 0.2 rise) :seed 7)',
      ribbons: '(ribbons :count 6 :amp 0.35 :freq 2.2 :speed 0.7 :width 0.025 :glow 0.9)',
      grid: '(grid :scale 8 :tilt 0.65 :speed 0.5 :glow (+ 0.8 kick) :width 0.03)',
      tint: '(tint 0.75 (image assets/poster))',
      hue: '(hue (* 0.1 time) (mosaic))',
      zoom: '(zoom (+ 0.8 (* 0.3 kick)) (garden))',
      rotate: '(rotate (* 0.2 time) (oculus))',
      kaleid: '(kaleid 6 (mosaic))',
      swirl: '(swirl (* 0.5 (sin time)) (caldarium))',
      warp: '(warp (+ 0.2 (* 0.4 low)) (mosaic))',
      tile: '(tile 3 (oculus))',
      pixel: '(pixel 32 (garden))',
      move: '(move 0.1 -0.2 (image assets/warrior))',
      mirror: '(mirror (ribbons))',
      bloom: '(bloom (oculus) :amount (+ 0.4 look/glow) :threshold 0.55 :radius 0.03)',
      aberration: '(aberration (mosaic) :amount (+ 0.01 (* 0.02 kick)) :angle (* 0.5 time))',
      vignette: '(vignette (caldarium) :amount 0.6 :softness 0.5)',
      grade: '(grade (garden) :contrast 1.15 :saturation 1.2 :lift 0.02 :gamma 1.05 :gain 1.1)',
      strobe: '(strobe (ribbons) :amount (* 0.5 kick) :rate 10)',
      rings: '(rings :speed 0.5 :glow look/glow)',
    }

    // Guarantee EVERY registered layer in LAYERS is explicitly covered.
    expect(Object.keys(layerExamples).toSorted()).toEqual(Object.keys(LAYERS).toSorted())

    for (const [layerName, source] of Object.entries(layerExamples)) {
      const ast = parse(source)
      const wgslSlots: string[] = []
      const wgslImages: string[] = []
      const glslSlots: string[] = []
      const glslImages: string[] = []

      const wgslPic = compilePicture(ast, scape, wgslSlots, wgslImages)
      const glslPic = compilePictureGlsl(ast, scape, glslSlots, glslImages)

      expect(glslPic.slots, `${layerName}: slots mismatch`).toEqual(wgslPic.slots)
      expect(glslPic.images, `${layerName}: images mismatch`).toEqual(wgslPic.images)
      expect(glslPic.models, `${layerName}: models mismatch`).toEqual(wgslPic.models)
      expect(glslPic.videos, `${layerName}: videos mismatch`).toEqual(wgslPic.videos)
      expect(glslPic.texts, `${layerName}: texts mismatch`).toEqual(wgslPic.texts)
      expect(glslPic.missing, `${layerName}: missing mismatch`).toEqual(wgslPic.missing)

      validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
    }

    // Also test `(field)` without `:herd` (uses `tex0, vec4(1.0), 0.0`).
    const plainField = compilePictureGlsl(parse('(field)'), scape, [], [])
    expect(plainField.glsl).toContain('tex0, vec4(1.0), 0.0')
    validateGlslEs300(`${LIB_GLSL}\n${plainField.glsl}\n${POST_GLSL_STUB}`)

    // Also test legacy WGSL-only plugin (`rings`) with GLSL ternary + `atan` expressions.
    const ringsComplex = compilePictureGlsl(parse('(rings :speed (+ 0.1 (> kick 0.5)) :glow (* a 0.2))'), scape, [], [])
    expect(ringsComplex.glsl).toContain('float phase =')
    expect(ringsComplex.glsl).toContain('float band =')
    expect(ringsComplex.glsl).toContain('atan(p.y, p.x)')
    validateGlslEs300(`${LIB_GLSL}\n${ringsComplex.glsl}\n${POST_GLSL_STUB}`)
  })

  it('matches compilePicture on tolerant missing mode, bare media names, 12 texture slots, and identical fault messages', () => {
    const scape = makeScape({ loop: '(stack loop)' })
    const tolerantSrc =
      '(stack (mosaic) (image assets/gone) (model assets/gone2) (video assets/gone3) assets/gone4 assets/warrior assets/statue assets/herd)'

    const wgslRes = compilePicture(parse(tolerantSrc), scape, [], [], { missing: 'empty' })
    const glslRes = compilePictureGlsl(parse(tolerantSrc), scape, [], [], { missing: 'empty' })

    expect(glslRes.missing).toEqual(wgslRes.missing)
    expect(glslRes.images).toEqual(wgslRes.images)
    expect(glslRes.models).toEqual(wgslRes.models)
    expect(glslRes.videos).toEqual(wgslRes.videos)
    expect(glslRes.glsl).toContain('return vec4(0.0);')
    validateGlslEs300(`${LIB_GLSL}\n${glslRes.glsl}\n${POST_GLSL_STUB}`)

    // Full 12-texture budget (tex0..tex11)
    const twelve = `(stack ${Array.from({ length: MAX_IMAGES }, (_, i) => `(text "CARD ${i}")`).join(' ')})`
    const fullGlsl = compilePictureGlsl(parse(twelve), scape, [], [])
    expect(fullGlsl.images).toHaveLength(12)
    expect(fullGlsl.glsl).toContain('imageLayer(p, tex0, u.img[0],')
    expect(fullGlsl.glsl).toContain('imageLayer(p, tex11, u.img[11],')
    validateGlslEs300(`${LIB_GLSL}\n${fullGlsl.glsl}\n${POST_GLSL_STUB}`)

    // Exact fault message parity
    for (const bad of [
      '(stak (mosaic))',
      '(mosaic :size 3)',
      '(image assets/none)',
      '(model assets/statue :turn x)',
      '(text "HI" :size r)',
      '(mist nope)',
      'loop',
    ]) {
      let wgslErr = ''
      let glslErr = ''
      try {
        compilePicture(parse(bad), scape, [], [])
      } catch (e) {
        expect(e).toBeInstanceOf(LispError)
        wgslErr = (e as Error).message
      }
      try {
        compilePictureGlsl(parse(bad), scape, [], [])
      } catch (e) {
        expect(e).toBeInstanceOf(LispError)
        glslErr = (e as Error).message
      }
      expect(wgslErr).not.toBe('')
      expect(glslErr).toBe(wgslErr)
    }
  })

  it('compiles examples/first-light/content/picture.pal (including rings plugin and words) cleanly to GLSL ES 3.00', () => {
    const entries = loadPalDir(FIRST_LIGHT_CONTENT)
    expect(entries.picture).toBeDefined()
    const scape = makeScape(entries, { images: [], models: [], videos: [], words: [] })

    const targets = ['picture', ...Object.keys(entries).filter((k) => k.startsWith('scene/'))]
    for (const entry of targets) {
      const ast = parse(entries[entry]!)
      const wgslPic = compilePicture(ast, scape, [], [])
      const glslPic = compilePictureGlsl(ast, scape, [], [])

      expect(glslPic.missing).toEqual([])
      expect(glslPic.slots).toEqual(wgslPic.slots)
      expect(glslPic.images).toEqual(wgslPic.images)
      expect(glslPic.models).toEqual(wgslPic.models)
      expect(glslPic.videos).toEqual(wgslPic.videos)
      expect(glslPic.texts).toEqual(wgslPic.texts)

      validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
    }
  })

  it('compiles all portable stdlib templates in docs/packages/scape-core/stdlib.md with 100% parity', () => {
    const markdown = readFileSync(STDLIB_DOC_PATH, 'utf8')
    const blocks = extractLispBlocks(markdown)
    expect(blocks.length).toBeGreaterThanOrEqual(9)

    const emptyScape = makeScape({}, { images: [], models: [], videos: [], words: [] })
    for (const block of blocks) {
      const ast = parse(block.code)
      const wgslPic = compilePicture(ast, emptyScape, [], [])
      const glslPic = compilePictureGlsl(ast, emptyScape, [], [])

      expect(glslPic.missing, block.heading).toEqual([])
      expect(glslPic.slots, block.heading).toEqual(wgslPic.slots)
      expect(glslPic.images, block.heading).toEqual(wgslPic.images)
      expect(glslPic.models, block.heading).toEqual(wgslPic.models)
      expect(glslPic.videos, block.heading).toEqual(wgslPic.videos)
      expect(glslPic.texts, block.heading).toEqual(wgslPic.texts)

      validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
    }
  })

  it('compiles every picture and scene/* entry across all 15 Scapes in pal-corpus-v1.json with 100% parity', () => {
    type Corpus = { blobs: Record<string, string>; entries: { branch: string; path: string; sha256: string }[] }
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as Corpus
    const branches = new Map<string, Record<string, string>>()
    for (const entry of corpus.entries) {
      if (!entry.path.startsWith('content/') || !entry.path.endsWith('.pal')) continue
      const texts = branches.get(entry.branch) ?? {}
      texts[entry.path.slice('content/'.length, -'.pal'.length)] = corpus.blobs[entry.sha256]!.trim()
      branches.set(entry.branch, texts)
    }
    expect(branches.size).toBe(15)

    let compiledCount = 0
    for (const [branch, texts] of branches) {
      const forms = new Map<string, Ast>()
      for (const [name, text] of Object.entries(texts)) {
        try {
          forms.set(name, parse(text))
        } catch {
          /* Ignore invalid corpus entries */
        }
      }
      // Infer song part names from `song` entry if present, as the driver does.
      const songParts = new Set<string>()
      const songAst = forms.get('song')
      if (Array.isArray(songAst)) {
        for (const item of songAst.slice(1)) {
          if (Array.isArray(item) && item[0] === 'part' && typeof item[1] === 'string') {
            songParts.add(item[1])
          }
        }
      }
      const scape: Scape = {
        lookup: (name) => forms.get(name),
        isImage: () => false,
        isModel: () => false,
        isVideo: () => false,
        isWord: (name) => songParts.has(name),
      }
      const visualEntries = [...forms.keys()].filter((name) => name === 'picture' || name.startsWith('scene/'))
      for (const entryName of visualEntries) {
        const ast = forms.get(entryName)!
        let wgslPic: ReturnType<typeof compilePicture>
        try {
          wgslPic = compilePicture(ast, scape, [], [], { missing: 'empty' })
        } catch {
          // If the corpus entry depends on an unbundled custom word/media, skip only if WGSL also rejects it.
          expect(() => compilePictureGlsl(ast, scape, [], [], { missing: 'empty' })).toThrow()
          continue
        }
        const glslPic = compilePictureGlsl(ast, scape, [], [], { missing: 'empty' })
        expect(glslPic.slots, `${branch}:${entryName} slots`).toEqual(wgslPic.slots)
        expect(glslPic.images, `${branch}:${entryName} images`).toEqual(wgslPic.images)
        expect(glslPic.models, `${branch}:${entryName} models`).toEqual(wgslPic.models)
        expect(glslPic.videos, `${branch}:${entryName} videos`).toEqual(wgslPic.videos)
        expect(glslPic.texts, `${branch}:${entryName} texts`).toEqual(wgslPic.texts)
        expect(glslPic.missing, `${branch}:${entryName} missing`).toEqual(wgslPic.missing)

        validateGlslEs300(`${LIB_GLSL}\n${glslPic.glsl}\n${POST_GLSL_STUB}`)
        compiledCount++
      }
    }
    expect(compiledCount).toBeGreaterThanOrEqual(20)
  })
})
