/**
 * A second reading of the conformance vectors that shares no code with the encoder or the hash under test.
 * It has its own `csexp1` reader and writer, written from the grammar, and it hashes with `node:crypto`.
 *
 * It proves, for one vector: the bytes are one canonical record; the ID is the hash of the domain tag, a zero
 * byte and these bytes; the root is the entry of the vector; and each file of the record has the extension and
 * the SHA-256 of the file of that name in the input.
 * It does not compute the form of an entry again: the form is the printed text of the language. So it does not
 * prove that a form is right. The relations of the vectors state which inputs must give one form, and a verifier
 * that prints the forms itself must give the same bytes.
 */
import { createHash } from 'node:crypto'

type Node =
  | { kind: 'list'; items: Node[] }
  | { kind: 'sym' | 'kw' | 'str'; value: string }
  | { kind: 'int'; value: bigint }
  | { kind: 'null' }

const TAGS = { s: 'sym', k: 'kw', t: 'str' } as const

/** List := '(' Value* ')'. Atom := <decimal length> ':' <tag byte> <payload>, where the length counts the tag. */
function read(bytes: Buffer): Node {
  let at = 0
  const node = (): Node => {
    if (bytes[at] === 0x28) {
      at++
      const items: Node[] = []
      while (bytes[at] !== 0x29) {
        if (at >= bytes.length) throw Error('A list has no end.')
        items.push(node())
      }
      at++
      return { kind: 'list', items }
    }
    let digits = ''
    while (at < bytes.length && bytes[at]! >= 0x30 && bytes[at]! <= 0x39) digits += String.fromCharCode(bytes[at++]!)
    if (!digits || (digits.length > 1 && digits.startsWith('0')) || bytes[at++] !== 0x3a)
      throw Error('An atom has no valid length.')
    const length = Number(digits)
    const tag = String.fromCharCode(bytes[at]!)
    const payload = bytes.subarray(at + 1, at + length)
    if (length < 1 || payload.length !== length - 1) throw Error('An atom is cut short.')
    at += length
    if (tag === 'i' && payload.length === 8) return { kind: 'int', value: payload.readBigInt64BE() }
    if (tag === 'z' && payload.length === 0) return { kind: 'null' }
    if (tag === 's' || tag === 'k' || tag === 't')
      return { kind: TAGS[tag], value: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload) }
    throw Error('An atom has the tag ' + tag + ', which a closure record does not use.')
  }
  const value = node()
  if (at !== bytes.length) throw Error('Bytes follow the record.')
  return value
}

function write(node: Node): Buffer {
  const atom = (tag: string, payload: Buffer) =>
    Buffer.concat([Buffer.from(String(1 + payload.length) + ':' + tag, 'latin1'), payload])
  if (node.kind === 'list') return Buffer.concat([Buffer.from('('), ...node.items.map(write), Buffer.from(')')])
  if (node.kind === 'null') return atom('z', Buffer.alloc(0))
  if (node.kind === 'int') {
    const payload = Buffer.alloc(8)
    payload.writeBigInt64BE(node.value)
    return atom('i', payload)
  }
  return atom(node.kind === 'sym' ? 's' : node.kind === 'kw' ? 'k' : 't', Buffer.from(node.value, 'utf8'))
}

const FIELDS = ['capabilities', 'context', 'entries', 'files', 'language', 'root', 'rules', 'signals', 'v']

export type CheckedVector = {
  name: string
  entry: string
  files: Record<string, { text: string } | { base64: string }>
  closure2: string
  bytes: string
}

/** The faults of one vector. An empty list means that the vector holds. */
export function independentFaults(vector: CheckedVector): string[] {
  const faults: string[] = []
  const bytes = Buffer.from(vector.bytes, 'hex')
  let record: Node
  try {
    record = read(bytes)
  } catch (error) {
    return ['The bytes are not a csexp1 value: ' + (error instanceof Error ? error.message : String(error))]
  }
  if (!write(record).equals(bytes)) faults.push('The bytes are not in the canonical form.')
  const id = 'closure2:' + createHash('sha256').update('xpscapes:closure2\0', 'utf8').update(bytes).digest('hex')
  if (id !== vector.closure2) faults.push(`The hash of the bytes is ${id}, not ${vector.closure2}.`)

  if (record.kind !== 'list' || record.items[0]?.kind !== 'sym' || record.items[0].value !== 'closure')
    return [...faults, 'The record is not tagged "closure".']
  const fields = new Map<string, Node>()
  const keys: string[] = []
  for (const item of record.items.slice(1)) {
    if (item.kind !== 'list' || item.items.length !== 2 || item.items[0]!.kind !== 'kw')
      return [...faults, 'A field of the record is not a pair of a key and a value.']
    const key = item.items[0]!.value
    // Each key comes after the key before it, in the order of the UTF-8 bytes. So no key is there twice.
    const last = keys.at(-1)
    if (last !== undefined && Buffer.compare(Buffer.from(last, 'utf8'), Buffer.from(key, 'utf8')) >= 0)
      return [...faults, `The key ${key} is not after the key ${last}.`]
    keys.push(key)
    fields.set(key, item.items[1]!)
  }
  if (keys.join() !== FIELDS.join()) faults.push('The keys are ' + keys.join(', ') + '.')
  const v = fields.get('v')
  if (v?.kind !== 'int' || v.value !== 2n) faults.push('The field v is not 2.')
  for (const name of ['rules', 'language'])
    if (fields.get(name)?.kind !== 'int') faults.push(`The field ${name} is not a whole number.`)
  const language = fields.get('language')
  if (language?.kind === 'int' && language.value !== 2n) faults.push('The field language is not 2.')
  for (const name of ['capabilities', 'signals']) {
    const list = fields.get(name)
    if (list?.kind !== 'list' || list.items.some((item) => item.kind !== 'str'))
      faults.push(`The field ${name} is not a list of texts.`)
  }
  const context = fields.get('context')
  const pair = (item: Node) =>
    item.kind === 'list' &&
    item.items.length === 2 &&
    item.items[0]!.kind === 'str' &&
    (item.items[1]!.kind === 'str' || item.items[1]!.kind === 'null')
  if (context?.kind !== 'list' || !context.items.every(pair))
    faults.push('The field context is not a list of pairs of a name and a form or null.')
  const root = fields.get('root')
  if (root?.kind !== 'str' || root.value !== vector.entry) faults.push('The root is not the entry of the vector.')

  // The files of the input, by logical name: the path with no "content/" and no extension.
  const input = new Map<string, { extension: string; digest: string }>()
  for (const [path, file] of Object.entries(vector.files)) {
    if (!path.startsWith('content/')) continue
    const dot = path.lastIndexOf('.')
    const body = 'text' in file ? Buffer.from(file.text, 'utf8') : Buffer.from(file.base64, 'base64')
    input.set(path.slice('content/'.length, dot), {
      extension: path.slice(dot + 1),
      digest: 'sha256:' + createHash('sha256').update(body).digest('hex'),
    })
  }
  const files = fields.get('files')
  if (files?.kind !== 'list') return [...faults, 'The field files is not a list.']
  for (const item of files.items) {
    if (item.kind !== 'list' || item.items.length !== 3) return [...faults, 'A file is not a list of three values.']
    const [name, extension, digest] = item.items
    if (name!.kind !== 'str' || extension!.kind !== 'str') return [...faults, 'A file has no name or no extension.']
    if (digest!.kind !== 'str' && digest!.kind !== 'null') return [...faults, 'A file has no digest and no null.']
    const expected = input.get(name!.value)
    if (!expected) faults.push(`The file ${name!.value} is not in the input.`)
    else {
      if (extension!.value !== expected.extension)
        faults.push(`The file ${name!.value} has the extension ${extension!.value}, not ${expected.extension}.`)
      if (digest!.kind !== 'str' || digest!.value !== expected.digest)
        faults.push(`The file ${name!.value} does not have the SHA-256 of its bytes.`)
    }
  }
  const entries = fields.get('entries')
  if (entries?.kind !== 'list') return [...faults, 'The field entries is not a list.']
  for (const item of entries.items) {
    if (
      item.kind !== 'list' ||
      item.items.length !== 2 ||
      item.items[0]!.kind !== 'str' ||
      item.items[1]!.kind !== 'str'
    )
      return [...faults, 'An entry is not a pair of a name and a form.']
    const expected = input.get(item.items[0]!.value)
    if (!expected || expected.extension !== 'pal') faults.push(`The entry ${item.items[0]!.value} is not in the input.`)
  }
  return faults
}
