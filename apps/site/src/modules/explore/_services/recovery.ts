import {
  effectiveRegistryDeadline,
  roleOf,
} from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import { readRegistryFile } from '../../../../../../packages/protocol/src/modules/node/_domain/registry.ts'
import { appliedOwners, reviewOwners, trustFile, type OfferNotes } from './owner-review.ts'
import {
  MAX_PROOF,
  openRelease,
  acceptedTrust,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { checkLaterProofs, readLaterProofs } from '../../../lib/later-proofs.ts'
import { nonce, verifyChallenge } from '../_domain/liveness.ts'
import { readCatalog, readRelease, withReportSource, type Catalog, type Release } from './catalog.ts'
import { examine } from './inspect.ts'
import { nodeApi } from './node-api.ts'

type RegistryFiles = { file: File; proof: File; trust: File; later?: readonly File[] }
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

function checkSize(file: File) {
  if (!file.size || file.size > MAX_PROOF) throw Error('Choose a nonempty proof or trust file of at most 2 MiB.')
}

export async function verifyRegistry({ file, proof, trust, later }: RegistryFiles) {
  if (!file.size || file.size > 4 * 1024 * 1024) throw Error('Choose a registry package of at most 4 MiB.')
  checkSize(proof)
  checkSize(trust)
  const trusted = await trust.text()
  const checked = await openRelease(new Uint8Array(await file.arrayBuffer()), await proof.text(), trusted, undefined, {
    later: await readLaterProofs(later),
  })
  const { item, release, project, branch } = checked
  if (roleOf(project) !== 'registry') throw Error('Choose a release from a registry project.')
  const result = readRegistryFile(item.files.get('statements/nodes.json'), release.sequence, new Date())
  if (result.status !== 'active') throw Error(result.reason)
  const deadline = effectiveRegistryDeadline(null, result.registry)
  const servers = result.registry.nodes
    .filter((node) => node.roles.some((role) => ['mirror', 'releases', 'seed'].includes(role)))
    .map((node) => ({ ...node, deadline: effectiveRegistryDeadline(null, result.registry, node) }))
  const next = trustFile(await acceptedTrust(trusted, checked), 'registry-trust-next.json')
  // A server can expire while we prepare the next trust file. Use one instant
  // for both lists so no server appears as active and expired at the same time.
  const now = currentRegistry(deadline)
  const active = new Set(result.activeNodes.map((node) => node.nodeKey))
  const nodes = servers.filter((node) => active.has(node.nodeKey) && now < node.deadline)
  if (!nodes.length) throw Error('No active node in this registry serves releases or mirrors.')
  return {
    deadline,
    project,
    branch,
    id: release.id,
    sequence: release.sequence,
    expires: result.registry.expires,
    nodes,
    ended: servers.filter((node) => node.deadline <= now).map((node) => node.nodeKey),
    owners: appliedOwners(checked),
    next,
  }
}
export type Directory = Awaited<ReturnType<typeof verifyRegistry>>

function currentRegistry(deadline: number) {
  const now = Date.now()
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
) {
  const { originHint: origin, nodeKey } = node
  const end = node.deadline
  const now = Date.now()
  // The authority to use the list may end before a particular server goes offline.
  if (now < Date.parse(node.since) || now >= end) throw Error('This server is outside its service dates.')
  const signal = AbortSignal.timeout(Math.min(end - now, 45000))
  function active() {
    currentRegistry(deadline)
    const time = Date.now()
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
) {
  const { keys, releaseId, trust } = search
  if (!/^stmt1:[0-9a-f]{64}$/.test(releaseId)) throw Error('Enter the full release ID starting with stmt1:.')
  checkSize(trust)
  checkLaterProofs(search.later)
  if (keys.length < 1 || keys.length > MAX_REPLICAS || new Set(keys).size !== keys.length)
    throw Error('Select between one and four different servers.')
  // Recheck the signed files on every search. A tab can remain open past expiry, or a file can change on disk.
  const directory = await verifyRegistry(search.files)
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
    currentRegistry(directory.deadline)
    const update = (message: string) => report({ nodeKey: node.nodeKey, origin: node.originHint, message })
    try {
      const result = await attempt(node, directory.deadline, search, update, read)
      currentRegistry(directory.deadline)
      if (Date.now() >= node.deadline) throw Error('This server is outside its service dates.')
      update(success)
      return { ...result, serverDeadline: node.deadline }
    } catch (error) {
      currentRegistry(directory.deadline)
      update(error instanceof Error ? error.message : 'Could not verify this copy.')
    }
  }
  throw Error(failure)
}

// A review is a separate, explicit request. Stop on a conflict so another server cannot silently settle it.
export function checkServerOwners(search: Search, report: (attempt: Attempt) => void) {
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
  )
}

export function recover(search: Search, report: (attempt: Attempt) => void) {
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
  )
}

export type Recovered = Awaited<ReturnType<typeof recover>>
