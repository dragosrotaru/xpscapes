#!/usr/bin/env node
// Deterministic Wave 3B-2 ceremony artifact generator for xpscapes-node@1:
//   --roots     Builds canonical { v: 1, roots: [...] } sorted by ascending first.id (1..16 roots).
//   --software  Hashes a reproducible CLI tarball and writes canonical statements/software.json.
//   --registry  Probes live seed nodes (optional) and writes canonical statements/nodes.json.

import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { verifyLog } from '@xpscapes/protocol/keylog'
import { nodeOrigin } from '@xpscapes/protocol/node/address'
import { parseAndCheckNodeRegistry } from '@xpscapes/protocol/node/registry'
import { decodeRecord, encodeRecord } from '@xpscapes/protocol/record'
import { loadBootstrap } from '@xpscapes/protocol/scope'
import { readSoftwareFile } from '@xpscapes/protocol/software'
import { parseWireLog } from '../src/modules/identities/_domain/identity.ts'
import {
  verifyNodeChallengeResponse,
  verifyNodeOperatorStatement,
} from '../src/modules/operator/_domain/node-identity.ts'
import { MAX_PINNED_ROOTS, parseRootsFileJson, rootPlaceKey } from '../src/modules/scope/_domain/roots.ts'

const MAX_REGISTRY_TTL_DAYS = 180
const DAY_MS = 86_400_000
const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/
const NODE_KEY_RE = /^nodekey1:[0-9a-f]{64}$/
const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/
const UINT_RE = /^(?:0|[1-9][0-9]*)$/

const encoder = new TextEncoder()

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function parseNonNegativeInt(raw, label) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`${label} must be a non-negative integer.`)
    }
    return raw
  }
  if (typeof raw === 'string' && UINT_RE.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
  }
  throw new Error(`${label} must be a non-negative integer.`)
}

function parsePositiveNumber(raw, label) {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : Number.NaN
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${label} must be a positive number.`)
  }
  return num
}

function normalizeIsoTimestamp(raw, label) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${label} must be an ISO-8601 UTC timestamp.`)
  }
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw new Error(`${label} is not a valid ISO-8601 timestamp: ${raw}`)
  }
  return new Date(ms).toISOString()
}

function readJsonFileStrict(filePath, label) {
  const abs = resolve(filePath)
  const st = lstatSync(abs)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} (${abs}) must be a plain file (symlinks are refused).`)
  }
  try {
    return JSON.parse(readFileSync(abs, 'utf8'))
  } catch (error) {
    throw new Error(`Invalid JSON in ${label} (${abs}): ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
}

function writeJsonOutput(outPath, document) {
  const text = `${JSON.stringify(document, null, 2)}\n`
  if (!outPath) {
    process.stdout.write(text)
    return null
  }
  const abs = resolve(outPath)
  let existing = null
  try {
    existing = lstatSync(abs)
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) {
      throw error
    }
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refused to write --out to symlink target: ${abs}`)
    }
    if (!existing.isFile()) {
      throw new Error(`Refused to write --out to non-file target: ${abs}`)
    }
  }
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text, { encoding: 'utf8', mode: 0o644 })
  return abs
}

/**
 * Validates one or more RootBootstrap objects (1..16), sorts them in strictly ascending
 * `first.id` (chain) order, rejects duplicate chains or `(project, branch)` root places,
 * and returns the canonical `{ v: 1, roots: [...] }` document for `XPS_NODE_ROOTS`.
 */
export async function buildRootsFile(bootstrapInput) {
  const list = Array.isArray(bootstrapInput) ? bootstrapInput : [bootstrapInput]
  if (list.length < 1) {
    throw new Error('At least 1 RootBootstrap is required to build roots.json.')
  }
  if (list.length > MAX_PINNED_ROOTS) {
    throw new Error(`roots.json supports at most ${MAX_PINNED_ROOTS} roots (got ${list.length}).`)
  }

  const validated = []
  const seenChains = new Set()
  const seenPlaces = new Set()

  for (const item of list) {
    if (!isPlainObject(item)) {
      throw new Error('Each RootBootstrap must be a plain JSON object.')
    }
    const bytes = encodeRecord(item)
    const loaded = await loadBootstrap(bytes)
    const chain = loaded.pin.first.id
    if (seenChains.has(chain)) {
      throw new Error(`Duplicate pinned root chain: ${chain}.`)
    }
    const place = rootPlaceKey(loaded.pin.project, loaded.pin.branch)
    if (seenPlaces.has(place)) {
      throw new Error(`Duplicate pinned root place (${loaded.pin.project}, ${loaded.pin.branch}).`)
    }
    seenChains.add(chain)
    seenPlaces.add(place)
    validated.push({
      chain,
      bootstrap: decodeRecord(bytes),
    })
  }

  validated.sort((a, b) => compareUtf8(a.chain, b.chain))
  const document = {
    v: 1,
    roots: validated.map((entry) => entry.bootstrap),
  }
  // Final round-trip validation against the node's exact roots.json parser.
  await parseRootsFileJson(document)
  return document
}

/**
 * Hashes a deterministic CLI tarball and constructs a schema-validated `statements/software.json`
 * document for `software:<product>` (default `software:xpscapes-cli`).
 */
export function buildSoftwareStatement({
  artifactPath,
  filename,
  version,
  sequence,
  issued,
  product = 'xpscapes-cli',
  platform = 'node',
  id = 'cli',
  now,
}) {
  if (typeof artifactPath !== 'string' || !artifactPath.trim()) {
    throw new Error('artifactPath is required to build statements/software.json.')
  }
  const absArtifact = resolve(artifactPath)
  const st = lstatSync(absArtifact)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Artifact path (${absArtifact}) must be a plain file (symlinks are refused).`)
  }
  const data = readFileSync(absArtifact)
  if (data.byteLength <= 0) {
    throw new Error(`Artifact file (${absArtifact}) must not be empty.`)
  }
  const sha256 = `sha256:${createHash('sha256').update(data).digest('hex')}`
  const resolvedSequence = parseNonNegativeInt(sequence, 'sequence')
  const checkNow = now ?? new Date()
  if (!(checkNow instanceof Date) || !Number.isFinite(checkNow.getTime())) {
    throw new Error('now must be a valid Date.')
  }
  const issuedIso = issued !== undefined ? normalizeIsoTimestamp(issued, 'issued') : checkNow.toISOString()
  const resolvedFilename = filename ?? basename(absArtifact)

  const document = {
    v: 1,
    kind: 'software-release',
    sequence: resolvedSequence,
    product,
    version,
    issued: issuedIso,
    artifacts: [
      {
        id,
        platform,
        filename: resolvedFilename,
        sha256,
        bytes: data.byteLength,
      },
    ],
  }

  return readSoftwareFile(
    encoder.encode(JSON.stringify(document)),
    { project: `software:${product}`, sequence: resolvedSequence },
    checkNow,
  )
}

function probeFetchOpts(extra = {}) {
  return {
    ...extra,
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  }
}

/**
 * Probes a live `xpscapes-node@1` origin over `/api/v1/health`, live Ed25519 `/api/v1/challenge`,
 * `/api/v1/operator`, and `/api/v1/identities/:operator`, cryptographically verifying the
 * hardware-signed `xpscapes-node-operator@1` statement before returning a registry entry.
 */
export async function probeLiveNode(origin, { fetchImpl = fetch, now, allowPlainHttp = false } = {}) {
  const target = nodeOrigin(origin, { allowPlainHttp })

  const healthRes = await fetchImpl(`${target}/api/v1/health`, probeFetchOpts())
  if (!healthRes.ok) {
    throw new Error(`GET ${target}/api/v1/health failed with HTTP ${healthRes.status}.`)
  }
  const health = await healthRes.json()
  if (
    !health ||
    health.ok !== true ||
    health.protocol !== 'xpscapes-node@1' ||
    typeof health.nodeKey !== 'string' ||
    !NODE_KEY_RE.test(health.nodeKey)
  ) {
    throw new Error(`Unexpected health payload from ${target}.`)
  }

  const nonce = randomBytes(16).toString('hex')
  const chalRes = await fetchImpl(
    `${target}/api/v1/challenge`,
    probeFetchOpts({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    }),
  )
  if (!chalRes.ok) {
    throw new Error(`POST ${target}/api/v1/challenge failed with HTTP ${chalRes.status}.`)
  }
  const chal = await chalRes.json()
  verifyNodeChallengeResponse(chal, {
    expectedNodeKey: health.nodeKey,
    expectedNonce: nonce,
    expectedOrigin: target,
    ...(now ? { now } : {}),
  })

  const opRes = await fetchImpl(`${target}/api/v1/operator`, probeFetchOpts())
  if (!opRes.ok) {
    throw new Error(
      `GET ${target}/api/v1/operator failed with HTTP ${opRes.status} (register operator statement first).`,
    )
  }
  const op = await opRes.json()
  if (!isPlainObject(op) || typeof op.id !== 'string' || !STMT_ID_RE.test(op.id) || !isPlainObject(op.statement)) {
    throw new Error(`Malformed /api/v1/operator payload from ${target}.`)
  }

  const verifyOperator = async (person) => {
    const idRes = await fetchImpl(`${target}/api/v1/identities/${encodeURIComponent(person)}`, probeFetchOpts())
    if (!idRes.ok) return null
    const idPayload = await idRes.json()
    if (!isPlainObject(idPayload) || !Array.isArray(idPayload.log)) return null
    const { signed } = parseWireLog(idPayload.log)
    const checked = await verifyLog(signed)
    if (checked.status !== 'valid' || checked.state.person !== person) {
      throw new Error(`Invalid operator key log for ${person} served by ${target}: ${checked.status}.`)
    }
    return { state: checked.state }
  }

  const verified = await verifyNodeOperatorStatement(op.statement, {
    expectedNodeKey: health.nodeKey,
    allowAnySequence: true,
    verifyOperator,
    ...(now ? { now } : {}),
  })

  if (verified.id !== op.id) {
    throw new Error(`Operator statement ID mismatch on ${target}: expected ${verified.id}, got ${op.id}.`)
  }
  if (verified.record.originHint !== target) {
    throw new Error(
      `Operator statement originHint mismatch on ${target}: expected ${target}, got ${verified.record.originHint}.`,
    )
  }
  if (health.operator && health.operator !== verified.record.operator) {
    throw new Error(`Operator mismatch between /api/v1/health and signed operator statement on ${target}.`)
  }

  return {
    nodeKey: verified.record.nodeKey,
    originHint: verified.record.originHint,
    operator: verified.record.operator,
    operatorStatement: verified.id,
    roles: [...verified.record.roles],
    region: verified.record.region,
    since: verified.record.since,
    expires: verified.record.expires,
  }
}

/**
 * Validates and builds a canonical `statements/nodes.json` Node Registry document for
 * `registry:xpscapes` / `main`:
 * - Enforces `0 < ttlDays <= 180`.
 * - Requires at least 2 distinct `nodeKey`s.
 * - Requires verified `operator` (`keylog1:...`) and `operatorStatement` (`stmt1:...`) on every entry.
 * - Sorts entries deterministically by `nodeKey` and validates with `parseAndCheckNodeRegistry`.
 */
export function buildNodeRegistryStatement({
  nodes,
  sequence,
  issued,
  ttlDays = MAX_REGISTRY_TTL_DAYS,
  now,
  allowPlainHttp = false,
  clampEntryExpires = false,
}) {
  const resolvedSequence = parseNonNegativeInt(sequence, 'sequence')
  const resolvedTtlDays = parsePositiveNumber(ttlDays, 'ttlDays')
  if (resolvedTtlDays > MAX_REGISTRY_TTL_DAYS) {
    throw new Error(`ttlDays (${resolvedTtlDays}) must not exceed ${MAX_REGISTRY_TTL_DAYS} days.`)
  }
  if (!Array.isArray(nodes) || nodes.length < 2) {
    throw new Error('Node registry requires at least 2 independent seed nodes with distinct nodeKeys.')
  }

  const checkNow = now ?? new Date()
  if (!(checkNow instanceof Date) || !Number.isFinite(checkNow.getTime())) {
    throw new Error('now must be a valid Date.')
  }
  const issuedIso = issued !== undefined ? normalizeIsoTimestamp(issued, 'issued') : checkNow.toISOString()
  const issuedMs = Date.parse(issuedIso)
  const expiresMs = issuedMs + Math.round(resolvedTtlDays * DAY_MS)
  const expiresIso = new Date(expiresMs).toISOString()

  const seenKeys = new Set()
  const normalizedEntries = nodes.map((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new Error(`Node entry at index ${index} must be an object.`)
    }
    if (typeof raw.nodeKey !== 'string' || !NODE_KEY_RE.test(raw.nodeKey)) {
      throw new Error(`Node entry at index ${index} has invalid nodeKey.`)
    }
    if (seenKeys.has(raw.nodeKey)) {
      throw new Error(`Duplicate nodeKey in node registry: ${raw.nodeKey}.`)
    }
    seenKeys.add(raw.nodeKey)

    if (typeof raw.operator !== 'string' || !PERSON_ID_RE.test(raw.operator)) {
      throw new Error(`Node entry ${raw.nodeKey} is missing a valid operator keylog1 ID.`)
    }
    if (typeof raw.operatorStatement !== 'string' || !STMT_ID_RE.test(raw.operatorStatement)) {
      throw new Error(`Node entry ${raw.nodeKey} is missing a valid operatorStatement stmt1 ID.`)
    }

    const sinceIso = raw.since !== undefined ? normalizeIsoTimestamp(raw.since, 'since') : issuedIso
    let entryExpiresIso = raw.expires !== undefined ? normalizeIsoTimestamp(raw.expires, 'expires') : expiresIso
    if (clampEntryExpires && Date.parse(entryExpiresIso) > expiresMs) {
      entryExpiresIso = expiresIso
    }

    return {
      nodeKey: raw.nodeKey,
      originHint: raw.originHint,
      operator: raw.operator,
      operatorStatement: raw.operatorStatement,
      roles: Array.isArray(raw.roles) ? [...raw.roles] : raw.roles,
      region: raw.region,
      since: sinceIso,
      expires: entryExpiresIso,
    }
  })

  if (seenKeys.size < 2) {
    throw new Error('Node registry requires at least 2 distinct nodeKeys.')
  }

  normalizedEntries.sort((a, b) => compareUtf8(a.nodeKey, b.nodeKey))

  const candidate = {
    v: 1,
    kind: 'node-registry',
    sequence: resolvedSequence,
    issued: issuedIso,
    expires: expiresIso,
    nodes: normalizedEntries,
  }

  const checked = parseAndCheckNodeRegistry(candidate, checkNow, { allowPlainHttp })
  if (checked.status !== 'active') {
    throw new Error(`Generated node registry is not active: ${checked.reason}`)
  }
  if (checked.activeNodes.length !== normalizedEntries.length) {
    throw new Error(
      `All node registry entries must be active at issuance (${checked.activeNodes.length} of ${normalizedEntries.length} active).`,
    )
  }
  return checked.registry
}

const USAGE = `Usage:
  node apps/node/deploy/prepare-statements.mjs --roots <root-bootstrap.json> [--roots <more.json> ...] [--out <roots.json>]
  node apps/node/deploy/prepare-statements.mjs --software --tarball <xpscapes-cli-x.y.z.tgz> --version <x.y.z> --sequence <n> [--issued <iso>] [--out <statements/software.json>]
  node apps/node/deploy/prepare-statements.mjs --registry --node <origin1> --node <origin2> [--sequence <n>] [--ttl-days <1..180>] [--issued <iso>] [--allow-http] [--out <statements/nodes.json>]
  node apps/node/deploy/prepare-statements.mjs --registry --nodes-json <nodes.json> --sequence <n> [--ttl-days <1..180>] [--issued <iso>] [--allow-http] [--out <statements/nodes.json>]
`

export async function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      roots: { type: 'string', multiple: true },
      software: { type: 'boolean' },
      registry: { type: 'boolean' },
      tarball: { type: 'string' },
      filename: { type: 'string' },
      product: { type: 'string' },
      version: { type: 'string' },
      sequence: { type: 'string' },
      issued: { type: 'string' },
      'ttl-days': { type: 'string' },
      node: { type: 'string', multiple: true },
      'nodes-json': { type: 'string' },
      'allow-http': { type: 'boolean' },
      out: { type: 'string' },
    },
  })

  if (values.help) {
    process.stdout.write(USAGE)
    return 0
  }

  const modes = [Boolean(values.roots?.length), Boolean(values.software), Boolean(values.registry)].filter(Boolean)
  if (modes.length !== 1) {
    process.stderr.write(`Specify exactly one mode: --roots, --software, or --registry.\n\n${USAGE}`)
    return 2
  }

  if (values.roots?.length) {
    const bootstraps = values.roots.map((filePath) => readJsonFileStrict(filePath, '--roots'))
    const doc = await buildRootsFile(bootstraps)
    const written = writeJsonOutput(values.out, doc)
    if (written) {
      process.stdout.write(`Wrote ${written} (${doc.roots.length} pinned root${doc.roots.length === 1 ? '' : 's'}).\n`)
    }
    return 0
  }

  if (values.software) {
    if (!values.tarball || !values.version || values.sequence === undefined) {
      process.stderr.write(`--software requires --tarball, --version, and --sequence.\n\n${USAGE}`)
      return 2
    }
    const doc = buildSoftwareStatement({
      artifactPath: values.tarball,
      filename: values.filename,
      product: values.product ?? 'xpscapes-cli',
      version: values.version,
      sequence: values.sequence,
      issued: values.issued,
    })
    const written = writeJsonOutput(values.out, doc)
    if (written) {
      const artifact = doc.artifacts[0]
      process.stdout.write(`Wrote ${written} (${artifact.filename}, ${artifact.bytes} bytes, ${artifact.sha256}).\n`)
    }
    return 0
  }

  // --registry mode
  const origins = values.node ?? []
  const loadedNodes = []
  if (values['nodes-json']) {
    const raw = readJsonFileStrict(values['nodes-json'], '--nodes-json')
    if (!Array.isArray(raw)) {
      throw new Error('--nodes-json must contain a JSON array of node entries.')
    }
    loadedNodes.push(...raw)
  }
  const allowPlainHttp = Boolean(values['allow-http'])
  for (const origin of origins) {
    loadedNodes.push(await probeLiveNode(origin, { allowPlainHttp }))
  }
  if (loadedNodes.length < 2) {
    process.stderr.write(`--registry requires at least 2 nodes via --node or --nodes-json.\n\n${USAGE}`)
    return 2
  }
  const doc = buildNodeRegistryStatement({
    nodes: loadedNodes,
    sequence: values.sequence ?? 0,
    issued: values.issued,
    ttlDays: values['ttl-days'] ?? MAX_REGISTRY_TTL_DAYS,
    allowPlainHttp: Boolean(values['allow-http']),
    clampEntryExpires: origins.length > 0,
  })
  const written = writeJsonOutput(values.out, doc)
  if (written) {
    process.stdout.write(
      `Wrote ${written} (${doc.nodes.length} seed nodes, sequence ${doc.sequence}, expires ${doc.expires}).\n`,
    )
  }
  return 0
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    const code = await runCli()
    if (code !== 0) process.exit(code)
  } catch (error) {
    process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
