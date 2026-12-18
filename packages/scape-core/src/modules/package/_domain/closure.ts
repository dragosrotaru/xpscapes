import { cInt, cList, cNull, cRecord, cStr, domainSha256, encodeCanonical } from '@xpscapes/protocol/canonical'
import { LANGUAGE } from '../../lisp/_domain/parse.ts'
import { closureForms, RULES, type Closure, type Texts } from '../../scape/_domain/resolve.ts'

/**
 * The ID of a borrowed part: what an entry or a media file needs to do the same thing in another Scape. It is
 * `closure2:` and the SHA-256 of `xpscapes:closure2`, a zero byte and the `csexp1` record of `closureBytes`, as
 * `stmt1:` and `keylog1:`. The record holds the name of the selected entry or file (the root), the forms,
 * capabilities, lists and order of `closureForms`, and the extension of each media file. A part
 * with a text that does not read has no ID. Comments and layout do not change the ID. A text goes in as it is:
 * no Unicode normalization. The bytes of an ID never change after a writer uses them.
 */

/** A closure ID. */
export const CLOSURE_ID = /^closure2:[0-9a-f]{64}$/

/** A media file of a closure: the SHA-256 of its bytes (null when it is not known) and its extension. */
export type ClosureFile = { digest: string | null; extension: string }

export type ClosureInput = {
  /** The name of the selected entry or media file. */
  root: string
  closure: Closure
  texts: Texts
  /** Each file of `closure.files`, by name. */
  files: Readonly<Record<string, ClosureFile>>
}

const DOMAIN = 'xpscapes:closure2'

function fileOf(input: ClosureInput, name: string): ClosureFile {
  const file = Object.hasOwn(input.files, name) ? input.files[name] : undefined
  if (!file) throw Error('The closure has no file record for ' + name + '.')
  return file
}

/** The extension with no dot. An extension is lower case: a closure refuses another one. */
function extensionOf(file: ClosureFile, name: string): string {
  const extension = file.extension.replace(/^\./, '')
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

/** The exact bytes that the ID is the hash of. A second verifier must give the same bytes. */
export function closureBytes(input: ClosureInput): Uint8Array {
  check(input)
  const { closure } = input
  const { capabilities, entries, context } = closureForms(closure, input.texts)
  return encodeCanonical(
    cRecord('closure', {
      v: cInt(2n),
      rules: cInt(BigInt(RULES)),
      language: cInt(BigInt(LANGUAGE)),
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

/** The ID of a closure. It throws when the closure has no ID: see `closureBytes`. */
export async function closureId(input: ClosureInput): Promise<string> {
  return 'closure2:' + (await domainSha256(DOMAIN, closureBytes(input)))
}
