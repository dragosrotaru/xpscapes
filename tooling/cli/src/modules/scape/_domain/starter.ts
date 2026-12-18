import { header, inspect } from '../../../deps.ts'

/**
 * The first files of a new Scape: the title line of `scape.pal`, the starter entries of `content/` and the
 * `.gitignore`. The installed tool is one bundled file, so the entries are copies of the files in `content/` of
 * the repository. A test fails when the two differ.
 */

export type Language = 1 | 2

/** The starter entries, from the path in `content/` to the exact text of the file. */
export const STARTER: Readonly<Record<string, string>> = Object.freeze({
  'band/keys.pal': `(synth/dawn :notes (0 . . . 4 . . . 7 . . . 2 . . .) :gate 3 :hall 0.35 :level 0.45)
`,
  'control/glow.pal': `(swell)
`,
  'picture.pal': `(stack (oculus :panels 18 :eye (+ 0.1 (* 0.2 control/glow))) (rings :glow control/glow) (mist control/glow))
`,
  'synth/dawn.pal': `(synth
  (osc triangle :level 0.8)
  (osc sine :octave 1 :level control/glow)
  (env :attack 0.04 :decay 0.18 :sustain 0.45 :release 0.7))
`,
  'tempo.pal': `96
`,
  'words/swell.pal': `(define swell
  :length (bars 4)
  :depth (range 0 0.5 0.35 0.01)
  (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))
`,
})

/** `.scape-live/` holds the session words and the history of edits of one checkout. A package never holds it. */
export const GITIGNORE = 'releases/*.scape\n.DS_Store\n.scape-live/\n'

export const MAX_TITLE = 100

/** The starter entries by name, as the reader of the entries takes them: the path with no `.pal`. */
export function starterTexts(): Record<string, string> {
  const texts: Record<string, string> = Object.create(null)
  for (const [path, text] of Object.entries(STARTER)) texts[path.slice(0, -'.pal'.length)] = text
  return texts
}

/** The faults of the starter entries in a language, as `name: reason`. An empty list means that all of them play. */
export function starterFaults(language: Language): string[] {
  return Object.values(inspect(starterTexts(), {}, [], language).entries)
    .filter((entry) => entry.fault !== undefined || entry.missing.length > 0)
    .map((entry) => `${entry.name}: ${entry.fault ?? 'it reads ' + entry.missing.join(', ') + ', which is not here'}`)
}

/** A title from a folder name: each word starts with a capital letter. `my-first-scape` gives `My First Scape`. */
export function titleFromName(name: string): string {
  return name
    .split(/[\s_-]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * The reason why a title cannot go into `scape.pal`, or nothing when it can. The header reader is the reader of
 * language 1, which has no escapes in a text.
 */
export function titleProblem(title: string): string | undefined {
  if (!title.trim()) return 'The title is empty.'
  if ([...title].length > MAX_TITLE) return `The title is longer than ${MAX_TITLE} characters.`
  if (title !== title.trim()) return 'The title starts or ends with a space.'
  if (title.includes('"')) return 'The title holds a double quote.'
  if (title.includes('\\')) return 'The title holds a backslash.'
  if ([...title].some(isControl)) return 'The title holds a line break or a control character.'
  return undefined
}

/** A control character or a line break: U+0000 to U+001F, U+007F to U+009F, U+2028 and U+2029. */
function isControl(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
}

/**
 * The text of `scape.pal`. The header reader reads it back before the command writes it, so the file always gives
 * this title and this language.
 */
export function scapeText(title: string, language: Language): string {
  const problem = titleProblem(title)
  if (problem) throw Error(problem)
  const source = language === 1 ? `(scape "${title}")\n` : `(scape "${title}" :language 2)\n`
  const read = header(source)
  if (read.title !== title || read.language !== language)
    throw Error('The header reader gives another title or language for this text.')
  return source
}
