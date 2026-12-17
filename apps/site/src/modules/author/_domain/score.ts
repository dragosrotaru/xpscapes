import {
  isList,
  isText,
  parse,
  print,
  type Ast,
} from '../../../../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import { validate, type Scene, type Story } from './tools.ts'

const version = 'xp/story/1'
const words = (text: string) => ({ text })
const read = (x: Ast | undefined) => (x !== undefined && isText(x) ? x.text : undefined)

/** A story is data in the Scape language. Opening it never loads a program. */
export function readScore(text: string) {
  const form = parse(text, { language: 2 })
  if (!isList(form) || read(form[0]) !== version) throw Error('Choose an XP story.')
  const index = form[2]
  const mode = read(form[3])
  const guided = mode === 'guided' || mode === 'memory'
  const scenes = form.slice(guided ? 4 : 3).map((row) => {
    if (!isList(row) || row.length !== 8) throw Error('Invalid scene.')
    const [title, line, world, tempo, light, pulse, space, melody] = row
    return { title: read(title), line: read(line), world: read(world), tempo, light, pulse, space, melody }
  })
  const story = validate({ title: read(form[1]), scenes })
  if (typeof index !== 'number' || !Number.isInteger(index) || !scenes[index]) throw Error('Invalid opening scene.')
  if (guided && scenes.length !== 4) throw Error('The guided story needs four scenes.')
  return { story, index, guided }
}

export function writeScore(story: Story, index: number, guided = false) {
  const { title, scenes } = validate(story)
  if (!Number.isInteger(index) || !scenes[index]) throw Error('Invalid opening scene.')
  return print(
    [
      words(version),
      words(title),
      index,
      ...(guided ? [words('guided')] : []),
      ...scenes.map((s) => [
        words(s.title),
        words(s.line),
        words(s.world),
        s.tempo,
        s.light,
        s.pulse,
        s.space,
        s.melody,
      ]),
    ],
    2,
  )
}

// Replace only the notes of the lead. The patch, effects and performance expressions stay intact.
export function lead(source: Ast, scene: Scene) {
  if (!isList(source)) throw Error('Missing lead.')
  const pos = source.indexOf(':notes')
  if (pos < 1) throw Error('Missing notes.')
  const next = [...source]
  next[pos + 1] = scene.melody.map((n) => (n === -1 ? '.' : n))
  return print(next, 2)
}

export const palette = {
  stone: ['#0c0916', '#392897', '#ff168f', '#c1ff00'],
  flood: ['#020917', '#074474', '#12badd', '#ceffff'],
  ark: ['#0a1524', '#674233', '#ff9e46', '#d5ff38'],
  signal: ['#100007', '#6f0a15', '#fe3d10', '#ffd272'],
  bloom: ['#02110c', '#026954', '#6fffb3', '#ffe489'],
}
