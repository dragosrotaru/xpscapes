import {
  effectiveRegistryDeadline,
  mayKeep,
  noRootText,
  roleOf,
  ROOT_BOOTSTRAP,
  SCOPE_LIMITS,
  usableText,
} from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import { readRegistryFile } from '../../../../../../packages/protocol/src/modules/node/_domain/registry.ts'
import { appliedOwners, reviewOwners, trustFile, type OfferNotes } from './owner-review.ts'
import {
  acceptedTrust,
  EVIDENCE_FORM,
  EVIDENCE_TOO_LARGE,
  MAX_PROOF,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  officialRegistryIgnoredText,
  officialRegistryTrust,
  openScoped,
  readEvidence,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { checkLaterProofs, readLaterProofs, readOptionalBytes } from '../../../lib/later-proofs.ts'
import { ScopeRefusal } from '../../downloads/_domain/scope-report.ts'
import { nonce, verifyChallenge } from '../_domain/liveness.ts'
import { readCatalog, readRelease, withReportSource, type Catalog, type Release } from './catalog.ts'
import { examine } from './inspect.ts'
import { nodeApi } from './node-api.ts'

export const REGISTRY_PROJECT = OFFICIAL_REGISTRY_PROJECT
export const REGISTRY_BRANCH = OFFICIAL_REGISTRY_BRANCH
/** Built-in root pin of the official registry reader, imported directly from the protocol package. */
export const REGISTRY_BOOTSTRAP: string | null = ROOT_BOOTSTRAP

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type RegistryFiles = {
  file: File
  proof: File
  trust?: File
  evidence?: File
  later?: readonly File[]
}
export type VerifyRegistryOptions = {
  bootstrap?: string | null
  now?: () => number
}
export type Search = {
  files: RegistryFiles
  registryId: string
  keys: string[]
  releaseId: string
  trust: File
  notes?: OfferNotes
  later?: readonly File[]
}
export type RecoveryRequest =
  | { op: 'registry'; files: RegistryFiles }
  | { op: 'recover'; search: Search }
  | { op: 'serverOwners'; search: Search }
export type Attempt = { nodeKey: string; origin: string; message: string }
export const MAX_REPLICAS = 4

function checkSize(file: File, label = 'proof or trust') {
  if (!file.size || file.size > MAX_PROOF) throw Error(`Choose a nonempty ${label} file of at most 2 MiB.`)
}

async function readUtf8Bounded(file: File, limit: number, sizeMessage: string, utf8Message: string) {
  if (!file.size || file.size > limit) throw Error(sizeMessage)
  const raw = new Uint8Array(await file.arrayBuffer())
  if (!raw.byteLength || raw.byteLength > limit) throw Error(sizeMessage)
  try {
    return UTF8.decode(raw)
  } catch {
    throw Error(utf8Message)
  }
}

function checkEvidenceForm(text: string | undefined, current: string | null) {
  if (text === undefined || current !== null) return current
  try {
    readEvidence(text)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : EVIDENCE_FORM
  }
}

export async function verifyRegistry(
  { file, proof, trust, evidence, later }: RegistryFiles,
  options?: VerifyRegistryOptions,
) {
  if (!file.size || file.size > 4 * 1024 * 1024) throw Error('Choose a registry package of at most 4 MiB.')
  const proofText = await readUtf8Bounded(
    proof,
    MAX_PROOF,
    'Choose a nonempty proof file of at most 2 MiB.',
    'Choose a readable UTF-8 file for the registry proof.',
  )
  const laterTexts = await readLaterProofs(later)

  // A refused evidence file never stops the check with material already held.
  let evidenceText: string | undefined
  let evidenceRefusal: string | null = null
  if (evidence) {
    if (evidence.size > SCOPE_LIMITS.evidenceBytes) evidenceRefusal = EVIDENCE_TOO_LARGE
    else {
      const raw = await readOptionalBytes(evidence)
      if (!raw) evidenceRefusal = 'Could not read the evidence file. Choose it again.'
      else if (raw.byteLength > SCOPE_LIMITS.evidenceBytes) evidenceRefusal = EVIDENCE_TOO_LARGE
      else {
        try {
          evidenceText = UTF8.decode(raw)
        } catch {
          evidenceRefusal = 'Choose a readable UTF-8 file for the evidence.'
        }
      }
    }
  }

  // A mismatched or unreadable saved registry trust file is ignored so verification starts from the pinned root.
  let savedTrustText: string | undefined
  let preIgnored: string | null = null
  if (trust) {
    if (trust.size > MAX_PROOF) preIgnored = officialRegistryIgnoredText('The verification file is too large.')
    else {
      const raw = await readOptionalBytes(trust)
      if (!raw) preIgnored = officialRegistryIgnoredText('Could not read the file. Choose it again.')
      else if (raw.byteLength > MAX_PROOF)
        preIgnored = officialRegistryIgnoredText('The verification file is too large.')
      else {
        try {
          savedTrustText = UTF8.decode(raw)
        } catch {
          preIgnored = officialRegistryIgnoredText('The trust file is not valid UTF-8 text.')
        }
      }
    }
  }

  const clock = options?.now ?? (() => Date.now())
  const bootstrap = options?.bootstrap === undefined ? REGISTRY_BOOTSTRAP : options.bootstrap
  if (bootstrap === null) {
    throw new ScopeRefusal(
      { status: 'cannot-verify', code: 'D-NO-ROOT', reason: noRootText(REGISTRY_PROJECT), need: [] },
      checkEvidenceForm(evidenceText, evidenceRefusal),
      preIgnored,
    )
  }

  let resolved: Awaited<ReturnType<typeof officialRegistryTrust>>
  try {
    resolved = await officialRegistryTrust(savedTrustText, bootstrap)
  } catch (error) {
    throw new ScopeRefusal(
      {
        status: 'invalid',
        code: 'D-ROOT',
        reason: error instanceof Error ? error.message : String(error),
      },
      checkEvidenceForm(evidenceText, evidenceRefusal),
      preIgnored,
    )
  }
  const trustIgnored = preIgnored ?? resolved.ignored
  const trusted = resolved.trust

  const openedResult = await openScoped(new Uint8Array(await file.arrayBuffer()), proofText, trusted, {
    now: new Date(clock()),
    ...(laterTexts === undefined ? {} : { later: laterTexts }),
    ...(evidenceText === undefined ? {} : { evidence: evidenceText }),
    bootstrap,
    expected: { project: REGISTRY_PROJECT, branch: REGISTRY_BRANCH },
  })
  const finalEvidenceRefusal = evidenceRefusal ?? openedResult.evidence?.refused ?? null
  const { check, opened } = openedResult
  if (check.status !== 'verified') throw new ScopeRefusal(check, finalEvidenceRefusal, trustIgnored)
  if (!opened) throw Error('The check did not return a signed registry package.')

  const afterOpen = new Date(clock())
  if (!mayKeep(check, afterOpen))
    throw new ScopeRefusal(
      { status: 'cannot-verify', code: 'D-USABLE', reason: usableText(check.usableUntil!), need: [] },
      finalEvidenceRefusal,
      trustIgnored,
    )

  const { item, release, project, branch } = opened
  if (roleOf(project) !== 'registry' || project !== REGISTRY_PROJECT || branch !== REGISTRY_BRANCH)
    throw Error('Choose a release from the official registry project.')
  const result = readRegistryFile(item.files.get('statements/nodes.json'), release.sequence, afterOpen)
  if (result.status !== 'active') throw Error(result.reason)
  if (result.registry.nodes.some((node) => !node.operatorStatement))
    throw Error('Every registry entry must include an operator statement ID (operatorStatement).')

  const deadline = effectiveRegistryDeadline(check.usableUntil, result.registry)
  const servers = result.registry.nodes
    .filter((node) => node.roles.some((role) => ['mirror', 'releases', 'seed'].includes(role)))
    .map((node) => ({
      ...node,
      deadline: effectiveRegistryDeadline(check.usableUntil, result.registry, node),
    }))

  const saveMs = clock()
  const saveDate = new Date(saveMs)
  if (!mayKeep(check, saveDate))
    throw new ScopeRefusal(
      { status: 'cannot-verify', code: 'D-USABLE', reason: usableText(check.usableUntil!), need: [] },
      finalEvidenceRefusal,
      trustIgnored,
    )
  if (!(saveMs < deadline)) throw Error('The registry has expired. Check an updated list before searching again.')

  const next = trustFile(await acceptedTrust(trusted, opened, saveDate), 'registry-trust-next.json')
  // A server or permission can expire while preparing the next trust file. Use one instant
  // for both lists so no server appears as active and expired at the same time.
  const now = clock()
  if (!mayKeep(check, new Date(now)))
    throw new ScopeRefusal(
      { status: 'cannot-verify', code: 'D-USABLE', reason: usableText(check.usableUntil!), need: [] },
      finalEvidenceRefusal,
      trustIgnored,
    )
  if (!(now < deadline)) throw Error('The registry has expired. Check an updated list before searching again.')
  const active = new Set(result.activeNodes.map((node) => node.nodeKey))
  const nodes = servers.filter((node) => active.has(node.nodeKey) && now < node.deadline)
  if (!nodes.length) throw Error('No active node in this registry serves releases or mirrors.')
  return {
    deadline,
    usableUntil: check.usableUntil,
    project,
    branch,
    id: release.id,
    sequence: release.sequence,
    expires: result.registry.expires,
    nodes,
    ended: servers.filter((node) => node.deadline <= now).map((node) => node.nodeKey),
    owners: appliedOwners(opened),
    next,
    trustIgnored,
    evidenceRefusal: finalEvidenceRefusal,
  }
}
export type Directory = Awaited<ReturnType<typeof verifyRegistry>>

function currentRegistry(deadline: number, clock: () => number = () => Date.now()) {
  const now = clock()
  if (!(now < deadline)) throw Error('The registry has expired. Check an updated list before searching again.')
  return now
}

type Update = (message: string) => void
type Read<T> = (args: {
  catalog: Catalog
  release: Release
  signal: AbortSignal
  request: typeof fetch
  active: () => void
  stage: (message: string, failure: string) => void
}) => Promise<T>

async function attempt<T>(
  node: Directory['nodes'][number],
  deadline: number,
  search: Search,
  update: Update,
  read: Read<T>,
  clock: () => number,
) {
  const { originHint: origin, nodeKey } = node
  const end = node.deadline
  const now = clock()
  // The authority to use the list may end before a particular server goes offline.
  if (now < Date.parse(node.since) || now >= end) throw Error('This server is outside its service dates.')
  const signal = AbortSignal.timeout(Math.min(end - now, 45000))
  function active() {
    currentRegistry(deadline, clock)
    const time = clock()
    if (time < Date.parse(node.since) || time >= end) throw Error('This server is outside its service dates.')
    if (signal.aborted) throw Error('The server took too long to respond.')
  }
  // Each lookup can make several requests. An inactive tab can resume before a timeout fires.
  const request: typeof fetch = (url, options) => {
    active()
    return fetch(url, options)
  }
  let stage = 'Could not verify the server key and time.'
  try {
    update('Checking the server key…')
    const challenge = nonce()
    const response = await nodeApi(origin, signal, undefined, request).challenge(challenge)
    await verifyChallenge(response, { origin, nonce: challenge, nodeKey })
    active()
    stage = 'Could not read the catalog.'
    update('Looking for this release…')
    const catalog = await readCatalog(origin, signal, request)
    const release = catalog.repos.flatMap((repo) => repo.releases).find((entry) => entry.id === search.releaseId)
    if (!release) {
      stage = 'This release is missing from the catalog.'
      throw Error(stage)
    }
    active()
    const result = await read({
      catalog,
      release,
      signal,
      request,
      active,
      stage(message, failure) {
        stage = failure
        update(message)
      },
    })
    active()
    return result
  } catch (error) {
    active()
    if (error instanceof TypeError && !signal.aborted) {
      throw Error('Cannot reach the server. It may be offline or may block this site.', { cause: error })
    }
    throw Error(stage, { cause: error })
  }
}

// Run inside a dedicated worker. Terminating it cancels all outstanding work, including signature checks.
async function find<T>(
  search: Search,
  report: (attempt: Attempt) => void,
  read: Read<T>,
  success: string,
  failure: string,
  options?: VerifyRegistryOptions,
) {
  const { keys, releaseId, trust } = search
  if (!/^stmt1:[0-9a-f]{64}$/.test(releaseId)) throw Error('Enter the full release ID starting with stmt1:.')
  checkSize(trust, 'trust')
  checkLaterProofs(search.later)
  if (keys.length < 1 || keys.length > MAX_REPLICAS || new Set(keys).size !== keys.length)
    throw Error('Select between one and four different servers.')
  const clock = options?.now ?? (() => Date.now())
  // Recheck the signed files on every search. A tab can remain open past expiry, or a file can change on disk.
  const directory = await verifyRegistry(search.files, options)
  if (directory.id !== search.registryId) throw Error('The registry changed. Check it again before choosing servers.')
  // A selected server may have expired while the page slept. Never replace it
  // with an unselected one. An unknown selection still invalidates the request.
  const nodes = keys
    .filter((key) => !directory.ended.includes(key))
    .map((key) => {
      const node = directory.nodes.find((entry) => entry.nodeKey === key)
      if (!node) throw Error('A selected server is no longer active. Check the registry again.')
      return node
    })
  if (!nodes.length) throw Error('The selected servers have expired. Choose another server.')
  for (const node of nodes) {
    currentRegistry(directory.deadline, clock)
    const update = (message: string) => report({ nodeKey: node.nodeKey, origin: node.originHint, message })
    try {
      const result = await attempt(node, directory.deadline, search, update, read, clock)
      currentRegistry(directory.deadline, clock)
      if (clock() >= node.deadline) throw Error('This server is outside its service dates.')
      update(success)
      return { ...result, serverDeadline: node.deadline }
    } catch (error) {
      currentRegistry(directory.deadline, clock)
      update(error instanceof Error ? error.message : 'Could not verify this copy.')
    }
  }
  throw Error(failure)
}

// A review is a separate, explicit request. Stop on a conflict so another server cannot silently settle it.
export function checkServerOwners(search: Search, report: (attempt: Attempt) => void, options?: VerifyRegistryOptions) {
  return find(
    search,
    report,
    async ({ catalog, release, signal, request, stage }) => {
      stage('Checking the public ownership records…', 'Could not check the records against your starting policy.')
      const from = withReportSource(catalog, release).reportSource
      if (!from) throw Error('No matching release.')
      return reviewOwners({ file: search.trust, expected: release, from }, signal, request)
    },
    'Read the ownership records. Review them before you continue.',
    'None of these servers provided ownership records for your Scape. Your file is unchanged.',
    options,
  )
}

export function recover(search: Search, report: (attempt: Attempt) => void, options?: VerifyRegistryOptions) {
  return find(
    search,
    report,
    async ({ catalog, release, signal, request, stage, active }) => {
      stage('Downloading the package and proof…', 'Could not download the package and proof.')
      const { file, proof } = await readRelease(release, signal, request)
      active()
      stage(
        'Checking the files and owner signatures…',
        'The package, proof or owner records did not match. Check the release ID and your Scape trust file.',
      )
      const source = { file, pin: release.manifest, proof, trust: search.trust, later: search.later, listing: release }
      // The catalog is a hint. examine checks the signed ID, project, branch, sequence and package digest.
      const original = await examine(source, { ...source, notes: search.notes })
      return { source, original, origin: catalog.origin }
    },
    'Verified the server, owner signatures and package.',
    'None of the selected servers supplied a verified copy. Your open Scape is unchanged.',
    options,
  )
}

export type Recovered = Awaited<ReturnType<typeof recover>>
