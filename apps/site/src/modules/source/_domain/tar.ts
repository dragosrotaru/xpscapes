import { showPath } from '../../../../../../packages/protocol/src/modules/release/_domain/tree.ts'
import { refuse } from './tar-fault.ts'

export const block = 512
// A tar may end with gigabytes of padding. Check aligned words when
// possible and still inspect every byte in a partial stream chunk.
export function zero(data: Uint8Array) {
  let i = 0
  if (data.length >= 64) {
    while ((data.byteOffset + i) % 4) if (data[i++]) return false
    const words = new Uint32Array(data.buffer, data.byteOffset + i, (data.length - i) >>> 2)
    for (let j = 0; j < words.length; j++) if (words[j]) return false
    i += words.byteLength
  }
  for (; i < data.length; i++) if (data[i]) return false
  return true
}
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const objectId = '(?:[0-9a-f]{40}|[0-9a-f]{64})'
const commit = new RegExp('^' + objectId + '$')
const placeholder = new RegExp('^' + objectId + '\\.data$')
const longTarget = new RegExp('^see ' + objectId + '\\.paxheader$')

function field(bytes: Uint8Array, offset: number, length: number) {
  const part = bytes.subarray(offset, offset + length)
  const end = part.indexOf(0)
  return end < 0 ? part : part.subarray(0, end)
}

function octal(bytes: Uint8Array, offset: number, length: number) {
  const value = decoder.decode(field(bytes, offset, length))
  if (!/^ *[0-7]+(?: |$)/.test(value)) refuse('tar-number')
  return Number.parseInt(value, 8)
}

export function header(bytes: Uint8Array) {
  if (decoder.decode(bytes.subarray(257, 265)) !== 'ustar\x0000') refuse('tar-magic')
  let checksum = 0
  for (let i = 0; i < block; i++) checksum += i >= 148 && i < 156 ? 32 : bytes[i]!
  if (checksum !== octal(bytes, 148, 8)) refuse('tar-checksum')
  const mode = octal(bytes, 100, 8)
  const size = octal(bytes, 124, 12)
  const flag = String.fromCharCode(bytes[156]!)
  return { flag, mode, size, name: field(bytes, 0, 100), prefix: field(bytes, 345, 155), link: field(bytes, 157, 100) }
}

type Names = { path?: Uint8Array; linkpath?: Uint8Array; large?: boolean }
export function member(item: ReturnType<typeof header>, extra: Names | undefined) {
  const { name, prefix, link, flag } = item
  if (extra && flag !== '0' && flag !== '2' && flag !== '5') refuse('pax-alone')
  if (extra?.path && (prefix.length || !placeholder.test(decoder.decode(name))))
    refuse('pax-name', { p: showPath(extra.path) })
  if (extra?.linkpath && (flag !== '2' || !longTarget.test(decoder.decode(link))))
    refuse('pax-name', { p: showPath(extra.linkpath) })
  const path = extra?.path ?? (prefix.length ? new Uint8Array([...prefix, 47, ...name]) : name)
  if ((flag === '2' || flag === '5') && item.size) refuse('tar-size', { p: showPath(path) })
  if (flag !== '0' && flag !== '2' && flag !== '5') {
    const types: Record<string, string> = {
      '1': 'a hard link',
      '3': 'a device',
      '4': 'a device',
      '6': 'a FIFO',
      L: 'a GNU long name',
      K: 'a GNU long name',
      S: 'a sparse file',
    }
    const n = flag.charCodeAt(0)
    const printable = n < 0x20 || n >= 0x7f ? '\\u{' + n.toString(16).toUpperCase() + '}' : flag
    const type = types[flag] ?? "an entry of type '" + printable + "'"
    refuse('tar-type', { p: showPath(path), type })
  }
  return { path, target: extra?.linkpath ?? link }
}

// PAX lengths count bytes, including the digits, space and final LF. A value may contain LF.
function* records(body: Uint8Array) {
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(32, at)
    if (space <= at || space - at > 4) refuse('pax-record')
    const digits = decoder.decode(body.subarray(at, space))
    if (!/^[1-9][0-9]*$/.test(digits)) refuse('pax-record')
    const end = at + Number(digits)
    if (end > body.length || end <= space + 3 || body[end - 1] !== 10) refuse('pax-record')
    const row = body.subarray(space + 1, end - 1)
    const split = row.indexOf(61)
    if (split <= 0) refuse('pax-record')
    yield { key: row.subarray(0, split), value: row.subarray(split + 1) }
    at = end
  }
}

export function globalComment(body: Uint8Array) {
  let comment: string | undefined
  let mtime = false
  for (const { key, value } of records(body)) {
    const text = decoder.decode(value)
    const name = decoder.decode(key)
    if (name === 'comment' && !comment && commit.test(text)) comment = text
    else if (name === 'mtime' && !mtime && /^[0-9]+$/.test(text)) mtime = true
    else refuse('pax-global')
  }
  if (!comment) refuse('pax-global')
  return comment
}

export function extensions(body: Uint8Array) {
  const names: Names = {}
  for (const { key, value } of records(body)) {
    const name = decoder.decode(key)
    if ((name === 'path' || name === 'linkpath') && !names[name]) names[name] = value
    else if (
      name === 'size' &&
      !names.large &&
      /^[0-9]+$/.test(decoder.decode(value)) &&
      Number(decoder.decode(value)) > 2 ** 30
    )
      names.large = true
    else refuse('pax-key', { key: showPath(key) })
  }
  return names
}
