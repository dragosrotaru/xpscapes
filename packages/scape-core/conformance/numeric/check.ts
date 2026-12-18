/** Run with Node 24. Both readers receive the original source, including numeric spellings. */
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appleModel } from '../../src/modules/grammar/_domain/apple.ts'
import { generate } from '../../src/modules/grammar/_domain/model.ts'
import { publicIdea, readIdeas } from '../../src/modules/package/_domain/ideas.ts'
import { digest, pack, unpack } from '../../src/modules/package/_domain/package.ts'
import { inspect } from '../../src/modules/scape/_domain/inspect.ts'
import { evalNumber } from '../../src/modules/lisp/_domain/eval.ts'
import { LispError, parse } from '../../src/modules/lisp/_domain/parse.ts'

const corpus = JSON.parse(readFileSync(new URL('../../test-vectors/pal-corpus-v1.json', import.meta.url), 'utf8')) as {
  entries: { branch: string; path: string; sha256: string }[]
  blobs: Record<string, string>
}

function source(branch: string, name: string) {
  const entry = corpus.entries.find((e) => e.branch === 'scape/' + branch && e.path === 'content/' + name + '.pal')
  assert(entry, branch + '/' + name)
  const text = corpus.blobs[entry.sha256]
  assert(text)
  assert.equal(createHash('sha256').update(text).digest('hex'), entry.sha256)
  return text
}

function fraction(n: bigint, d: bigint) {
  let a = n
  let b = d
  while (b) [a, b] = [b, a % b]
  return `${n / a}/${d / a}`
}

const dir = mkdtempSync(join(tmpdir(), 'scape-numeric-'))
const reader = join(dir, 'numeric')

// NUL separates the expression and optional source files. No parsed values go to Rust.
function native(inputs: string[], bpm = 0) {
  assert(inputs.every((text) => !text.includes('\0')))
  return execFileSync(reader, [String(bpm)], {
    input: inputs.join('\0'),
    encoding: 'utf8',
    cwd: dir,
    env: { PATH: '' },
    timeout: 5000,
  }).trimEnd()
}

function scalar(text: string): string | number {
  let stage = 'parse'
  try {
    const form = parse(text)
    stage = 'value'
    const value = evalNumber(form, { signals: {}, lookup: () => undefined })
    return Number.isFinite(value) ? value : 'value'
  } catch (error) {
    if (!(error instanceof LispError)) throw error
    return stage
  }
}

const cases: [string, number | 'parse' | 'value'][] = [
  ['1e-7', 1e-7],
  ['-2.5E-12', -2.5e-12],
  ['5e-324', Number.MIN_VALUE],
  ['1.7976931348623157e308', Number.MAX_VALUE],
  ['-0.0', -0],
  ['(- 0)', -0],
  ['0.0000001', 1e-7],
  ['(+ .25 1. ; comment\n -1e-1)', 1.15],
  ['(mod -3 2)', 1],
  ['1e309', 'parse'],
  ['(+ 2', 'parse'],
  ['1 2', 'parse'],
  [')', 'parse'],
  ['; no form', 'parse'],
  ['+19', 'value'],
  ['1e-', 'value'],
  ['(/ 1 0)', 'value'],
  ['(/ 0 0)', 'value'],
  ['(* 1e308 2)', 'value'],
  ['(cos 1 2)', 'value'],
  ['(+)', 'value'],
  ['(unknown 1)', 'value'],
  ['missing', 'value'],
]

function trace(name: string, inputs: string[], bpm: number, anchors: Record<number, number>, tolerance = 0) {
  const [form, light, breath] = inputs.map((s) => parse(s))
  assert(form !== undefined)
  const lookup = (key: string) => (key === 'control/light' ? light : key === 'words/breath' ? breath : undefined)
  const rows = native(inputs, bpm).split('\n')
  assert.equal(rows.length, 129, name)
  let maxError = 0
  for (const [i, row] of rows.entries()) {
    const step = BigInt(i)
    const expectedTime = fraction(step * 60n, 4n * BigInt(bpm))
    const [bars, seconds, value] = row.split('\t')
    const label = `${name}, step ${i}`
    assert.equal(bars, fraction(step, 16n), label)
    assert.equal(seconds, expectedTime, label)
    const signals = { bars: i / 16, partbar: i / 16, step: i % 16, dream: 1 }
    const expected = evalNumber(form, { signals, lookup })
    if (i in anchors) assert(Math.abs(expected - anchors[i]!) <= tolerance, label + ' differs from the expected value')
    const actual = Number(value)
    assert(value && Number.isFinite(actual) && Number.isFinite(expected), label)
    const error = Math.abs(expected - actual)
    if (tolerance) assert(error <= tolerance, label + ' error ' + error)
    else assert.equal(actual, expected, label)
    maxError = Math.max(maxError, error)
  }
  process.stdout.write(`PASS ${name}, 129 steps at ${bpm} BPM, max error ${maxError}\n`)
}

// Establish the test before the model writes the expression. Every reader uses the same idea and test bytes.
async function proposal() {
  const prompt = 'Apply the sin operation to the bars signal.'
  const idea = await publicIdea({ text: prompt })
  const anchors = {
    0: 0,
    8: 0.479425538604203,
    16: 0.8414709848078965,
    32: 0.9092974268256817,
    64: -0.7568024953079282,
    128: 0.9893582466233818,
  }
  const trial = {
    kind: 'number-test',
    v: 1,
    idea: idea.id,
    entry: 'control/wave',
    stepsPerBar: 16,
    bpm: 137,
    anchors,
    tolerance: 1e-14,
  }
  const text = new TextEncoder()
  const bytes = text.encode(JSON.stringify(trial))
  const id = await digest(bytes)
  const result = await generate(appleModel(), prompt, 'number')
  const work = await pack(
    new Map([
      [idea.path, idea.bytes],
      ['statements/test-' + id.slice(7) + '.json', bytes],
      ['scape.pal', text.encode('(scape "A wave")')],
      ['content/' + trial.entry + '.pal', text.encode(result.source)],
    ]),
  )
  const item = await unpack(work.data, work.id)
  const [read] = await readIdeas(item.files)
  assert.equal(read?.id, trial.idea)
  const test = item.files.get('statements/test-' + id.slice(7) + '.json')
  assert(test)
  assert.equal(await digest(test), id)
  const code = item.files.get('content/' + trial.entry + '.pal')
  assert(code)
  const proposed = new TextDecoder('utf-8', { fatal: true }).decode(code)
  trace('public idea', [proposed], trial.bpm, trial.anchors, trial.tolerance)
  process.stdout.write(JSON.stringify({ idea: idea.id, test: id, expression: proposed, manifest: item.id }) + '\n')
}

try {
  execFileSync('rustc', ['--edition=2021', '-Dwarnings', join(import.meta.dirname, 'numeric.rs'), '-o', reader])
  for (const [text, expected] of cases) {
    assert.equal(scalar(text), expected, 'TypeScript ' + text)
    const actual = native([text])
    assert(actual.length > 0)
    assert.equal(typeof expected === 'number' ? Number(actual) : actual, expected, 'Rust ' + text)
  }
  process.stdout.write(`PASS ${cases.length} numeric and invalid inputs\n`)
  for (const branch of ['aurora', 'inhale']) {
    const veil = source(branch, 'synth/veil')
    const light = source(branch, 'control/light')
    const breath = branch === 'inhale' ? [source(branch, 'words/breath')] : []
    const cutoff = inspect({ 'synth/veil': veil }).entries['synth/veil']?.controls.find((c) => c.key === 'cutoff')
    assert(cutoff)
    const inputs = [veil.slice(cutoff.span.start, cutoff.span.end), light, ...breath]
    const anchors = branch === 'inhale' ? { 0: 480, 32: 1920, 64: 480 } : { 0: 1290, 32: 1290, 64: 1290 }
    trace(branch + ' cutoff', inputs, Number(source(branch, 'tempo')), anchors, 1e-9)
  }
  const piece = 'prove-you-exist-crescendo'
  trace('harmony', [source(piece, 'harmony')], 137, { 0: 0, 64: 5, 96: 3, 128: 0 })
  trace('space', [source(piece, 'space')], 137, { 112: 1, 120: 0, 128: 1 })
  trace(
    'trail turn',
    [source('horse-dream', 'look/trail-turn')],
    Number(source('horse-dream', 'tempo')),
    { 0: 0 },
    1e-14,
  )
  if (process.argv.includes('--on-device')) await proposal()
} finally {
  rmSync(dir, { recursive: true, force: true })
}
