import { compareUtf8, domainSha256 } from '../../canonical/_domain/canonical.ts'
import { decodeRecord, encodeRecord, type Value } from '../../release/_domain/record.ts'
import { parseIsoMs } from '../../../lib/iso.ts'

export const PKG_FORMAT = 'xpscapes-pkg@1'
export const PKG_NAMESPACE = 'xpscapes-pkg@1'
export const PKG_ID_RE = /^pkg1:[0-9a-f]{64}$/
export const MAX_PKG_MANIFEST_BYTES = 64 * 1024
export const MAX_PKG_RECORD_BYTES = 128 * 1024
export const MAX_PKG_REFERENCES = 32
export const MAX_PKG_SOURCES = 32
export const MAX_PKG_TAGS = 16
export const MAX_PKG_CAPABILITIES = 32
export const MAX_PKG_DEPENDENCIES = 64
export const MAX_PKG_ENTRYPOINTS = 16
export const MAX_PKG_CLOCK_SKEW_MS = 15 * 60 * 1000

export const PKG_KINDS = ['scape', 'plugin', 'expression', 'content', 'skill', 'prompt'] as const
export type PackageKind = (typeof PKG_KINDS)[number]

export const PKG_RUNTIMES = ['pal', 'ts', 'rust', 'wasm', 'markdown', 'data'] as const
export type PackageRuntime = (typeof PKG_RUNTIMES)[number]

export const REFERENCE_KINDS = ['docs', 'manual', 'spec', 'video', 'repo', 'article', 'package'] as const
export type ReferenceKind = (typeof REFERENCE_KINDS)[number]

export const OPEN_SPDX_LICENSES = [
  'CC0-1.0',
  'CC-BY-4.0',
  'CC-BY-SA-4.0',
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'MPL-2.0',
  'Unlicense',
] as const
export type OpenSpdxLicense = (typeof OPEN_SPDX_LICENSES)[number]

export const PKG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const CHANNEL_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
export const PKG_TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
export const SPDX_LICENSE_RE = /^[A-Za-z0-9][A-Za-z0-9.+-]{1,63}$/
export const CAPABILITY_ID_RE = /^[a-z][a-z0-9_-]{0,31}\/[a-z][a-z0-9_-]{0,47}@[1-9][0-9]{0,5}$/
export const ENTRYPOINT_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const TREE_ID_RE = /^tree1:[0-9a-f]{64}$/
const SHA256_RE = /^sha256:[0-9a-f]{64}$/
const PACKAGE_REF_ID_RE = /^(?:pkg1|venue1|stmt1):[0-9a-f]{64}$/
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const NUMERIC_IDENT_RE = /^[0-9]+$/
const SINGLE_LINE_FORBIDDEN_RE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u
const INVISIBLE_FORMAT_RE = /\p{Cf}/u
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const PKG_KIND_SET: ReadonlySet<string> = new Set(PKG_KINDS)
const PKG_RUNTIME_SET: ReadonlySet<string> = new Set(PKG_RUNTIMES)
const REFERENCE_KIND_SET: ReadonlySet<string> = new Set(REFERENCE_KINDS)
const OPEN_SPDX_SET: ReadonlySet<string> = new Set(OPEN_SPDX_LICENSES)

export type ParsedPackageRef =
  | { readonly kind: 'alias'; readonly channel: string; readonly slug: string }
  | { readonly kind: 'canonical'; readonly author: string; readonly slug: string }
  | { readonly kind: 'digest'; readonly id: string }

export type Semver = {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
  readonly raw: string
}

export type SemverUpdateKind = 'same' | 'downgrade' | 'patch' | 'minor' | 'major'

export type PackageReference = {
  readonly kind: ReferenceKind
  readonly title: string
  readonly url?: string
  readonly ref?: string
  readonly publisher?: string
  readonly notes?: string
}

export type AttributionSource = {
  readonly label: string
  readonly author?: string
  readonly url?: string
  readonly license: string
}

export type PackageAttribution = {
  readonly author: string
  readonly person?: string
  readonly sources?: readonly AttributionSource[]
}

export type PackageRequires = {
  readonly scapeCore?: string
}

export type PackageManifest = {
  readonly format: typeof PKG_FORMAT
  /** Portable package slug only; channel aliases (`@channel/slug`) come from Venues or Contacts, never self-claimed. */
  readonly name: string
  readonly kind: PackageKind
  readonly version: string
  readonly title: string
  readonly description: string
  readonly runtime: PackageRuntime
  readonly license: string
  readonly attribution: PackageAttribution
  readonly tags?: readonly string[]
  readonly capabilities?: readonly string[]
  readonly references?: readonly PackageReference[]
  readonly dependencies?: Readonly<Record<string, string>>
  readonly entrypoints?: Readonly<Record<string, string>>
  readonly requires?: PackageRequires
}

export type PackageBody = {
  readonly v: 1
  readonly kind: 'package'
  readonly package: string | null
  readonly sequence: number
  readonly previous: string | null
  readonly author: string
  readonly manifest: PackageManifest
  readonly tree: string
  readonly archiveDigest?: string
  readonly issued: string
  readonly expires?: string
}

export type PackageRecord = PackageBody & { readonly package: string }

export type SignedPackageStatement = {
  readonly recordBytesBase64: string
  readonly signer: {
    readonly key: string
    readonly keylog: string
    readonly signature: string
  }
}

export function isOpenSpdxLicense(license: string): license is OpenSpdxLicense {
  return OPEN_SPDX_SET.has(license)
}

export function isSafeSingleLineText(value: string): boolean {
  return value.isWellFormed() && value.normalize('NFC') === value && !SINGLE_LINE_FORBIDDEN_RE.test(value)
}

export function isSafeMultilineText(value: string): boolean {
  return (
    value.isWellFormed() &&
    value.normalize('NFC') === value &&
    !SINGLE_LINE_FORBIDDEN_RE.test(value.replaceAll('\n', ''))
  )
}

export function validateHttpsUrl(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    throw Error(`${field} must be an https:// URL of 1..512 characters.`)
  }
  if (!isSafeSingleLineText(raw) || INVISIBLE_FORMAT_RE.test(raw) || raw !== raw.trim() || /\s/.test(raw)) {
    throw Error(`${field} contains forbidden control, invisible format, direction, or whitespace characters.`)
  }
  if (!raw.startsWith('https://')) {
    throw Error(`${field} must use strictly https://.`)
  }
  if (raw.includes('\\')) {
    throw Error(`${field} must not contain backslashes.`)
  }
  const afterScheme = raw.slice('https://'.length)
  const authorityEnd = afterScheme.search(/[/?#]/)
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd)
  if (!authority || authority.includes('@')) {
    throw Error(`${field} must have a non-empty authority without embedded credentials.`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw Error(`${field} is not a valid URL.`)
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    throw Error(`${field} must be a valid https:// URL with a hostname.`)
  }
  if (parsed.username || parsed.password) {
    throw Error(`${field} must not contain an embedded username or password.`)
  }
  return raw
}

export function parsePackageRef(input: string): ParsedPackageRef {
  if (typeof input !== 'string' || !input.length || input.length > 160 || !isSafeSingleLineText(input)) {
    throw Error('Invalid package reference.')
  }
  if (input.startsWith('@')) {
    const slash = input.indexOf('/')
    if (slash === -1 || input.indexOf('/', slash + 1) !== -1) {
      throw Error('Channel package reference must have the form @<channel>/<slug>.')
    }
    const channel = input.slice(1, slash)
    const slug = input.slice(slash + 1)
    if (!CHANNEL_ALIAS_RE.test(channel) || !PKG_SLUG_RE.test(slug)) {
      throw Error('Invalid channel alias or package slug in @<channel>/<slug> reference.')
    }
    return { kind: 'alias', channel, slug }
  }
  if (input.startsWith('keylog1:')) {
    const slash = input.indexOf('/')
    if (slash === -1 || input.indexOf('/', slash + 1) !== -1) {
      throw Error('Canonical package reference must have the form keylog1:<64-hex>/<slug>.')
    }
    const author = input.slice(0, slash)
    const slug = input.slice(slash + 1)
    if (!PERSON_ID_RE.test(author) || !PKG_SLUG_RE.test(slug)) {
      throw Error('Invalid author ID or package slug in canonical package reference.')
    }
    return { kind: 'canonical', author, slug }
  }
  if (input.startsWith('pkg1:')) {
    if (!PKG_ID_RE.test(input)) {
      throw Error('Immutable package digest reference must match pkg1:<64-hex>.')
    }
    return { kind: 'digest', id: input }
  }
  throw Error('Package reference must be @<channel>/<slug>, keylog1:<64-hex>/<slug>, or pkg1:<64-hex>.')
}

export function formatPackageRef(ref: ParsedPackageRef): string {
  switch (ref.kind) {
    case 'alias':
      return `@${ref.channel}/${ref.slug}`
    case 'canonical':
      return `${ref.author}/${ref.slug}`
    case 'digest':
      return ref.id
  }
}

export function parseSemver(input: string): Semver {
  if (typeof input !== 'string' || input.length === 0 || input.length > 128) {
    throw Error('SemVer must be a non-empty string up to 128 characters.')
  }
  const match = SEMVER_RE.exec(input)
  if (!match) throw Error(`Invalid SemVer: ${input}`)
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    throw Error('SemVer numeric components exceed safe integer range.')
  }
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  for (const seg of prerelease) {
    if (NUMERIC_IDENT_RE.test(seg) && seg.length > 1 && seg.startsWith('0')) {
      throw Error(`SemVer numeric prerelease segment must not have leading zeroes: ${seg}`)
    }
  }
  return { major, minor, patch, prerelease, raw: input }
}

function asSemver(value: string | Semver): Semver {
  return typeof value === 'string' ? parseSemver(value) : value
}

export function compareSemver(a: string | Semver, b: string | Semver): -1 | 0 | 1 {
  const left = asSemver(a)
  const right = asSemver(b)
  if (left.major !== right.major) return left.major < right.major ? -1 : 1
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1

  const lp = left.prerelease
  const rp = right.prerelease
  if (lp.length === 0 && rp.length === 0) return 0
  if (lp.length === 0) return 1
  if (rp.length === 0) return -1

  const len = Math.min(lp.length, rp.length)
  for (let i = 0; i < len; i++) {
    const ls = lp[i]!
    const rs = rp[i]!
    if (ls === rs) continue
    const lNum = NUMERIC_IDENT_RE.test(ls)
    const rNum = NUMERIC_IDENT_RE.test(rs)
    if (lNum && rNum) {
      const ln = BigInt(ls)
      const rn = BigInt(rs)
      return ln < rn ? -1 : 1
    }
    if (lNum !== rNum) return lNum ? -1 : 1
    return ls < rs ? -1 : 1
  }
  if (lp.length === rp.length) return 0
  return lp.length < rp.length ? -1 : 1
}

export type ParsedSemverRange =
  | { readonly kind: 'wildcard' }
  | { readonly kind: 'exact'; readonly target: Semver }
  | { readonly kind: 'caret'; readonly target: Semver }
  | { readonly kind: 'tilde'; readonly target: Semver }

export function parseSemverRange(range: string): ParsedSemverRange {
  if (typeof range !== 'string' || !range.length || range.length > 130) {
    throw Error('Invalid SemVer range.')
  }
  if (range === '*') return { kind: 'wildcard' }
  if (range.startsWith('^')) return { kind: 'caret', target: parseSemver(range.slice(1)) }
  if (range.startsWith('~')) return { kind: 'tilde', target: parseSemver(range.slice(1)) }
  return { kind: 'exact', target: parseSemver(range) }
}

function tupleLessThan(v: Semver, upper: readonly [number, number, number]): boolean {
  if (v.major !== upper[0]) return v.major < upper[0]
  if (v.minor !== upper[1]) return v.minor < upper[1]
  return v.patch < upper[2]
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  const v = parseSemver(version)
  const parsed = parseSemverRange(range)
  if (parsed.kind === 'wildcard') {
    return v.prerelease.length === 0
  }
  const t = parsed.target
  if (parsed.kind === 'exact') {
    return compareSemver(v, t) === 0
  }
  if (compareSemver(v, t) < 0) return false
  if (v.prerelease.length > 0) {
    if (t.prerelease.length === 0 || v.major !== t.major || v.minor !== t.minor || v.patch !== t.patch) {
      return false
    }
  }
  if (parsed.kind === 'tilde') {
    return tupleLessThan(v, [t.major, t.minor + 1, 0])
  }
  // Caret semantics: ^M.m.p -> < (M+1).0.0; ^0.m.p (m>0) -> < 0.(m+1).0; ^0.0.p -> < 0.0.(p+1)
  if (t.major > 0) return tupleLessThan(v, [t.major + 1, 0, 0])
  if (t.minor > 0) return tupleLessThan(v, [0, t.minor + 1, 0])
  return tupleLessThan(v, [0, 0, t.patch + 1])
}

export function classifySemverUpdate(from: string, to: string): SemverUpdateKind {
  const a = parseSemver(from)
  const b = parseSemver(to)
  const cmp = compareSemver(a, b)
  if (cmp === 0) return 'same'
  if (cmp > 0) return 'downgrade'
  if (b.major > a.major) return 'major'
  if (b.minor > a.minor) return 'minor'
  return 'patch'
}

function assertPlainObject(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error(`${label} must be an object.`)
  }
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) {
    throw Error(`${label} must be a plain object.`)
  }
  return raw as Record<string, unknown>
}

function assertAllowedFields(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw Error(`Unexpected field in ${label}: ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) throw Error(`Missing field in ${label}: ${key}`)
  }
}

function readSafeString(raw: unknown, field: string, minLen: number, maxLen: number): string {
  if (typeof raw !== 'string' || raw.length < minLen || raw.length > maxLen) {
    throw Error(`${field} must be a string of ${minLen}..${maxLen} characters.`)
  }
  if (!isSafeSingleLineText(raw)) {
    throw Error(`${field} contains forbidden control, direction, or non-NFC characters.`)
  }
  if (minLen > 0) {
    if (!raw.trim()) {
      throw Error(`${field} must not be blank.`)
    }
    if (raw !== raw.trim()) {
      throw Error(`${field} must not have leading or trailing whitespace.`)
    }
  }
  return raw
}

function readSpdxLicense(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !SPDX_LICENSE_RE.test(raw)) {
    throw Error(`${field} must be a valid SPDX license identifier.`)
  }
  return raw
}

function readSourceLicense(raw: unknown, field: string): string {
  if (raw === 'public-domain' || raw === 'external-reference') return raw
  return readSpdxLicense(raw, field)
}

export function readPackageReference(raw: unknown): PackageReference {
  const obj = assertPlainObject(raw, 'package reference')
  assertAllowedFields(obj, ['kind', 'title'], ['url', 'ref', 'publisher', 'notes'], 'package reference')
  if (typeof obj.kind !== 'string' || !REFERENCE_KIND_SET.has(obj.kind)) {
    throw Error('package reference.kind is invalid.')
  }
  const kind = obj.kind as ReferenceKind
  const title = readSafeString(obj.title, 'reference.title', 1, 160)
  let url: string | undefined
  let ref: string | undefined
  if (kind === 'package') {
    if (obj.url !== undefined) throw Error('package reference with kind "package" must not set url.')
    if (typeof obj.ref !== 'string' || !obj.ref.length) {
      throw Error('package reference with kind "package" must provide ref.')
    }
    if (!PACKAGE_REF_ID_RE.test(obj.ref)) {
      parsePackageRef(obj.ref)
    }
    ref = obj.ref
  } else {
    if (obj.ref !== undefined) throw Error(`reference with kind "${kind}" must not set ref.`)
    url = validateHttpsUrl(obj.url, 'reference.url')
  }
  const publisher =
    obj.publisher !== undefined ? readSafeString(obj.publisher, 'reference.publisher', 1, 120) : undefined
  const notes = obj.notes !== undefined ? readSafeString(obj.notes, 'reference.notes', 0, 400) : undefined
  return {
    kind,
    title,
    ...(url !== undefined ? { url } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(publisher !== undefined ? { publisher } : {}),
    ...(notes !== undefined ? { notes } : {}),
  }
}

export function readPackageAttribution(raw: unknown): PackageAttribution {
  const obj = assertPlainObject(raw, 'attribution')
  assertAllowedFields(obj, ['author'], ['person', 'sources'], 'attribution')
  const author = readSafeString(obj.author, 'attribution.author', 1, 120)
  let person: string | undefined
  if (obj.person !== undefined) {
    if (typeof obj.person !== 'string' || !PERSON_ID_RE.test(obj.person)) {
      throw Error('attribution.person must be keylog1:<64 hex>.')
    }
    person = obj.person
  }
  let sources: AttributionSource[] | undefined
  if (obj.sources !== undefined) {
    if (!Array.isArray(obj.sources) || obj.sources.length > MAX_PKG_SOURCES) {
      throw Error(`attribution.sources must be an array of at most ${MAX_PKG_SOURCES} items.`)
    }
    sources = obj.sources.map((item) => {
      const s = assertPlainObject(item, 'attribution source')
      assertAllowedFields(s, ['label', 'license'], ['author', 'url'], 'attribution source')
      const label = readSafeString(s.label, 'attribution.source.label', 1, 160)
      const license = readSourceLicense(s.license, 'attribution.source.license')
      const srcAuthor =
        s.author !== undefined ? readSafeString(s.author, 'attribution.source.author', 1, 120) : undefined
      const url = s.url !== undefined ? validateHttpsUrl(s.url, 'attribution.source.url') : undefined
      return {
        label,
        ...(srcAuthor !== undefined ? { author: srcAuthor } : {}),
        ...(url !== undefined ? { url } : {}),
        license,
      }
    })
  }
  return {
    author,
    ...(person !== undefined ? { person } : {}),
    ...(sources !== undefined ? { sources } : {}),
  }
}

function validateSafeRelativePath(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) {
    throw Error(`${field} must be a relative path of 1..256 characters.`)
  }
  if (!isSafeSingleLineText(raw)) {
    throw Error(`${field} contains forbidden characters.`)
  }
  if (raw.startsWith('/') || raw.endsWith('/') || raw.includes('\\')) {
    throw Error(`${field} must be a clean relative forward-slash path.`)
  }
  const parts = raw.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part === '.git') {
      throw Error(`${field} must not contain empty, ".", "..", or ".git" path segments.`)
    }
  }
  return raw
}

export function readPackageManifest(raw: unknown): PackageManifest {
  const obj = assertPlainObject(raw, 'package manifest')
  assertAllowedFields(
    obj,
    ['format', 'name', 'kind', 'version', 'title', 'description', 'runtime', 'license', 'attribution'],
    ['tags', 'capabilities', 'references', 'dependencies', 'entrypoints', 'requires'],
    'package manifest',
  )
  if (obj.format !== PKG_FORMAT) {
    throw Error(`package manifest.format must be "${PKG_FORMAT}".`)
  }
  if (typeof obj.name !== 'string' || !PKG_SLUG_RE.test(obj.name)) {
    throw Error('package manifest.name must be a valid portable slug (a-z, 0-9, hyphens, 1..64 chars).')
  }
  if (typeof obj.kind !== 'string' || !PKG_KIND_SET.has(obj.kind)) {
    throw Error('package manifest.kind is invalid.')
  }
  if (typeof obj.version !== 'string') throw Error('package manifest.version must be a string.')
  const version = parseSemver(obj.version).raw
  const title = readSafeString(obj.title, 'manifest.title', 1, 120)
  const description = readSafeString(obj.description, 'manifest.description', 0, 512)
  if (typeof obj.runtime !== 'string' || !PKG_RUNTIME_SET.has(obj.runtime)) {
    throw Error('package manifest.runtime is invalid.')
  }
  const license = readSpdxLicense(obj.license, 'manifest.license')
  const attribution = readPackageAttribution(obj.attribution)

  let tags: string[] | undefined
  if (obj.tags !== undefined) {
    if (!Array.isArray(obj.tags) || obj.tags.length > MAX_PKG_TAGS) {
      throw Error(`manifest.tags must be an array of at most ${MAX_PKG_TAGS} tags.`)
    }
    const seen = new Set<string>()
    tags = []
    for (const tag of obj.tags) {
      if (typeof tag !== 'string' || !PKG_TAG_RE.test(tag)) {
        throw Error('Each manifest tag must match /^[a-z0-9][a-z0-9-]{0,31}$/.')
      }
      if (seen.has(tag)) throw Error(`Duplicate manifest tag: ${tag}`)
      seen.add(tag)
      tags.push(tag)
    }
  }

  let capabilities: string[] | undefined
  if (obj.capabilities !== undefined) {
    if (!Array.isArray(obj.capabilities) || obj.capabilities.length > MAX_PKG_CAPABILITIES) {
      throw Error(`manifest.capabilities must be an array of at most ${MAX_PKG_CAPABILITIES} items.`)
    }
    const seen = new Set<string>()
    capabilities = []
    for (const cap of obj.capabilities) {
      if (typeof cap !== 'string' || !CAPABILITY_ID_RE.test(cap)) {
        throw Error(`Invalid capability ID in manifest.capabilities: ${String(cap)}`)
      }
      if (seen.has(cap)) throw Error(`Duplicate capability ID: ${cap}`)
      seen.add(cap)
      capabilities.push(cap)
    }
  }

  let references: PackageReference[] | undefined
  if (obj.references !== undefined) {
    if (!Array.isArray(obj.references) || obj.references.length > MAX_PKG_REFERENCES) {
      throw Error(`manifest.references must be an array of at most ${MAX_PKG_REFERENCES} items.`)
    }
    references = obj.references.map(readPackageReference)
  }

  let dependencies: Record<string, string> | undefined
  if (obj.dependencies !== undefined) {
    const depObj = assertPlainObject(obj.dependencies, 'manifest.dependencies')
    const keys = Object.keys(depObj)
    if (keys.length > MAX_PKG_DEPENDENCIES) {
      throw Error(`manifest.dependencies must contain at most ${MAX_PKG_DEPENDENCIES} entries.`)
    }
    dependencies = Object.create(null) as Record<string, string>
    for (const key of keys.toSorted(compareUtf8)) {
      if (FORBIDDEN_MAP_KEYS.has(key)) throw Error(`Forbidden dependency key: ${key}`)
      parsePackageRef(key)
      const range = depObj[key]
      if (typeof range !== 'string') throw Error(`Dependency range for ${key} must be a string.`)
      parseSemverRange(range)
      dependencies[key] = range
    }
  }

  let entrypoints: Record<string, string> | undefined
  if (obj.entrypoints !== undefined) {
    const epObj = assertPlainObject(obj.entrypoints, 'manifest.entrypoints')
    const keys = Object.keys(epObj)
    if (keys.length > MAX_PKG_ENTRYPOINTS) {
      throw Error(`manifest.entrypoints must contain at most ${MAX_PKG_ENTRYPOINTS} entries.`)
    }
    entrypoints = Object.create(null) as Record<string, string>
    for (const key of keys.toSorted(compareUtf8)) {
      if (FORBIDDEN_MAP_KEYS.has(key) || !ENTRYPOINT_KEY_RE.test(key)) {
        throw Error(`Invalid entrypoint key: ${key}`)
      }
      entrypoints[key] = validateSafeRelativePath(epObj[key], `manifest.entrypoints.${key}`)
    }
  }

  let requires: PackageRequires | undefined
  if (obj.requires !== undefined) {
    const reqObj = assertPlainObject(obj.requires, 'manifest.requires')
    assertAllowedFields(reqObj, [], ['scapeCore'], 'manifest.requires')
    if (reqObj.scapeCore !== undefined) {
      if (typeof reqObj.scapeCore !== 'string') throw Error('manifest.requires.scapeCore must be a string.')
      parseSemverRange(reqObj.scapeCore)
      requires = { scapeCore: reqObj.scapeCore }
    } else {
      requires = {}
    }
  }

  return {
    format: PKG_FORMAT,
    name: obj.name,
    kind: obj.kind as PackageKind,
    version,
    title,
    description,
    runtime: obj.runtime as PackageRuntime,
    license,
    attribution,
    ...(tags !== undefined ? { tags } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(references !== undefined ? { references } : {}),
    ...(dependencies !== undefined ? { dependencies } : {}),
    ...(entrypoints !== undefined ? { entrypoints } : {}),
    ...(requires !== undefined ? { requires } : {}),
  }
}

export function readPackageManifestBytes(bytes: Uint8Array): PackageManifest {
  if (bytes.byteLength > MAX_PKG_MANIFEST_BYTES) {
    throw Error(`Package manifest exceeds ${MAX_PKG_MANIFEST_BYTES} bytes.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    throw Error('Package manifest is not valid UTF-8 JSON.')
  }
  return readPackageManifest(parsed)
}

export async function derivePackageId(genesisRecordBytes: Uint8Array): Promise<string> {
  return 'pkg1:' + (await domainSha256('xpscapes:pkg1', genesisRecordBytes))
}

function validatePackageBody(raw: unknown, now?: Date): PackageBody {
  const r = assertPlainObject(raw, 'package record')
  assertAllowedFields(
    r,
    ['v', 'kind', 'package', 'sequence', 'previous', 'author', 'manifest', 'tree', 'issued'],
    ['archiveDigest', 'expires'],
    'package record',
  )
  if (r.v !== 1 || r.kind !== 'package') {
    throw Error('Expected v:1 and kind:"package".')
  }
  if (typeof r.sequence !== 'number' || !Number.isSafeInteger(r.sequence) || r.sequence < 0) {
    throw Error('package sequence must be a non-negative integer.')
  }
  let pkgId: string | null
  let previous: string | null
  if (r.sequence === 0) {
    if (r.previous !== null) throw Error('package sequence 0 must have previous: null.')
    if (r.package !== null) {
      throw Error('package sequence 0 must have package: null (ID is derived from genesis bytes).')
    }
    pkgId = null
    previous = null
  } else {
    if (typeof r.previous !== 'string' || !STMT_ID_RE.test(r.previous)) {
      throw Error('package sequence > 0 must reference previous stmt1:<64 hex>.')
    }
    if (typeof r.package !== 'string' || !PKG_ID_RE.test(r.package)) {
      throw Error('package sequence > 0 must carry pkg1:<64 hex>.')
    }
    pkgId = r.package
    previous = r.previous
  }
  if (typeof r.author !== 'string' || !PERSON_ID_RE.test(r.author)) {
    throw Error('package author must be keylog1:<64 hex>.')
  }
  const manifest = readPackageManifest(r.manifest)
  if (manifest.attribution.person !== undefined && manifest.attribution.person !== r.author) {
    throw Error(
      'manifest.attribution.person must match package author when set (use attribution.sources for third-party credits).',
    )
  }
  if (typeof r.tree !== 'string' || !TREE_ID_RE.test(r.tree)) {
    throw Error('package tree must be tree1:<64 hex>.')
  }
  let archiveDigest: string | undefined
  if (r.archiveDigest !== undefined) {
    if (typeof r.archiveDigest !== 'string' || !SHA256_RE.test(r.archiveDigest)) {
      throw Error('package archiveDigest must be sha256:<64 hex>.')
    }
    archiveDigest = r.archiveDigest
  }
  const issued = parseIsoMs(r.issued, 'package.issued')
  let expires: string | undefined
  if (r.expires !== undefined) {
    const exp = parseIsoMs(r.expires, 'package.expires')
    if (exp.ms <= issued.ms) throw Error('package expires must be strictly after issued.')
    expires = exp.iso
  }
  if (now !== undefined) {
    const nowMs = now.getTime()
    if (!Number.isFinite(nowMs)) throw Error('Invalid time for checking the package record.')
    if (issued.ms > nowMs + MAX_PKG_CLOCK_SKEW_MS) {
      throw Error('package issued timestamp is in the future.')
    }
  }
  return {
    v: 1,
    kind: 'package',
    package: pkgId,
    sequence: r.sequence,
    previous,
    author: r.author,
    manifest,
    tree: r.tree,
    ...(archiveDigest !== undefined ? { archiveDigest } : {}),
    issued: issued.iso,
    ...(expires !== undefined ? { expires } : {}),
  }
}

export function readPackageRecord(bytes: Uint8Array, now?: Date): PackageBody {
  if (bytes.byteLength > MAX_PKG_RECORD_BYTES) {
    throw Error(`Package record exceeds ${MAX_PKG_RECORD_BYTES} bytes.`)
  }
  const raw: unknown = decodeRecord(bytes)
  return validatePackageBody(raw, now)
}

export function encodePackageRecord(body: PackageBody): Uint8Array {
  const valid = validatePackageBody(body)
  const bytes = encodeRecord(valid as unknown as Value)
  if (bytes.byteLength > MAX_PKG_RECORD_BYTES) {
    throw Error(`Package record exceeds ${MAX_PKG_RECORD_BYTES} bytes.`)
  }
  return bytes
}
