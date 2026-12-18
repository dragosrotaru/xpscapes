import {
  readRegistryFile,
  type NodeRegistryEntry,
} from '../../../../../../packages/protocol/src/modules/node/_domain/registry.ts'
import { MAX_PROOF, openRelease } from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { readLaterProofs } from '../../../lib/later-proofs.ts'
import { nonce, verifyChallenge } from '../_domain/liveness.ts'
import { readCatalog, readRelease } from './catalog.ts'
import { examine } from './inspect.ts'
import { nodeApi } from './node-api.ts'

type RegistryFiles = { file: File; proof: File; trust: File; later?: readonly File[] }
export type Search = {
  files: RegistryFiles
  registryId: string
  keys: string[]
  releaseId: string
  trust: File
}
export type RecoveryRequest = { op: 'registry'; files: RegistryFiles } | { op: 'recover'; search: Search }
export type Attempt = { nodeKey: string; origin: string; message: string }
export const MAX_REPLICAS = 4

function checkSize(file: File) {
  if (!file.size || file.size > MAX_PROOF) throw Error('Choose a nonempty proof or trust file of at most 2 MiB.')
}

export async function verifyRegistry({ file, proof, trust, later }: RegistryFiles) {
  if (!file.size || file.size > 4 * 1024 * 1024) throw Error('Choose a registry package of at most 4 MiB.')
  checkSize(proof)
  checkSize(trust)
  const { item, release, project, branch } = await openRelease(
    new Uint8Array(await file.arrayBuffer()),
    await proof.text(),
    await trust.text(),
    undefined,
    { later: await readLaterProofs(later) },
  )
  if (!/^registry:[a-z0-9][a-z0-9._-]*$/.test(project)) throw Error('Choose a release from a registry project.')
  const result = readRegistryFile(item.files.get('statements/nodes.json'), release.sequence, new Date())
  if (result.status !== 'active') throw Error(result.reason)
  const nodes = result.activeNodes.filter((node) =>
    node.roles.some((role) => ['mirror', 'releases', 'seed'].includes(role)),
  )
  if (!nodes.length) throw Error('No active node in this registry serves releases or mirrors.')
  return { project, branch, id: release.id, sequence: release.sequence, expires: result.registry.expires, nodes }
}
export type Directory = Awaited<ReturnType<typeof verifyRegistry>>

async function attempt(node: NodeRegistryEntry, search: Search, update: (message: string) => void) {
  const { originHint: origin, nodeKey } = node
  const end = Date.parse(node.expires)
  const now = Date.now()
  // Each entry ends no later than its registry. Stop in-flight downloads at that boundary too.
  if (now < Date.parse(node.since) || now >= end) throw Error('This server is outside its service dates.')
  const signal = AbortSignal.timeout(Math.min(end - now, 45000))
  function active() {
    const time = Date.now()
    if (time < Date.parse(node.since) || time >= end) throw Error('This server is outside its service dates.')
    if (signal.aborted) throw Error('The server took too long to respond.')
  }
  const mismatch = 'The package, proof or owner records did not match. Check the release ID and your Scape trust file.'
  let stage = 'Could not verify the server key and time.'
  try {
    update('Checking the server key…')
    const challenge = nonce()
    const response = await nodeApi(origin, signal).challenge(challenge)
    await verifyChallenge(response, { origin, nonce: challenge, nodeKey })
    active()
    stage = 'Could not read the catalog.'
    update('Looking for this release…')
    const catalog = await readCatalog(origin, signal)
    const release = catalog.repos.flatMap((repo) => repo.releases).find((entry) => entry.id === search.releaseId)
    if (!release) {
      stage = 'This release is missing from the catalog.'
      throw Error(stage)
    }
    active()
    stage = 'Could not download the package and proof.'
    update('Downloading the package and proof…')
    const { file, proof } = await readRelease(release, signal)
    active()
    stage = mismatch
    update('Checking the files and owner signatures…')
    const source = { file, pin: release.manifest, proof, trust: search.trust, listing: release }
    // The catalog is a hint. examine checks the signed ID, project, branch, sequence and package digest.
    const original = await examine(source, { proof, trust: search.trust, listing: release })
    active()
    return { source, original, origin }
  } catch (error) {
    active()
    if (error instanceof TypeError && stage !== mismatch) {
      throw Error('Cannot reach the server. It may be offline or may block this site.', { cause: error })
    }
    throw Error(stage, { cause: error })
  }
}

// Run inside a dedicated worker. Terminating it cancels all outstanding work, including signature checks.
export async function recover(search: Search, report: (attempt: Attempt) => void) {
  const { keys, releaseId, trust } = search
  if (!/^stmt1:[0-9a-f]{64}$/.test(releaseId)) throw Error('Enter the full release ID starting with stmt1:.')
  checkSize(trust)
  if (keys.length < 1 || keys.length > MAX_REPLICAS || new Set(keys).size !== keys.length)
    throw Error('Select between one and four different servers.')
  // Recheck the signed files on every search. A tab can remain open past expiry, or a file can change on disk.
  const directory = await verifyRegistry(search.files)
  if (directory.id !== search.registryId) throw Error('The registry changed. Check it again before choosing servers.')
  const nodes = keys.map((key) => {
    const node = directory.nodes.find((entry) => entry.nodeKey === key)
    if (!node) throw Error('A selected server is no longer active. Check the registry again.')
    return node
  })
  for (const node of nodes) {
    const update = (message: string) => report({ nodeKey: node.nodeKey, origin: node.originHint, message })
    try {
      const result = await attempt(node, search, update)
      update('Verified the server, owner signatures and package.')
      return result
    } catch (error) {
      update(error instanceof Error ? error.message : 'Could not verify this copy.')
    }
  }
  throw Error('None of the selected servers supplied a verified copy. Your open Scape is unchanged.')
}

export type Recovered = Awaited<ReturnType<typeof recover>>
