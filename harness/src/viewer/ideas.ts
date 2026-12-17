import { digest } from './package.ts'

const prefix = 'statements/idea-'
const maxBytes = 16 * 1024
const maxIdeas = 256
const maxParents = 16
const encoder = new TextEncoder()
// Keep a leading byte order mark visible so it cannot change the ID of an equivalent JSON file.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

type Selection = { text: string; parents?: readonly string[]; work?: string }
export type Idea = { id: string; text: string; parents: string[]; work?: string }

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
}

function fields(value: Selection) {
  const { text, parents = [], work } = value
  if (typeof text !== 'string' || text.length > maxBytes || !text.trim() || !text.isWellFormed())
    throw Error('Invalid public idea text.')
  if (!Array.isArray(parents) || parents.length > maxParents) throw Error('Invalid public idea parents.')
  const links: string[] = [...parents]
  if (!links.every(isId) || new Set(links).size !== links.length) throw Error('Invalid or repeated parent ID.')
  if (work !== undefined && !isId(work)) throw Error('Invalid public work ID.')
  return work === undefined ? { text, parents: links } : { text, parents: links, work }
}

const fileName = (id: string) => prefix + id.slice('sha256:'.length) + '.json'
const json = (value: ReturnType<typeof fields>) => JSON.stringify({ public: true, ...value })

/** The caller chooses the public wording and links. Never pass a transcript to this function. */
export async function publicIdea(selection: Selection) {
  if (Object.keys(selection).some((key) => !['text', 'parents', 'work'].includes(key)))
    throw Error('Choose only public text, parent idea IDs and a public work ID.')
  const bytes = encoder.encode(json(fields({ ...selection })))
  if (bytes.length > maxBytes) throw Error('Public idea exceeds 16 KiB.')
  const id = await digest(bytes)
  return { id, path: fileName(id), bytes }
}

/** Read the public ideas of an unpacked selection. The external manifest pin protects the whole selection. */
export async function readIdeas(files: ReadonlyMap<string, Uint8Array>): Promise<Idea[]> {
  const pending = new Map<string, Idea>()
  for (const [path, body] of files) {
    if (!path.startsWith(prefix) || !path.endsWith('.json')) continue
    if (pending.size >= maxIdeas) throw Error('Too many public ideas.')
    if (body.byteLength > maxBytes) throw Error('Public idea exceeds 16 KiB.')
    const bytes = Uint8Array.from(body)
    const id = await digest(bytes)
    if (path !== fileName(id)) throw Error('Public idea digest mismatch.')
    const source = decoder.decode(bytes)
    let value
    try {
      value = JSON.parse(source)
    } catch {
      // Do not show any part of a malformed record in an error.
      throw Error('Invalid public idea format.')
    }
    if (value?.public !== true) throw Error('Expected a public idea.')
    const idea = fields(value)
    // Compare the whole file to reject duplicate keys, extra fields and alternate encodings.
    if (json(idea) !== source) throw Error('Invalid public idea format.')
    pending.set(id, { id, ...idea })
  }

  // The trail limit also bounds recursion. Parent order is the author's choice.
  const ordered = new Map<string, Idea>()
  function visit(id: string) {
    if (ordered.has(id)) return
    const idea = pending.get(id)
    if (!idea) throw Error('Missing parent or cycle in public idea trail.')
    pending.delete(id)
    for (const parent of idea.parents) visit(parent)
    ordered.set(id, idea)
  }
  for (const id of [...pending.keys()].toSorted()) visit(id)
  return [...ordered.values()]
}
