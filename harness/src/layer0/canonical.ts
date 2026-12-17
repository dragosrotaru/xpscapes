/**
 * Layer 0 Canonical Encoding (`csexp1`): Typed Canonical S-Expressions (RFC 9804 framing + 1-byte atom type tags).
 *
 * Grammar:
 *   List := '(' Value* ')'
 *   Atom := <decimal-byte-length> ':' <1-byte-tag> <payload-bytes>
 *
 * Atom tags (collision-free across all Layer 0 data types):
 *   's' (0x73) Symbol (UTF-8)
 *   'k' (0x6b) Keyword (UTF-8, without leading ':')
 *   't' (0x74) Text string (UTF-8, exact bytes preserved)
 *   'b' (0x62) Raw bytes (Uint8Array)
 *   'n' (0x6e) Finite float64 (8-byte IEEE-754 big-endian; -0.0 canonicalized to +0.0)
 *   'i' (0x69) Signed int64 (8-byte two's-complement big-endian bigint)
 *   '0' (0x30) Boolean false (0 payload bytes -> "1:0")
 *   '1' (0x31) Boolean true  (0 payload bytes -> "1:1")
 *   'z' (0x7a) Null / None   (0 payload bytes -> "1:z")
 *
 * Erasable TypeScript only (Node strip-only compatible).
 */
import { isList, isText, type Ast } from '../lisp/parse.ts'

export type CanonicalValue =
  | { readonly kind: 'list'; readonly items: readonly CanonicalValue[] }
  | { readonly kind: 'sym'; readonly value: string }
  | { readonly kind: 'kw'; readonly value: string }
  | { readonly kind: 'str'; readonly value: string }
  | { readonly kind: 'bytes'; readonly value: Uint8Array }
  | { readonly kind: 'num'; readonly value: number }
  | { readonly kind: 'int'; readonly value: bigint }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'null' }

export const MAX_CANONICAL_DEPTH = 256
export const MAX_CANONICAL_BYTES = 16 * 1024 * 1024

const MIN_I64 = -(1n << 63n)
const MAX_I64 = (1n << 63n) - 1n

const utf8Enc = new TextEncoder()
const utf8Dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function assertWellFormed(text: string): string {
  if (!text.isWellFormed()) throw new Error('Canonical encoding rejects ill-formed UTF-16 surrogate strings.')
  return text
}

export const cList = (items: readonly CanonicalValue[]): CanonicalValue => ({ kind: 'list', items })
export const cSym = (value: string): CanonicalValue => ({ kind: 'sym', value })
export const cKw = (value: string): CanonicalValue => ({ kind: 'kw', value })
export const cStr = (value: string): CanonicalValue => ({ kind: 'str', value })
export const cBytes = (value: Uint8Array): CanonicalValue => ({ kind: 'bytes', value })
export const cNum = (value: number): CanonicalValue => ({ kind: 'num', value: Object.is(value, -0) ? 0 : value })
export const cInt = (value: bigint): CanonicalValue => ({ kind: 'int', value })
export const cBool = (value: boolean): CanonicalValue => ({ kind: 'bool', value })
export const cNull = (): CanonicalValue => ({ kind: 'null' })

/** Build a canonical tagged record `(tag (k1 v1) (k2 v2) ...)` with keys sorted by UTF-8 bytes and no duplicates. */
export function cRecord(tag: string, fields: Readonly<Record<string, CanonicalValue>>): CanonicalValue {
  const keys = Object.keys(fields).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const items: CanonicalValue[] = [cSym(tag)]
  for (const key of keys) items.push(cList([cKw(key), fields[key]!]))
  return cList(items)
}

/** Convert an XP Scapes Lisp AST (from `parse.ts`) into a typed Layer 0 CanonicalValue. */
export function astToCanonical(ast: Ast): CanonicalValue {
  if (typeof ast === 'number') return cNum(ast)
  if (isText(ast)) return cStr(ast.text)
  if (typeof ast === 'string') return ast.startsWith(':') ? cKw(ast.slice(1)) : cSym(ast)
  if (isList(ast)) return cList(ast.map(astToCanonical))
  throw new Error('Unsupported AST value.')
}

/** Convert a typed Layer 0 CanonicalValue back into an XP Scapes Lisp AST. */
export function canonicalToAst(value: CanonicalValue): Ast {
  if (value.kind === 'num') return value.value
  if (value.kind === 'str') return { text: value.value }
  if (value.kind === 'sym') return value.value
  if (value.kind === 'kw') return ':' + value.value
  if (value.kind === 'list') return value.items.map(canonicalToAst)
  throw new Error(`Canonical kind "${value.kind}" is not a Lisp AST form.`)
}

class GrowBuf {
  buf = new Uint8Array(256)
  len = 0

  private grow(extra: number): void {
    if (this.len + extra <= this.buf.length) return
    let next = this.buf.length * 2
    while (next < this.len + extra) next *= 2
    const grown = new Uint8Array(next)
    grown.set(this.buf.subarray(0, this.len))
    this.buf = grown
  }

  byte(b: number): void {
    this.grow(1)
    this.buf[this.len++] = b
  }

  bytes(data: Uint8Array): void {
    this.grow(data.length)
    this.buf.set(data, this.len)
    this.len += data.length
  }

  ascii(text: string): void {
    this.grow(text.length)
    for (let i = 0; i < text.length; i++) this.buf[this.len++] = text.charCodeAt(i)
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len)
  }
}

export function encodeCanonical(value: CanonicalValue, maxDepth = MAX_CANONICAL_DEPTH): Uint8Array {
  const out = new GrowBuf()
  const scratch = new ArrayBuffer(8)
  const view = new DataView(scratch)
  const viewBytes = new Uint8Array(scratch)

  function writeAtom(tag: number, payload: Uint8Array): void {
    out.ascii(String(1 + payload.length))
    out.byte(0x3a) // ':'
    out.byte(tag)
    if (payload.length > 0) out.bytes(payload)
  }

  function visit(node: CanonicalValue, depth: number): void {
    if (depth > maxDepth) throw new Error(`Canonical nesting depth exceeds ${maxDepth}.`)
    switch (node.kind) {
      case 'list':
        out.byte(0x28) // '('
        for (const item of node.items) visit(item, depth + 1)
        out.byte(0x29) // ')'
        return
      case 'sym':
        writeAtom(0x73, utf8Enc.encode(assertWellFormed(node.value)))
        return
      case 'kw':
        writeAtom(0x6b, utf8Enc.encode(assertWellFormed(node.value)))
        return
      case 'str':
        writeAtom(0x74, utf8Enc.encode(assertWellFormed(node.value)))
        return
      case 'bytes':
        writeAtom(0x62, node.value)
        return
      case 'num': {
        if (!Number.isFinite(node.value)) throw new Error('Canonical encoding rejects NaN and Infinity.')
        const normalized = Object.is(node.value, -0) ? 0 : node.value
        view.setFloat64(0, normalized, false)
        writeAtom(0x6e, viewBytes)
        return
      }
      case 'int':
        if (node.value < MIN_I64 || node.value > MAX_I64) throw new Error('Canonical int64 out of range.')
        view.setBigInt64(0, node.value, false)
        writeAtom(0x69, viewBytes)
        return
      case 'bool':
        writeAtom(node.value ? 0x31 : 0x30, new Uint8Array(0))
        return
      case 'null':
        writeAtom(0x7a, new Uint8Array(0))
        return
    }
  }

  visit(value, 0)
  return out.finish()
}

export function decodeCanonical(
  bytes: Uint8Array,
  maxDepth = MAX_CANONICAL_DEPTH,
  maxBytes = MAX_CANONICAL_BYTES,
): CanonicalValue {
  if (bytes.length === 0) throw new Error('Empty canonical payload.')
  if (bytes.length > maxBytes) throw new Error(`Canonical payload exceeds ${maxBytes} bytes.`)
  let pos = 0

  function readNode(depth: number): CanonicalValue {
    if (depth > maxDepth) throw new Error(`Canonical nesting depth exceeds ${maxDepth}.`)
    if (pos >= bytes.length) throw new Error('Unexpected EOF in canonical payload.')
    const first = bytes[pos]!
    if (first === 0x28) {
      pos += 1
      const items: CanonicalValue[] = []
      while (true) {
        if (pos >= bytes.length) throw new Error('Unclosed list in canonical payload.')
        if (bytes[pos] === 0x29) {
          pos += 1
          return { kind: 'list', items }
        }
        items.push(readNode(depth + 1))
      }
    }
    if (first < 0x30 || first > 0x39) throw new Error(`Invalid framing byte 0x${first.toString(16)}.`)
    if (first === 0x30 && bytes[pos + 1] !== 0x3a) throw new Error('Non-canonical leading zero length.')
    let len = 0
    const start = pos
    while (pos < bytes.length && bytes[pos]! >= 0x30 && bytes[pos]! <= 0x39) {
      len = len * 10 + (bytes[pos]! - 0x30)
      if (len > bytes.length) throw new Error('Atom length exceeds payload size.')
      pos += 1
    }
    if (pos === start || bytes[pos] !== 0x3a) throw new Error('Missing ":" after atom length.')
    pos += 1
    if (len < 1 || pos + len > bytes.length) throw new Error('Truncated or empty typed atom.')
    const tag = bytes[pos]!
    const payload = bytes.subarray(pos + 1, pos + len)
    pos += len

    switch (tag) {
      case 0x73:
        return { kind: 'sym', value: utf8Dec.decode(payload) }
      case 0x6b:
        return { kind: 'kw', value: utf8Dec.decode(payload) }
      case 0x74:
        return { kind: 'str', value: utf8Dec.decode(payload) }
      case 0x62:
        return { kind: 'bytes', value: payload.slice() }
      case 0x6e: {
        if (payload.length !== 8) throw new Error('Float64 atom must be exactly 8 bytes.')
        const val = new DataView(payload.buffer, payload.byteOffset, 8).getFloat64(0, false)
        if (!Number.isFinite(val)) throw new Error('Non-finite float64 in canonical payload.')
        if (Object.is(val, -0)) throw new Error('Non-canonical -0.0 in canonical payload.')
        return { kind: 'num', value: val }
      }
      case 0x69: {
        if (payload.length !== 8) throw new Error('Int64 atom must be exactly 8 bytes.')
        const val = new DataView(payload.buffer, payload.byteOffset, 8).getBigInt64(0, false)
        return { kind: 'int', value: val }
      }
      case 0x30:
        if (payload.length !== 0) throw new Error('Boolean false atom must have empty payload.')
        return { kind: 'bool', value: false }
      case 0x31:
        if (payload.length !== 0) throw new Error('Boolean true atom must have empty payload.')
        return { kind: 'bool', value: true }
      case 0x7a:
        if (payload.length !== 0) throw new Error('Null atom must have empty payload.')
        return { kind: 'null' }
      default:
        throw new Error(`Unknown canonical atom tag 0x${tag.toString(16)}.`)
    }
  }

  const root = readNode(0)
  if (pos !== bytes.length) throw new Error(`Trailing ${bytes.length - pos} bytes after canonical root.`)
  return root
}

/** Read and validate a canonical tagged record `(tag (k1 v1) ...)` checking strictly sorted unique keys. */
export function readCanonicalRecord(
  value: CanonicalValue,
  expectedTag?: string,
): { tag: string; fields: Map<string, CanonicalValue> } {
  if (value.kind !== 'list' || value.items.length < 1 || value.items[0]!.kind !== 'sym') {
    throw new Error('Expected a canonical tagged record list.')
  }
  const tag = value.items[0]!.value
  if (expectedTag !== undefined && tag !== expectedTag) {
    throw new Error(`Expected record tag "${expectedTag}", got "${tag}".`)
  }
  const fields = new Map<string, CanonicalValue>()
  let prevKey: string | null = null
  for (let i = 1; i < value.items.length; i++) {
    const entry = value.items[i]!
    if (entry.kind !== 'list' || entry.items.length !== 2 || entry.items[0]!.kind !== 'kw') {
      throw new Error('Malformed record field pair.')
    }
    const key = entry.items[0]!.value
    if (prevKey !== null && !(prevKey < key)) {
      throw new Error(`Non-canonical or duplicate record key "${key}".`)
    }
    prevKey = key
    fields.set(key, entry.items[1]!)
  }
  return { tag, fields }
}

/** Domain-separated content IDs using WebCrypto (100% browser + Node compatible, zero node:crypto import). */
function toHex(bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < bytes.length; i++) hex += bytes[i]!.toString(16).padStart(2, '0')
  return hex
}

export async function domainSha256(prefix: string, bytes: Uint8Array): Promise<string> {
  const pre = utf8Enc.encode(prefix + '\0')
  const combined = new Uint8Array(pre.length + bytes.length)
  combined.set(pre, 0)
  combined.set(bytes, pre.length)
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', combined))
  return toHex(digest)
}

export async function formId(ast: Ast): Promise<string> {
  return 'form1:' + (await domainSha256('xpscapes:form1', encodeCanonical(astToCanonical(ast))))
}

export async function statementId(encodedBytes: Uint8Array): Promise<string> {
  return 'stmt1:' + (await domainSha256('xpscapes:stmt1', encodedBytes))
}

export async function keylogId(encodedBytes: Uint8Array): Promise<string> {
  return 'keylog1:' + (await domainSha256('xpscapes:keylog1', encodedBytes))
}

export async function rawBlobId(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', copy))
  return 'sha256:' + toHex(digest)
}

/** Bridge helper so structured JSON-like records (such as keylog/release entries) encode canonically as csexp1. */
export function jsonToCanonical(value: unknown): CanonicalValue {
  if (value === null) return cNull()
  if (typeof value === 'boolean') return cBool(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Canonical encoding rejects NaN/Infinity.')
    return Number.isSafeInteger(value) ? cInt(BigInt(value)) : cNum(value)
  }
  if (typeof value === 'bigint') return cInt(value)
  if (typeof value === 'string') return cStr(assertWellFormed(value))
  if (value instanceof Uint8Array) return cBytes(value)
  if (Array.isArray(value)) return cList(value.map(jsonToCanonical))
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const fields: Record<string, CanonicalValue> = Object.create(null) as Record<string, CanonicalValue>
    for (const k of Object.keys(obj)) {
      const v = obj[k]
      if (v !== undefined) fields[assertWellFormed(k)] = jsonToCanonical(v)
    }
    return cRecord('map@1', fields)
  }
  throw new Error(`Unsupported value type for canonical encoding: ${typeof value}`)
}

export function canonicalToJson(value: CanonicalValue): unknown {
  switch (value.kind) {
    case 'null':
      return null
    case 'bool':
      return value.value
    case 'num':
      return value.value
    case 'int': {
      const n = Number(value.value)
      if (!Number.isSafeInteger(n)) return value.value.toString()
      return n
    }
    case 'str':
    case 'sym':
    case 'kw':
      return value.value
    case 'bytes':
      return value.value
    case 'list': {
      if (value.items.length >= 1 && value.items[0]!.kind === 'sym' && value.items[0]!.value === 'map@1') {
        const { fields } = readCanonicalRecord(value, 'map@1')
        const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
        for (const [k, v] of fields.entries()) out[k] = canonicalToJson(v)
        return out
      }
      return value.items.map(canonicalToJson)
    }
  }
}
