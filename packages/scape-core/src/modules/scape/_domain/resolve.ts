import { CONSTANTS, OPS, PLACES, SIGNALS } from '../../lisp/_domain/ops.ts'
import { isList, parse, print, type Ast, type Language } from '../../lisp/_domain/parse.ts'
import { TRACKS } from './state.ts'
import { usage } from './capabilities.ts'

/**
 * What an entry of a Scape depends on, by one set of rules for the board, the export and the closure.
 *
 * An entry depends on three kinds of names:
 * - `reads`: the entries and the files that its form names. An export copies them.
 * - `context`: the entries that the player reads by a convention of their name when it plays this entry, as
 *   `key` for a note. The Scape that plays the entry gives them. They are part of what the entry does.
 * - `signals`: the numbers that the music makes, as `kick`, and the parts of the song. The band of the Scape
 *   that plays the entry makes them.
 *
 * The evaluator ([[../lisp/eval.ts]]) and the compiler ([[../lisp/compile.ts]]) resolve a word in this order:
 * a number of the music, a constant, a place of the pixel (picture only), an entry, a word definition. The
 * functions here use the same order, and the tests check them against the corpus of the Scapes.
 */

/** The version of the rules in this file. Change it when a rule changes, so that old closures stay apart. */
export const RULES = 1

/** The sound settings that each note and each step reads ([[../live/sound.ts]] `readSound`, `tempoOf`). */
const SOUND = ['key', 'scale', 'tempo', 'swing']

/** The entries of the look that the picture reads on each frame ([[../visual/driver.ts]]). */
const LOOK = [
  'look/palette',
  'look/change',
  'look/delay',
  'look/speed',
  'look/intensity',
  'look/colour',
  'look/warp',
  'look/flash',
  'look/trail',
  'look/melt',
  'look/trail-zoom',
  'look/trail-turn',
]

/** The palette when `look/palette` names none ([[../visual/driver.ts]]). */
const DEFAULT_PALETTE = 'wine'

/** The words of the music that the song makes: each part, and its place. */
const SONG_WORDS = ['part', 'partbar', 'song', 'songbar']

export type Texts = Readonly<Record<string, string>>

export type WordKind = 'signal' | 'constant' | 'place' | 'entry' | 'unknown'

/**
 * What a bare word in a number form means, in the order of [[../lisp/eval.ts]]: a number of the music or a part
 * of the song, a constant, an entry. `place` is a word of the pixel, which only the picture has.
 */
export function wordKind(word: string, isEntry: (name: string) => boolean, song: ReadonlySet<string>): WordKind {
  if (word in SIGNALS || song.has(word)) return 'signal'
  if (word in CONSTANTS) return 'constant'
  if (word in PLACES) return 'place'
  return isEntry(word) ? 'entry' : 'unknown'
}

/**
 * The entries that no bare word can read, because a number of the music, a part of the song or a constant has
 * the same name. The evaluator and the compiler differ for a part of the song: the compiler reads the entry.
 * A test checks that no Scape of the corpus has such a name.
 */
export function shadowed(names: Iterable<string>, song: ReadonlySet<string>): string[] {
  // The entry `song` defines the parts. The player reads it by its name, never as a bare word.
  return [...names]
    .filter((name) => name !== 'song' && (name in SIGNALS || name in CONSTANTS || song.has(name)))
    .toSorted()
}

/** The words of the song of a Scape: each part, as `peak`, and the four words of its place. */
export function songWords(lookup: (name: string) => Ast | undefined): Set<string> {
  const words = new Set(SONG_WORDS)
  const song = lookup('song')
  if (song !== undefined && isList(song))
    for (const part of song) if (isList(part) && typeof part[0] === 'string') words.add(part[0])
  return words
}

/** Names in the expression, including a missing asset or named entry. Never treat a quoted string as a link. */
export function namesIn(ast: Ast, names: ReadonlySet<string>, numeric = false, locals = new Set<string>()): string[] {
  const found = new Set<string>()
  function visit(value: Ast) {
    if (typeof value === 'string') {
      if (
        locals.has(value) ||
        value.startsWith(':') ||
        value in SIGNALS ||
        value in CONSTANTS ||
        value === 'step' ||
        value === '/'
      )
        return
      if (names.has(value) || (value.includes('/') && value !== '/') || (numeric && !(value in PLACES)))
        found.add(value)
    } else if (isList(value)) {
      const op = value[0]
      if (typeof op === 'string' && op.startsWith('synth/')) found.add(op)
      const call = typeof op === 'string' && !(op in OPS) && numeric && /^[a-z][a-z0-9_-]*$/.test(op)
      if (call) found.add('words/' + op)
      const start = typeof op === 'string' && (!numeric || op in OPS || call) ? 1 : 0
      for (let i = start; i < value.length; i++) {
        // Shape names, part names and waveforms have their own namespaces.
        if ((i === 1 && (op === 'osc' || op === 'filter')) || value[i - 1] === ':in') continue
        visit(value[i]!)
      }
    }
  }
  visit(ast)
  return [...found].toSorted()
}

/** The one word of an entry that holds a word, as `look/palette` holds `wine`. */
function wordIn(form: Ast | undefined): string | undefined {
  return typeof form === 'string' ? form : undefined
}

/**
 * The names that the form of an entry gives by a convention of its own name: the leaf of a palette in
 * `look/palette` and in `journey`. A sound file in `voice/<track>` has a slash, so `namesIn` finds it.
 */
export function namedByConvention(name: string, form: Ast): string[] {
  const found = new Set<string>()
  if (name === 'look/palette') {
    const word = wordIn(form)
    if (word && !word.includes('/')) found.add('palette/' + word)
  }
  if (name === 'journey' && isList(form)) {
    // `((part scene/x change palette) ...)`: the fourth item is the leaf of a palette ([[../live/song.ts]]).
    for (const item of form) {
      const palette = isList(item) ? item[3] : undefined
      if (typeof palette === 'string' && !palette.includes('/')) found.add('palette/' + palette)
    }
  }
  return [...found].toSorted()
}

/** The entries that the player reads by convention when it plays the entry `name`. Not all of them must exist. */
export function contextOf(name: string, lookup: (name: string) => Ast | undefined): string[] {
  const found = new Set<string>()
  if (name.startsWith('band/')) {
    // [[../control/main.ts]] reads `mute/<name>` and `level/<name>`; [[../live/band.ts]] plays the note in the key.
    for (const setting of SOUND) found.add(setting)
    found.add('mute/' + name)
    found.add('level/' + name)
    // A row of the band counts from the start of the part that plays, so the parts of the song change the notes.
    found.add('song')
  } else if (name.startsWith('play/')) {
    // A sample player plays on the steps of the bar, at the tempo, with the swing.
    found.add('tempo')
    found.add('swing')
    found.add('mute/' + name)
    found.add('level/' + name)
  } else if (name.startsWith('pattern/')) {
    const track = TRACKS.find((t) => name.endsWith('/' + t.toLowerCase()))
    for (const setting of SOUND) found.add(setting)
    found.add('slot')
    if (track) for (const kind of ['mute', 'level', 'voice']) found.add(`${kind}/${track.toLowerCase()}`)
  } else if (name === 'picture' || name === 'scene' || name.startsWith('scene/')) {
    for (const look of LOOK) found.add(look)
    found.add('palette/' + (wordIn(lookup('look/palette')) ?? DEFAULT_PALETTE))
    found.add('song')
    found.add('journey')
  }
  found.delete(name)
  return [...found].toSorted()
}

/** The numbers of the music and the parts of the song that a form reads. */
export function signalsIn(form: Ast, song: ReadonlySet<string>): string[] {
  const found = new Set<string>()
  const visit = (value: Ast): void => {
    if (typeof value === 'string') {
      if (value in SIGNALS || song.has(value)) found.add(value)
    } else if (isList(value)) {
      for (let i = 0; i < value.length; i++) {
        // `:in (peak)` names the parts in which an instrument plays.
        if (value[i - 1] === ':in') {
          const parts = value[i]!
          for (const part of isList(parts) ? parts : [parts]) if (typeof part === 'string') found.add(part)
        } else visit(value[i]!)
      }
    }
  }
  visit(form)
  return [...found].toSorted()
}

/** What an entry needs to do the same thing in another Scape. */
export type Closure = {
  /** The entry and each entry that it names, directly or through other entries. An export copies them. */
  entries: string[]
  /** The media files that those entries name. */
  files: string[]
  /** The entries that the Scape that plays it gives by convention, and the entries that they name. */
  context: string[]
  /** The numbers of the music and the parts of the song that it reads. */
  signals: string[]
  /** The names that it reads and that are not here. */
  missing: string[]
}

export type Dependencies = { reads: readonly string[]; context: readonly string[]; signals: readonly string[] }

/**
 * The closure of an entry. `of` gives the dependencies of each entry, as [[inspect.ts]] finds them. `isFile`
 * tells a media file. A context entry that is not here is no fault: the player has a default for it.
 */
export function closureOf(
  name: string,
  of: (name: string) => Dependencies | undefined,
  isFile: (name: string) => boolean,
): Closure {
  const entries = new Set<string>()
  const files = new Set<string>()
  const missing = new Set<string>()
  const signals = new Set<string>()
  const context = new Set<string>()
  const follow = (start: string, into: Set<string>, required: boolean): void => {
    const queue = [start]
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (entries.has(next) || context.has(next) || files.has(next)) continue
      const own = of(next)
      if (own === undefined) {
        if (isFile(next)) files.add(next)
        else if (required) missing.add(next)
        continue
      }
      into.add(next)
      for (const signal of own.signals) signals.add(signal)
      queue.push(...own.reads)
    }
  }
  follow(name, entries, true)
  // The conventions of each entry of the closure, and of each context entry in turn.
  const conventions = new Set<string>()
  for (let added = true; added;) {
    added = false
    for (const entry of [...entries, ...context]) {
      for (const convention of of(entry)?.context ?? []) {
        if (conventions.has(convention)) continue
        conventions.add(convention)
        added = true
        if (!entries.has(convention)) follow(convention, context, false)
      }
    }
  }
  for (const convention of conventions) if (!entries.has(convention) && !files.has(convention)) context.add(convention)
  return {
    entries: [...entries].toSorted(),
    files: [...files].toSorted(),
    context: [...context].toSorted(),
    signals: [...signals].toSorted(),
    missing: [...missing].toSorted(),
  }
}

/**
 * The form of an entry with no comments and no layout, so that only a change of meaning changes it. `fault` is
 * true for a text that does not read. Its form is then `text:` and the text, which a word can also print as:
 * the two would share an ID. Version 1 of the closure ID keeps that form, and version 2 refuses such a text.
 */
function formOf(text: string | undefined, language: Language): { form: string | null; fault: boolean } {
  if (text === undefined) return { form: null, fault: false }
  try {
    return { form: print(parse(text, { language }), language), fault: false }
  } catch {
    // A text that does not read keeps its exact bytes: it is a fault, and a fixed one must differ.
    return { form: 'text:' + text, fault: true }
  }
}

/** An entry of a closure and its form: null for a context entry that is not here. */
export type Form = [name: string, form: string | null]

/** The parts of a closure that each version of its ID holds in the same way. */
export type ClosureForms = {
  capabilities: string[]
  entries: Form[]
  context: Form[]
  /** The entries and context entries whose text does not read. */
  faults: string[]
}

/**
 * The capabilities, and the form of each entry and of each context entry, in the order of the closure. Each
 * version of the closure ID ([[../../package/_domain/closure.ts]]) uses this function, so they cannot differ.
 */
export function closureForms(closure: Closure, texts: Texts, language: Language): ClosureForms {
  const faults: string[] = []
  const form = (name: string): Form => {
    const { form: value, fault } = formOf(texts[name], language)
    if (fault) faults.push(name)
    return [name, value]
  }
  // The versions of the operations that the closure uses: a new meaning of an operation is a new closure.
  const own = [...closure.entries, ...closure.context].filter((name) => texts[name] !== undefined)
  const capabilities = usage(Object.fromEntries(own.map((name) => [name, texts[name]!])), language)
  return { capabilities, entries: closure.entries.map(form), context: closure.context.map(form), faults }
}

/**
 * The text that the ID of a closure is the hash of: `closure1:` and the SHA-256 of these bytes. It holds the
 * version of these rules, the language, the form of each entry and of each context entry (null for one that is
 * not here), the ID of each file (null when it is not known), and the signals.
 */
export function closureText(
  closure: Closure,
  texts: Texts,
  options: { language?: Language; fileIds?: Readonly<Record<string, string>> } = {},
): string {
  const language = options.language ?? 1
  const { capabilities, entries, context } = closureForms(closure, texts, language)
  return JSON.stringify({
    closure: 1,
    rules: RULES,
    language,
    capabilities,
    entries,
    context,
    files: closure.files.map((name) => [name, options.fileIds?.[name] ?? null]),
    signals: closure.signals,
  })
}
