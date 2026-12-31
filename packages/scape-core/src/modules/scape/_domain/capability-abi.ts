import { domainSha256, encodeCanonical, jsonToCanonical } from '@xpscapes/protocol/canonical'
import { isList, isText, splitArguments, type Ast } from '../../lisp/_domain/parse.ts'
import { TRACKS, type Track } from './state.ts'

/** Schema identifier for declarative capability contract descriptors. */
export const CAPABILITY_SCHEMA = 'xpscapes-capability@1'

/** Domain prefix for content-addressed `cap1:` contract identifiers. */
export const CAPABILITY_DIGEST_DOMAIN = 'xpscapes:cap1'

/** Matches a versioned capability identifier such as `voice/rings@1` or `layer/rings@1`. */
export const CAPABILITY_ID_RE = /^([a-z][a-z0-9_-]*)\/([a-z][a-z0-9_-]*)@([1-9][0-9]*)$/

/** Matches a strict capability name, form head, or parameter key. */
export const PARAM_KEY_RE = /^[a-z][a-z0-9_-]*$/

/** Matches a content-addressed `cap1:` digest. */
export const CAPABILITY_CONTRACT_ID_RE = /^cap1:[0-9a-f]{64}$/

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export const CAPABILITY_DOMAINS = ['voice', 'layer', 'sig', 'media', 'lang', 'io'] as const
export type CapabilityDomain = (typeof CAPABILITY_DOMAINS)[number]

export const CAPABILITY_PROFILES = ['full', 'audio-only', 'headless', 'hardware'] as const
export type CapabilityProfile = (typeof CAPABILITY_PROFILES)[number]

export const PARAM_KINDS = ['number', 'layer', 'entry', 'text', 'symbol', 'pattern'] as const
export type ParamKind = (typeof PARAM_KINDS)[number]

export const PARAM_UNITS = [
  'Hz',
  'bars',
  '0..1',
  '-1..1',
  'dB',
  'rad',
  's',
  'ms',
  'semitones',
  'steps',
  'bpm',
  'int',
  'scalar',
] as const
export type Unit = (typeof PARAM_UNITS)[number]

export const RATE_TIERS = ['static', 'control', 'audio', 'frame'] as const
export type RateTier = (typeof RATE_TIERS)[number]

export const CLAMP_POLICIES = ['reject-literal', 'clamp-runtime', 'both'] as const
export type ClampPolicy = (typeof CLAMP_POLICIES)[number]

export const PARAM_MEDIA_KINDS = ['image', 'model', 'sound', 'video'] as const
export type ParamMediaKind = (typeof PARAM_MEDIA_KINDS)[number]

export const VOICE_STANDARD_CONTROLS = ['gate', 'tone', 'decay', 'drive', 'res', 'bars', 'down'] as const
export type VoiceStandardControl = (typeof VOICE_STANDARD_CONTROLS)[number]

export const VOICE_POLYPHONY_MODES = ['mono', 'poly', 'chord'] as const
export type VoicePolyphony = (typeof VOICE_POLYPHONY_MODES)[number]

/** JSON-serializable Pal AST literal or expression form. */
export type JsonAst = number | string | { readonly text: string } | readonly JsonAst[]

export type ParamContract = {
  readonly key: string
  readonly kind: ParamKind
  readonly required?: boolean
  readonly default?: JsonAst
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly unit?: Unit
  readonly rate?: RateTier
  readonly clamp?: ClampPolicy
  readonly mediaKind?: ParamMediaKind
  readonly maxLength?: number
}

export type FallbackPolicy =
  | { readonly mode: 'empty-rgba' }
  | { readonly mode: 'passthrough-child'; readonly childIndex: number }
  | { readonly mode: 'silence'; readonly substitute?: string }
  | { readonly mode: 'placeholder' }

export type VoiceContract = {
  readonly base: number | null
  readonly track: Track | null
  readonly standardControls: readonly VoiceStandardControl[]
  readonly polyphony: VoicePolyphony
}

export type ConformanceRef = {
  readonly vectorPath: string
  readonly vectorSha256: string
}

export type CapabilityContract = {
  readonly v: 1
  readonly id: string
  readonly domain: CapabilityDomain
  readonly name: string
  readonly major: number
  readonly profiles: readonly CapabilityProfile[]
  readonly syntax: {
    readonly head: string
    readonly positional: readonly ParamContract[]
    readonly variadic?: { readonly min: number; readonly max: number; readonly kind: ParamKind }
    readonly named: readonly ParamContract[]
  }
  readonly voice?: VoiceContract
  readonly fallback: FallbackPolicy
  readonly conformance?: ConformanceRef
}

export type ParsedCapabilityId = {
  readonly id: string
  readonly domain: CapabilityDomain
  readonly name: string
  readonly major: number
}

/** Raised when a declarative capability descriptor breaks an ABI rule. */
export class CapabilityContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CapabilityContractError'
  }
}

/** Raised when a Scape requires capabilities that the active player profile does not provide. */
export class MissingCapabilityError extends Error {
  readonly missing: readonly string[]
  readonly profile?: string

  constructor(missing: readonly string[], profile?: string) {
    const list = [...missing]
    const suffix = profile ? ` (profile: ${profile})` : ''
    super(`This player needs ${list.join(', ')}.${suffix}`)
    this.name = 'MissingCapabilityError'
    this.missing = list
    if (profile !== undefined) this.profile = profile
  }
}

const DOMAIN_SET = new Set<string>(CAPABILITY_DOMAINS)
const PROFILE_SET = new Set<string>(CAPABILITY_PROFILES)
const KIND_SET = new Set<string>(PARAM_KINDS)
const UNIT_SET = new Set<string>(PARAM_UNITS)
const RATE_SET = new Set<string>(RATE_TIERS)
const CLAMP_SET = new Set<string>(CLAMP_POLICIES)
const MEDIA_SET = new Set<string>(PARAM_MEDIA_KINDS)
const CONTROL_SET = new Set<string>(VOICE_STANDARD_CONTROLS)
const POLYPHONY_SET = new Set<string>(VOICE_POLYPHONY_MODES)
const TRACK_SET = new Set<string>(TRACKS)

const TOP_KEYS = new Set([
  'v',
  'id',
  'domain',
  'name',
  'major',
  'profiles',
  'syntax',
  'voice',
  'fallback',
  'conformance',
])
const SYNTAX_KEYS = new Set(['head', 'positional', 'variadic', 'named'])
const VARIADIC_KEYS = new Set(['min', 'max', 'kind'])
const PARAM_KEYS = new Set([
  'key',
  'kind',
  'required',
  'default',
  'min',
  'max',
  'step',
  'unit',
  'rate',
  'clamp',
  'mediaKind',
  'maxLength',
])
const VOICE_KEYS = new Set(['base', 'track', 'standardControls', 'polyphony'])
const CONFORMANCE_KEYS = new Set(['vectorPath', 'vectorSha256'])

const MAX_DEFAULT_DEPTH = 32

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, context: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new CapabilityContractError(`Unknown field "${key}" in ${context}.`)
  }
}

function assertNfcString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new CapabilityContractError(`${label} must be a string.`)
  if (!value.isWellFormed() || value.normalize('NFC') !== value) {
    throw new CapabilityContractError(`${label} must be a well-formed NFC string.`)
  }
  return value
}

function assertJsonAst(value: unknown, label: string, depth = 0): JsonAst {
  if (depth > MAX_DEFAULT_DEPTH) throw new CapabilityContractError(`${label} exceeds maximum nesting depth.`)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CapabilityContractError(`${label} must be a finite number.`)
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === 'string') return assertNfcString(value, label)
  if (Array.isArray(value)) return value.map((item, i) => assertJsonAst(item, `${label}[${i}]`, depth + 1))
  if (isPlainRecord(value)) {
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === 'text') {
      return { text: assertNfcString(value.text, `${label}.text`) }
    }
  }
  throw new CapabilityContractError(`${label} must be a JSON Pal AST value.`)
}

/** Parses `<domain>/<name>@<major>` into its typed parts, or returns `undefined`. */
export function parseCapabilityId(id: string): ParsedCapabilityId | undefined {
  const match = CAPABILITY_ID_RE.exec(id)
  if (!match) return undefined
  const domain = match[1]!
  const name = match[2]!
  const major = Number(match[3]!)
  if (!DOMAIN_SET.has(domain) || !Number.isSafeInteger(major) || major < 1) return undefined
  return { id, domain: domain as CapabilityDomain, name, major }
}

function validateParam(raw: unknown, context: string): ParamContract {
  if (!isPlainRecord(raw)) throw new CapabilityContractError(`${context} must be an object.`)
  assertAllowedKeys(raw, PARAM_KEYS, context)

  const key = assertNfcString(raw.key, `${context}.key`)
  if (!PARAM_KEY_RE.test(key)) {
    throw new CapabilityContractError(`Invalid parameter key "${key}" in ${context}.`)
  }

  const kind = assertNfcString(raw.kind, `${context}.kind`)
  if (!KIND_SET.has(kind)) {
    throw new CapabilityContractError(`Invalid parameter kind "${kind}" in ${context}.`)
  }

  let required: boolean | undefined
  if (raw.required !== undefined) {
    if (typeof raw.required !== 'boolean') {
      throw new CapabilityContractError(`${context}.required must be a boolean.`)
    }
    required = raw.required
  }

  let min: number | undefined
  if (raw.min !== undefined) {
    if (typeof raw.min !== 'number' || !Number.isFinite(raw.min)) {
      throw new CapabilityContractError(`${context}.min must be a finite number.`)
    }
    min = Object.is(raw.min, -0) ? 0 : raw.min
  }

  let max: number | undefined
  if (raw.max !== undefined) {
    if (typeof raw.max !== 'number' || !Number.isFinite(raw.max)) {
      throw new CapabilityContractError(`${context}.max must be a finite number.`)
    }
    max = Object.is(raw.max, -0) ? 0 : raw.max
  }

  if (min !== undefined && max !== undefined && min >= max) {
    throw new CapabilityContractError(`${context} must satisfy min < max (got ${min} >= ${max}).`)
  }

  let step: number | undefined
  if (raw.step !== undefined) {
    if (typeof raw.step !== 'number' || !Number.isFinite(raw.step) || raw.step <= 0) {
      throw new CapabilityContractError(`${context}.step must be a finite number greater than 0.`)
    }
    step = raw.step
  }

  let defaultValue: JsonAst | undefined
  if (raw.default !== undefined) {
    defaultValue = assertJsonAst(raw.default, `${context}.default`)
    if (kind === 'number' && typeof defaultValue === 'number') {
      if (min !== undefined && defaultValue < min) {
        throw new CapabilityContractError(`${context}.default (${defaultValue}) is below min (${min}).`)
      }
      if (max !== undefined && defaultValue > max) {
        throw new CapabilityContractError(`${context}.default (${defaultValue}) exceeds max (${max}).`)
      }
    }
  }

  let unit: Unit | undefined
  if (raw.unit !== undefined) {
    const u = assertNfcString(raw.unit, `${context}.unit`)
    if (!UNIT_SET.has(u)) throw new CapabilityContractError(`Invalid unit "${u}" in ${context}.`)
    unit = u as Unit
  }

  let rate: RateTier | undefined
  if (raw.rate !== undefined) {
    const r = assertNfcString(raw.rate, `${context}.rate`)
    if (!RATE_SET.has(r)) throw new CapabilityContractError(`Invalid rate tier "${r}" in ${context}.`)
    rate = r as RateTier
  }

  let clamp: ClampPolicy | undefined
  if (raw.clamp !== undefined) {
    const c = assertNfcString(raw.clamp, `${context}.clamp`)
    if (!CLAMP_SET.has(c)) throw new CapabilityContractError(`Invalid clamp policy "${c}" in ${context}.`)
    clamp = c as ClampPolicy
  }

  let mediaKind: ParamMediaKind | undefined
  if (raw.mediaKind !== undefined) {
    const m = assertNfcString(raw.mediaKind, `${context}.mediaKind`)
    if (!MEDIA_SET.has(m)) throw new CapabilityContractError(`Invalid mediaKind "${m}" in ${context}.`)
    mediaKind = m as ParamMediaKind
  }

  let maxLength: number | undefined
  if (raw.maxLength !== undefined) {
    if (typeof raw.maxLength !== 'number' || !Number.isSafeInteger(raw.maxLength) || raw.maxLength < 1) {
      throw new CapabilityContractError(`${context}.maxLength must be a positive integer.`)
    }
    maxLength = raw.maxLength
  }

  return {
    key,
    kind: kind as ParamKind,
    ...(required !== undefined ? { required } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(rate !== undefined ? { rate } : {}),
    ...(clamp !== undefined ? { clamp } : {}),
    ...(mediaKind !== undefined ? { mediaKind } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
  }
}

function validateFallback(raw: unknown): FallbackPolicy {
  if (!isPlainRecord(raw)) throw new CapabilityContractError('fallback must be an object.')
  const mode = assertNfcString(raw.mode, 'fallback.mode')
  switch (mode) {
    case 'empty-rgba':
      assertAllowedKeys(raw, new Set(['mode']), 'fallback')
      return { mode: 'empty-rgba' }
    case 'placeholder':
      assertAllowedKeys(raw, new Set(['mode']), 'fallback')
      return { mode: 'placeholder' }
    case 'passthrough-child': {
      assertAllowedKeys(raw, new Set(['mode', 'childIndex']), 'fallback')
      const idx = raw.childIndex
      if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) {
        throw new CapabilityContractError('fallback.childIndex must be a non-negative integer.')
      }
      return { mode: 'passthrough-child', childIndex: idx }
    }
    case 'silence': {
      assertAllowedKeys(raw, new Set(['mode', 'substitute']), 'fallback')
      if (raw.substitute !== undefined) {
        const sub = assertNfcString(raw.substitute, 'fallback.substitute')
        const parsed = parseCapabilityId(sub)
        if (!parsed || parsed.domain !== 'voice') {
          throw new CapabilityContractError(`fallback.substitute "${sub}" must be a voice/<name>@<major> capability.`)
        }
        return { mode: 'silence', substitute: sub }
      }
      return { mode: 'silence' }
    }
    default:
      throw new CapabilityContractError(`Unknown fallback mode "${mode}".`)
  }
}

function validateVoice(raw: unknown): VoiceContract {
  if (!isPlainRecord(raw)) throw new CapabilityContractError('voice must be an object.')
  assertAllowedKeys(raw, VOICE_KEYS, 'voice')

  let base: number | null
  if (raw.base === null) {
    base = null
  } else if (typeof raw.base === 'number' && Number.isSafeInteger(raw.base) && raw.base >= 0 && raw.base <= 127) {
    base = raw.base
  } else {
    throw new CapabilityContractError('voice.base must be null or an integer MIDI note in [0, 127].')
  }

  let track: Track | null
  if (raw.track === null) {
    track = null
  } else {
    const t = assertNfcString(raw.track, 'voice.track')
    if (!TRACK_SET.has(t)) throw new CapabilityContractError(`Unknown voice.track "${t}".`)
    track = t as Track
  }

  if (!Array.isArray(raw.standardControls)) {
    throw new CapabilityContractError('voice.standardControls must be an array.')
  }
  const seenControls = new Set<string>()
  const standardControls: VoiceStandardControl[] = []
  for (const item of raw.standardControls) {
    const ctrl = assertNfcString(item, 'voice.standardControls[]')
    if (!CONTROL_SET.has(ctrl)) throw new CapabilityContractError(`Unknown standard control "${ctrl}".`)
    if (seenControls.has(ctrl)) throw new CapabilityContractError(`Duplicate standard control "${ctrl}".`)
    seenControls.add(ctrl)
    standardControls.push(ctrl as VoiceStandardControl)
  }

  const polyphony = assertNfcString(raw.polyphony, 'voice.polyphony')
  if (!POLYPHONY_SET.has(polyphony)) {
    throw new CapabilityContractError(`Unknown voice.polyphony "${polyphony}".`)
  }

  return {
    base,
    track,
    standardControls,
    polyphony: polyphony as VoicePolyphony,
  }
}

function validateConformance(raw: unknown): ConformanceRef {
  if (!isPlainRecord(raw)) throw new CapabilityContractError('conformance must be an object.')
  assertAllowedKeys(raw, CONFORMANCE_KEYS, 'conformance')
  const vectorPath = assertNfcString(raw.vectorPath, 'conformance.vectorPath')
  if (
    vectorPath.length === 0 ||
    vectorPath.startsWith('/') ||
    vectorPath.includes('\\') ||
    vectorPath.split('/').includes('..')
  ) {
    throw new CapabilityContractError(`conformance.vectorPath "${vectorPath}" must be a clean relative path.`)
  }
  const vectorSha256 = assertNfcString(raw.vectorSha256, 'conformance.vectorSha256')
  if (!SHA256_HEX_RE.test(vectorSha256)) {
    throw new CapabilityContractError('conformance.vectorSha256 must be 64 lowercase hex characters.')
  }
  return { vectorPath, vectorSha256 }
}

/** Validates an untrusted object against the `xpscapes-capability@1` contract schema. */
export function validateCapabilityContract(raw: unknown): CapabilityContract {
  if (!isPlainRecord(raw)) throw new CapabilityContractError('Capability contract must be a plain object.')
  assertAllowedKeys(raw, TOP_KEYS, 'capability contract')

  if (raw.v !== 1) throw new CapabilityContractError('Capability contract version "v" must be 1.')

  const id = assertNfcString(raw.id, 'id')
  const parsed = parseCapabilityId(id)
  if (!parsed) {
    throw new CapabilityContractError(`Capability id "${id}" must match <domain>/<name>@<major>.`)
  }

  const domain = assertNfcString(raw.domain, 'domain')
  if (!DOMAIN_SET.has(domain)) throw new CapabilityContractError(`Invalid capability domain "${domain}".`)

  const name = assertNfcString(raw.name, 'name')
  if (!PARAM_KEY_RE.test(name)) throw new CapabilityContractError(`Invalid capability name "${name}".`)

  if (typeof raw.major !== 'number' || !Number.isSafeInteger(raw.major) || raw.major < 1) {
    throw new CapabilityContractError('Capability major version must be a positive integer.')
  }
  const major = raw.major

  const expectedId = `${domain}/${name}@${major}`
  if (id !== expectedId) {
    throw new CapabilityContractError(`Capability id "${id}" does not match "${expectedId}".`)
  }

  if (!Array.isArray(raw.profiles) || raw.profiles.length === 0) {
    throw new CapabilityContractError('Capability profiles must be a non-empty array.')
  }
  const seenProfiles = new Set<string>()
  const profiles: CapabilityProfile[] = []
  for (const item of raw.profiles) {
    const profile = assertNfcString(item, 'profiles[]')
    if (!PROFILE_SET.has(profile)) throw new CapabilityContractError(`Unknown capability profile "${profile}".`)
    if (seenProfiles.has(profile)) throw new CapabilityContractError(`Duplicate capability profile "${profile}".`)
    seenProfiles.add(profile)
    profiles.push(profile as CapabilityProfile)
  }

  if (!isPlainRecord(raw.syntax)) throw new CapabilityContractError('syntax must be an object.')
  assertAllowedKeys(raw.syntax, SYNTAX_KEYS, 'syntax')

  const head = assertNfcString(raw.syntax.head, 'syntax.head')
  if (!PARAM_KEY_RE.test(head)) throw new CapabilityContractError(`Invalid syntax.head "${head}".`)

  if (!Array.isArray(raw.syntax.positional)) {
    throw new CapabilityContractError('syntax.positional must be an array.')
  }
  const seenKeys = new Set<string>()
  const positional: ParamContract[] = []
  let seenOptionalPositional = false
  for (let i = 0; i < raw.syntax.positional.length; i++) {
    const param = validateParam(raw.syntax.positional[i], `syntax.positional[${i}]`)
    if (seenKeys.has(param.key)) {
      throw new CapabilityContractError(`Duplicate positional parameter key "${param.key}".`)
    }
    if (param.required) {
      if (seenOptionalPositional) {
        throw new CapabilityContractError(
          `Required positional parameter "${param.key}" cannot follow an optional positional parameter.`,
        )
      }
    } else {
      seenOptionalPositional = true
    }
    seenKeys.add(param.key)
    positional.push(param)
  }

  let variadic: { readonly min: number; readonly max: number; readonly kind: ParamKind } | undefined
  if (raw.syntax.variadic !== undefined) {
    if (!isPlainRecord(raw.syntax.variadic)) throw new CapabilityContractError('syntax.variadic must be an object.')
    assertAllowedKeys(raw.syntax.variadic, VARIADIC_KEYS, 'syntax.variadic')
    const vmin = raw.syntax.variadic.min
    const vmax = raw.syntax.variadic.max
    const vkind = assertNfcString(raw.syntax.variadic.kind, 'syntax.variadic.kind')
    if (typeof vmin !== 'number' || !Number.isSafeInteger(vmin) || vmin < 0) {
      throw new CapabilityContractError('syntax.variadic.min must be a non-negative integer.')
    }
    if (typeof vmax !== 'number' || !Number.isSafeInteger(vmax) || vmax < vmin) {
      throw new CapabilityContractError('syntax.variadic.max must be an integer >= syntax.variadic.min.')
    }
    if (!KIND_SET.has(vkind)) {
      throw new CapabilityContractError(`Invalid syntax.variadic.kind "${vkind}".`)
    }
    variadic = { min: vmin, max: vmax, kind: vkind as ParamKind }
  }

  if (!Array.isArray(raw.syntax.named)) {
    throw new CapabilityContractError('syntax.named must be an array.')
  }
  const named: ParamContract[] = []
  let prevNamedKey: string | undefined
  for (let i = 0; i < raw.syntax.named.length; i++) {
    const param = validateParam(raw.syntax.named[i], `syntax.named[${i}]`)
    if (prevNamedKey !== undefined && prevNamedKey >= param.key) {
      throw new CapabilityContractError(
        `syntax.named must be strictly sorted by key ("${param.key}" after "${prevNamedKey}").`,
      )
    }
    if (seenKeys.has(param.key)) {
      throw new CapabilityContractError(`Named parameter "${param.key}" collides with a positional parameter.`)
    }
    prevNamedKey = param.key
    seenKeys.add(param.key)
    named.push(param)
  }

  let voice: VoiceContract | undefined
  if (domain === 'voice') {
    if (raw.voice === undefined) {
      throw new CapabilityContractError('Voice capabilities must declare a "voice" metadata block.')
    }
    voice = validateVoice(raw.voice)
  } else if (raw.voice !== undefined) {
    throw new CapabilityContractError('Only voice capabilities may declare a "voice" metadata block.')
  }

  const fallback = validateFallback(raw.fallback)

  let conformance: ConformanceRef | undefined
  if (raw.conformance !== undefined) {
    conformance = validateConformance(raw.conformance)
  }

  return {
    v: 1,
    id,
    domain: domain as CapabilityDomain,
    name,
    major,
    profiles,
    syntax: {
      head,
      positional,
      ...(variadic !== undefined ? { variadic } : {}),
      named,
    },
    ...(voice !== undefined ? { voice } : {}),
    fallback,
    ...(conformance !== undefined ? { conformance } : {}),
  }
}

/** Encodes a validated capability contract into canonical `csexp1` (`map@1`) bytes. */
export function encodeCapabilityContract(contract: CapabilityContract): Uint8Array {
  const validated = validateCapabilityContract(contract)
  return encodeCanonical(jsonToCanonical(validated))
}

/** Computes the deterministic content-addressed ID (`cap1:<hex>`) of a capability contract. */
export async function capabilityContractId(contract: CapabilityContract): Promise<string> {
  return 'cap1:' + (await domainSha256(CAPABILITY_DIGEST_DOMAIN, encodeCapabilityContract(contract)))
}

export type InvocationCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string }

/**
 * Checks a parsed Pal form against a capability contract's syntax and literal bounds.
 * `extraAllowedNamed` permits host-level options such as `BAND_OPTIONS` for voice forms.
 */
export function validateCapabilityInvocation(
  contract: CapabilityContract,
  ast: Ast,
  extraAllowedNamed: ReadonlySet<string> = new Set(),
): InvocationCheckResult {
  if (!isList(ast) || ast[0] !== contract.syntax.head) {
    return { ok: false, code: 'WRONG_HEAD', message: `Expected form head "${contract.syntax.head}".` }
  }
  let args: ReturnType<typeof splitArguments>
  try {
    args = splitArguments(ast.slice(1))
  } catch (error) {
    return {
      ok: false,
      code: 'MALFORMED_ARGS',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  const requiredPositional = contract.syntax.positional.filter((p) => p.required).length
  const minPlain = requiredPositional + (contract.syntax.variadic?.min ?? 0)
  const maxPlain = contract.syntax.positional.length + (contract.syntax.variadic?.max ?? 0)
  if (args.plain.length < minPlain || args.plain.length > maxPlain) {
    return {
      ok: false,
      code: 'ARITY_MISMATCH',
      message: `"${contract.syntax.head}" expects ${minPlain}..${maxPlain} positional arguments, got ${args.plain.length}.`,
    }
  }

  const namedByKey = new Map<string, ParamContract>()
  for (const param of contract.syntax.named) namedByKey.set(param.key, param)

  for (const [key, value] of args.named.entries()) {
    const param = namedByKey.get(key)
    if (!param) {
      if (extraAllowedNamed.has(key)) continue
      return { ok: false, code: 'UNKNOWN_OPTION', message: `"${contract.syntax.head}" has no ":${key}".` }
    }
    const checked = checkParamValue(param, value)
    if (!checked.ok) return checked
  }

  for (const param of contract.syntax.named) {
    if (param.required && !args.named.has(param.key)) {
      return { ok: false, code: 'MISSING_REQUIRED', message: `"${contract.syntax.head}" requires ":${param.key}".` }
    }
  }

  for (let i = 0; i < Math.min(args.plain.length, contract.syntax.positional.length); i++) {
    const checked = checkParamValue(contract.syntax.positional[i]!, args.plain[i]!)
    if (!checked.ok) return checked
  }

  if (contract.syntax.variadic) {
    const varKind = contract.syntax.variadic.kind
    for (let i = contract.syntax.positional.length; i < args.plain.length; i++) {
      const checked = checkParamValue({ key: `arg${i + 1}`, kind: varKind }, args.plain[i]!)
      if (!checked.ok) return checked
    }
  }

  return { ok: true }
}

function checkParamValue(param: ParamContract, value: Ast): InvocationCheckResult {
  if (param.kind === 'text') {
    if (!isText(value)) return { ok: false, code: 'TYPE_MISMATCH', message: `":${param.key}" must be quoted text.` }
    if (param.maxLength !== undefined && value.text.length > param.maxLength) {
      return {
        ok: false,
        code: 'MAX_LENGTH',
        message: `":${param.key}" exceeds maxLength ${param.maxLength}.`,
      }
    }
    return { ok: true }
  }
  if (param.kind === 'number') {
    if (isText(value)) {
      return { ok: false, code: 'TYPE_MISMATCH', message: `":${param.key}" must be a number expression.` }
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return { ok: false, code: 'NON_FINITE', message: `":${param.key}" must be finite.` }
      }
      if (param.clamp === 'reject-literal' || param.clamp === 'both') {
        if (param.min !== undefined && value < param.min) {
          return {
            ok: false,
            code: 'BOUNDS_VIOLATION',
            message: `":${param.key}" (${value}) is below min ${param.min}.`,
          }
        }
        if (param.max !== undefined && value > param.max) {
          return {
            ok: false,
            code: 'BOUNDS_VIOLATION',
            message: `":${param.key}" (${value}) exceeds max ${param.max}.`,
          }
        }
      }
    }
    return { ok: true }
  }
  if (param.kind === 'symbol' && typeof value !== 'string') {
    return { ok: false, code: 'TYPE_MISMATCH', message: `":${param.key}" must be a symbol.` }
  }
  return { ok: true }
}

/** Pure in-memory registry of validated `xpscapes-capability@1` contracts. */
export class CapabilityRegistry {
  private readonly byId = new Map<string, CapabilityContract>()
  private readonly byDomainHead = new Map<string, CapabilityContract[]>()

  constructor(contracts: Iterable<CapabilityContract> = []) {
    for (const item of contracts) this.register(item)
  }

  register(raw: CapabilityContract): CapabilityContract {
    const validated = validateCapabilityContract(raw)
    if (this.byId.has(validated.id)) {
      throw new CapabilityContractError(`Duplicate capability contract "${validated.id}".`)
    }
    this.byId.set(validated.id, validated)
    const bucketKey = `${validated.domain}/${validated.syntax.head}`
    const bucket = this.byDomainHead.get(bucketKey) ?? []
    bucket.push(validated)
    bucket.sort((a, b) => a.major - b.major)
    this.byDomainHead.set(bucketKey, bucket)
    return validated
  }

  get(id: string): CapabilityContract | undefined {
    return this.byId.get(id)
  }

  has(id: string): boolean {
    return this.byId.has(id)
  }

  byHead(domain: CapabilityDomain, head: string, major?: number): CapabilityContract | undefined {
    const bucket = this.byDomainHead.get(`${domain}/${head}`)
    if (!bucket || bucket.length === 0) return undefined
    if (major !== undefined) return bucket.find((item) => item.major === major)
    return bucket[bucket.length - 1]
  }

  fallbackOf(id: string): FallbackPolicy | undefined {
    return this.byId.get(id)?.fallback
  }

  forProfile(profile: CapabilityProfile): ReadonlySet<string> {
    const ids = new Set<string>()
    for (const item of this.byId.values()) {
      if (item.profiles.includes(profile)) ids.add(item.id)
    }
    return ids
  }

  list(domain?: CapabilityDomain): readonly CapabilityContract[] {
    const items = [...this.byId.values()]
    const filtered = domain ? items.filter((item) => item.domain === domain) : items
    return filtered.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
}
