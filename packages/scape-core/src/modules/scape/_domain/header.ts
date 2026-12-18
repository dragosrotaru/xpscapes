import { isList, isText, LANGUAGE, parse, splitArguments, type Ast, type Language } from '../../lisp/_domain/parse.ts'

export type Contract = { language: Language; used: string[]; requires: string[] }
export type Header = Contract & { title: string }

function capabilities(items: Ast | undefined): string[] {
  if (items === undefined) return []
  if (!isList(items)) throw Error('Use a list of capabilities.')
  const names = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    if (typeof item !== 'string' || !/^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*@[1-9][0-9]*$/.test(item))
      throw Error('Name each capability with its version, such as layer/rings@1.')
    const key = item.slice(0, item.indexOf('@'))
    if (names.has(key)) throw Error('More than one declaration of ' + key)
    names.add(key)
    result.push(item)
  }
  return result.toSorted()
}

const UNKNOWN_LANGUAGE = 'The player knows Scape language ' + LANGUAGE + ' only. Write :language 2 or leave it out.'

/** Both a file and an embedded snapshot must meet the same contract. */
export function contract(data: Contract): Contract {
  if (data.language !== LANGUAGE) throw Error(UNKNOWN_LANGUAGE)
  const requires = capabilities(data.requires)
  const used = capabilities(data.used)
  if (requires.some((key) => !used.includes(key))) throw Error('Each required capability must be in the used list.')
  return { language: LANGUAGE, used, requires }
}

/** Reads scape.pal. A header with no :language has the one language. A header with no :used uses :requires. */
export function header(source: string): Header {
  const form = parse(source)
  if (!isList(form) || form[0] !== 'scape' || form.length < 2 || !isText(form[1]!) || !form[1].text.trim())
    throw Error('Use (scape "Name") in scape.pal.')
  const { plain, named } = splitArguments(form.slice(2))
  if (plain.length || [...named.keys()].some((key) => !['language', 'used', 'requires'].includes(key)))
    throw Error('Use :language, :used or :requires after the Scape name.')
  const language = named.get('language') ?? LANGUAGE
  if (language !== LANGUAGE) throw Error(UNKNOWN_LANGUAGE)
  const requires = capabilities(named.get('requires'))
  const used = named.has('used') ? capabilities(named.get('used')) : [...requires]
  return { title: form[1].text.trim(), ...contract({ language, used, requires }) }
}
