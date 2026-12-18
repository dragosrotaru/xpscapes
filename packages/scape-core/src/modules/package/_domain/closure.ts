import {
  cInt,
  cList,
  cNull,
  cRecord,
  cStr,
  domainSha256,
  encodeCanonical,
  rawBlobId,
} from '@xpscapes/protocol/canonical'
import type { Language } from '../../lisp/_domain/parse.ts'
import { closureForms, closureText, RULES, type Closure, type Texts } from '../../scape/_domain/resolve.ts'

/**
 * The ID of a borrowed part: what an entry or a media file needs to do the same thing in another Scape.
 *
 * - `closure1:` is the SHA-256 of the JSON text of [[../../scape/_domain/resolve.ts]] `closureText`. It has no
 *   root and no file extensions. Its bytes never change.
 * - `closure2:` is the SHA-256 of `xpscapes:closure2`, a zero byte and the `csexp1` record of `closureBytes`,
 *   as `stmt1:` and `keylog1:`. It adds the name of the selected entry or file (the root), and the extension
 *   of each media file in lower case. It gives no ID to a part with a text that does not read. Its bytes never
 *   change after a writer uses them.
 *
 * Both versions use the same forms, capabilities, lists and order (`closureForms`). Comments and layout change
 * neither ID. A text goes in as it is: no Unicode normalization.
 */

export type ClosureVersion = 1 | 2

/** A closure ID of a version that this code knows. The group is the version. */
export const CLOSURE_ID = /^closure([12]):[0-9a-f]{64}$/

/** The version that each writer uses for a new ID. Each writer uses this constant, none writes a literal prefix. */
export const WRITE_VERSION: ClosureVersion = 1

/** The version of a closure ID, or undefined for a value that is not a closure ID of a known version. */
export function closureVersion(id: unknown): ClosureVersion | undefined {
  if (typeof id !== 'string') return undefined
  const match = CLOSURE_ID.exec(id)
  return match ? (Number(match[1]) as ClosureVersion) : undefined
}

/** A media file of a closure: the SHA-256 of its bytes (null when it is not known) and its extension. */
export type ClosureFile = { digest: string | null; extension: string }

export type ClosureInput = {
  /** The name of the selected entry or media file. */
  root: string
  closure: Closure
  texts: Texts
  language: Language
  /** Each file of `closure.files`, by name. */
  files: Readonly<Record<string, ClosureFile>>
}

const utf8 = new TextEncoder()
const DOMAIN = 'xpscapes:closure2'

function fileOf(input: ClosureInput, name: string): ClosureFile {
  const file = Object.hasOwn(input.files, name) ? input.files[name] : undefined
  if (!file) throw Error('The closure has no file record for ' + name + '.')
  return file
}

/** The extension in lower case, with no dot. Only ASCII letters change, so each language gives the same text. */
function extensionOf(file: ClosureFile, name: string): string {
  const extension = file.extension.replace(/^\./, '').replace(/[A-Z]/g, (c) => c.toLowerCase())
  if (!/^[a-z0-9]+$/.test(extension)) throw Error('The file ' + name + ' has no valid extension.')
  return extension
}

/** Refuse an input that does not describe one closure: the root and each file must be in it. */
function check(input: ClosureInput): void {
  const { closure, root } = input
  if (!closure.entries.includes(root) && !closure.files.includes(root))
    throw Error('The root ' + root + ' is not an entry or a file of the closure.')
  for (const name of closure.files) extensionOf(fileOf(input, name), name)
}

/** The exact bytes that the version 2 ID is the hash of. A second verifier must give the same bytes. */
export function closureBytes(input: ClosureInput): Uint8Array {
  check(input)
  const { closure, language } = input
  const { capabilities, entries, context, faults } = closureForms(closure, input.texts, language)
  // Version 1 gives a text that does not read the form `text:` and the text, and a word can print as the same
  // form. So this version gives no ID to a part with such a text: repair the entry first.
  if (faults.length) throw Error('The entry ' + faults[0] + ' does not read. A part with a fault has no closure2 ID.')
  return encodeCanonical(
    cRecord('closure', {
      v: cInt(2n),
      rules: cInt(BigInt(RULES)),
      language: cInt(BigInt(language)),
      root: cStr(input.root),
      capabilities: cList(capabilities.map((name) => cStr(name))),
      entries: cList(
        entries.map(([name, form]) => {
          if (form === null) throw Error('The entry ' + name + ' has no text.')
          return cList([cStr(name), cStr(form)])
        }),
      ),
      context: cList(context.map(([name, form]) => cList([cStr(name), form === null ? cNull() : cStr(form)]))),
      files: cList(
        closure.files.map((name) => {
          const file = fileOf(input, name)
          return cList([cStr(name), cStr(extensionOf(file, name)), file.digest === null ? cNull() : cStr(file.digest)])
        }),
      ),
      signals: cList(closure.signals.map((name) => cStr(name))),
    }),
  )
}

/** The ID of a closure in one version. */
export async function closureId(version: ClosureVersion, input: ClosureInput): Promise<string> {
  if (version === 2) return 'closure2:' + (await domainSha256(DOMAIN, closureBytes(input)))
  if (version !== 1) throw Error('The closure version ' + String(version) + ' is not known.')
  check(input)
  const fileIds: Record<string, string> = Object.create(null)
  for (const name of input.closure.files) {
    const { digest } = fileOf(input, name)
    if (digest !== null) fileIds[name] = digest
  }
  const text = closureText(input.closure, input.texts, { language: input.language, fileIds })
  return 'closure1:' + (await rawBlobId(utf8.encode(text))).slice('sha256:'.length)
}

/** The ID of a closure in each version. It throws when one version gives no ID: see `closureBytes`. */
export async function closureIds(input: ClosureInput): Promise<{ 1: string; 2: string }> {
  const one = await closureId(1, input)
  return { 1: one, 2: await closureId(2, input) }
}
