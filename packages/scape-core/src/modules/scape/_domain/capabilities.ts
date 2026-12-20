import { LAYERS, VOICES } from '@xpscapes/plugins'
import { expandMacros } from '../../lisp/_domain/macros.ts'
import { isList, parse, type Ast } from '../../lisp/_domain/parse.ts'
import type { Contract } from './header.ts'

export type Profile = 'full' | 'audio-only' | 'headless' | 'hardware'

/** A profile describes what a player implements. It grants no permission to run a program. */
export function playerProfile(profile: Profile, extra: readonly string[] = []): ReadonlySet<string> {
  const result = new Set(extra)
  result.add('lang/macro@1')
  if (profile === 'full' || profile === 'audio-only') {
    for (const name of Object.keys(VOICES)) result.add('voice/' + name + '@1')
    for (const name of ['synth', 'sample']) result.add('voice/' + name + '@1')
    result.add('media/sound@1')
  }
  if (profile === 'full') {
    for (const name of Object.keys(LAYERS)) result.add('layer/' + name + '@1')
    for (const kind of ['image', 'model', 'video']) result.add('media/' + kind + '@1')
  }
  return result
}
export function compatibility(data: Contract, provided: ReadonlySet<string>) {
  const missing = data.requires.filter((key) => !provided.has(key))
  const optional = data.used.filter((key) => !provided.has(key) && !data.requires.includes(key))
  return { missing, optional }
}

/** Report recognized operations separately from the author's required set. */
export function usage(texts: Readonly<Record<string, string>>, media: Iterable<{ kind: string }> = []): string[] {
  const seen = new Set<string>()
  const forms = new Map<string, Ast>()
  let hasMacros = false
  for (const [name, text] of Object.entries(texts)) {
    if (name.startsWith('macros/')) hasMacros = true
    try {
      const form = parse(text)
      forms.set(name, form)
      if (isList(form) && form[0] === 'macro') hasMacros = true
    } catch {
      /* The editor reports each invalid entry. */
    }
  }
  if (hasMacros) seen.add('lang/macro@1')

  function visit(ast: Ast) {
    if (!isList(ast)) return
    const name = ast[0]
    if (typeof name === 'string') {
      if (Object.hasOwn(LAYERS, name)) seen.add('layer/' + name + '@1')
      if (Object.hasOwn(VOICES, name) || name === 'sample') seen.add('voice/' + name + '@1')
      if (name === 'synth' || name.startsWith('synth/')) seen.add('voice/synth@1')
    }
    for (const part of ast) visit(part)
  }

  const lookup = (name: string) => forms.get(name)
  for (const [name, form] of forms) {
    visit(form)
    if (hasMacros && !name.startsWith('macros/')) {
      try {
        const expanded = expandMacros(form, { lookup, entry: name, reduceLet: true })
        if (expanded.steps > 0) visit(expanded.ast)
      } catch {
        /* Invalid macro expansions are reported by the inspector. */
      }
    }
  }
  for (const file of media) seen.add('media/' + file.kind + '@1')
  return [...seen].toSorted()
}
