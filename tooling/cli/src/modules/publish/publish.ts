import { resolve } from 'node:path'
import { MAX_BYTES, MAX_PROOF, decodeRecord, unpack, verifyRelease, type LogState, type Signed } from '../../deps.ts'
import type { KeyFile } from '../identity/_domain/keys.ts'
import { contactLog, contactRecord } from '../identity/_repo/contacts.ts'
import { loadIdentity, readCheckpoint, samePolicy, writeCheckpoint, type Identity } from '../identity/_repo/home.ts'
import { nodeAddress } from '../identity/_schemas/config.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { humanKey } from '../identity/_services/human-key.ts'
import { findSshKeygen, signChecked } from '../identity/_services/signer.ts'
import { ownRepository } from '../release/_services/source.ts'
import { proofFromJson, proofToJson, type Proof, type ProofJson } from '../release/_schemas/proof.ts'
import { findScape, readProjectFile } from '../scape/_repo/folder.ts'
import type { Project } from '../scape/_schemas/project.ts'
import { readArgs } from '../shared/args.ts'
import { own, toBase64, type Bytes } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { readJson, readLimited } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { freshnessProblem, readClaim, type Claim } from './_domain/claim.ts'
import { GIT_BRANCH, REPO_CREATE_NAMESPACE, nodePolicyProblem, repoCreateBytes, repoName } from './_domain/request.ts'
import { currentBranch, pushSigned, readSource } from './_services/git.ts'
import { nodeClient, onNode, plain, type Entry, type NodeClient, type Repo } from './_services/node.ts'

const USAGE = `xpscapes publish <package.scape> --proof <file> [--node <address>] [--no-git] [--dry-run] [--json]

Sends one signed release to a node: your key log, the repository, a signed Git push of the source, the
package and the proof. Run it in the Scape folder. The folder needs xpscapes.json with a policy. This
computer needs your identity.

The tool checks the release before it sends anything. The node says how large a package can be. After the
upload, the tool checks what the node stores. The node has no accounts and no passwords: each write carries
a signature.

  --proof <file>      The proof that xpscapes sign wrote.
  --node <address>    The node. The default is the first node of your identity.
  --no-git            Do not push the source. The node must hold the commit of the release already.
  --dry-run           Show what the command sends. Send nothing.
  --json              Print the result as JSON.

When a step stops, it is safe to run the command again.`

/** Runs one step. A refusal names the step and says that a new run is safe. */
async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Failure)
      throw new Failure(
        `${error.message}\nThe step "${name}" failed. It is safe to run xpscapes publish again.`,
        error.exit,
      )
    throw error
  }
}

type Local = {
  identity: Identity
  root: string
  project: Project & { policy: NonNullable<Project['policy']> }
  /** The name of the repository on a node, without `.git`. */
  name: string
  data: Bytes
  manifest: string
  proof: Proof
  id: string
  claim: Claim
  /** The key logs of the owners that this computer holds: yours and your contacts. */
  logs: Map<string, LogState>
}

/** Step 1: the release passes the same check as a reader makes, before any request. */
async function checkLocal(env: Env, packageFile: string, proofFile: string): Promise<Local> {
  const identity = await loadIdentity(env.home)
  const root = findScape(env.cwd)
  const project = readProjectFile(root)
  if (!project?.policy) throw new Failure('xpscapes.json has no ownership policy. Run xpscapes sign first.')
  const policy = project.policy
  const person = identity.config.person
  if (!policy.owners.includes(person))
    throw new Failure('You are not an owner in the policy of xpscapes.json. An owner of the Scape publishes it.')
  const unsent = nodePolicyProblem(policy)
  if (unsent) throw new Failure(unsent)
  let name: string
  try {
    name = repoName(project.repo)
  } catch (error) {
    throw new Failure(`${reason(error)} Change repo in xpscapes.json.`)
  }

  const path = resolve(env.cwd, packageFile)
  const data = readLimited(path, MAX_BYTES, 'package')
  let manifest: string
  try {
    manifest = (await unpack(own(data))).id
  } catch (error) {
    throw new Failure(`The package at ${path} cannot be read: ${reason(error)} Pack it again with xpscapes pack.`)
  }

  const proofPath = resolve(env.cwd, proofFile)
  let proof: Proof
  try {
    proof = proofFromJson(readJson(proofPath, MAX_PROOF, 'proof'))
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The proof at ${proofPath} cannot be read: ${reason(error)}`)
  }

  const logs = new Map<string, LogState>()
  for (const owner of policy.owners) {
    const log = owner === person ? identity.state : await contactLog(env.home, owner)
    if (log) logs.set(owner, log)
  }
  const saved = readCheckpoint(env.home, project.project, project.branch)
  samePolicy(saved, policy.id)
  const checkpoint = saved && { id: saved.id, sequence: saved.sequence }
  const check = await verifyRelease(proof.bytes, proof.signatures, {
    logs,
    policy,
    ...(checkpoint ? { checkpoint } : {}),
    expected: { manifest },
  })
  if (check.status !== 'verified' || !check.id) {
    // The next step depends on what is missing: a key log, an approval, or a new release.
    const next =
      check.status === 'cannot-verify'
        ? /newer version of the ownership policy|attested/.test(check.reason ?? '')
          ? 'This version of the tool cannot publish this release.'
          : 'Add each owner with xpscapes contact add, then run the command again.'
        : /^\d+ of \d+ owners approved it\.$/.test(check.reason ?? '')
          ? 'Send the package and the proof to the other owners. Each one runs: xpscapes sign --proof <file> --package <file>'
          : 'Sign the release again with xpscapes sign.'
    throw new Failure(
      `The release does not pass the check of this computer: ${check.reason ?? check.status} ` +
        `(freshness: ${check.freshness}). ${next}`,
      check.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed,
    )
  }
  const stale = freshnessProblem(check.freshness, checkpoint !== undefined)
  if (stale) throw new Failure(`${stale} Sign a release that follows ${checkpoint?.id ?? 'no release'}.`)

  let claim: Claim
  try {
    claim = readClaim(decodeRecord(proof.bytes))
  } catch (error) {
    throw new Failure(`The release cannot be read: ${reason(error)}`)
  }
  if (claim.project !== project.project || claim.branch !== project.branch)
    throw new Failure('The release is for another project or branch than xpscapes.json. Use the proof of this Scape.')
  if (claim.policy !== policy.id)
    throw new Failure('The release names another policy than xpscapes.json. Sign the release again.')
  // A reader also compares the version of the policy. A release that fails there must never reach a node.
  if ((decodeRecord(proof.bytes) as { policyVersion?: unknown }).policyVersion !== policy.version)
    throw new Failure('The release names another version of the ownership policy. Sign the release again.')
  return { identity, root, project: { ...project, policy }, name, data, manifest, proof, id: check.id, claim, logs }
}

type Source = { branch: string; sshKeygen?: string }

/**
 * The Git branch, and with a push the program that signs it. Git is only read here, before any request. The
 * push comes later. Its commit must be the commit of the release.
 */
async function readGit(env: Env, local: Local, noGit: boolean): Promise<Source> {
  let source: Source
  if (noGit) source = { branch: (await currentBranch(local.root, env.vars)) ?? 'main' }
  else {
    await ownRepository(local.root, env.vars)
    const found = await readSource(local.root, env.vars)
    if (found.commit !== local.claim.commit.id)
      throw new Failure(
        `HEAD is at ${found.commit}, but the release names the commit ${local.claim.commit.id}. ` +
          'Check out the commit of the release, or sign a new release.',
      )
    source = { branch: found.branch, sshKeygen: findSshKeygen(env.vars) }
  }
  if (!GIT_BRANCH.test(source.branch))
    throw new Failure(`A node does not take the Git branch name ${source.branch}. Use a simple branch name.`)
  return source
}

/** The address of the node. A wrong --node is a wrong use of the command. */
function chooseNode(identity: Identity, chosen: string | undefined): string {
  if (chosen !== undefined) {
    try {
      return nodeAddress(chosen)
    } catch (error) {
      throw wrongUse(reason(error))
    }
  }
  const first = identity.config.nodes[0]
  if (first === undefined) throw new Failure('Your identity names no node. Name one with --node <address>.')
  return first
}

/**
 * Step 2: the node speaks the protocol, has the address that the person gave and takes this release. A
 * signature names the address of the node, so a host that gives another address gets no signature.
 */
async function checkNode(node: NodeClient, local: Local): Promise<string> {
  const health = await node.health()
  let origin: string | undefined
  try {
    origin = nodeAddress(health.origin)
  } catch {
    origin = undefined
  }
  if (origin !== node.address)
    throw new Failure(
      `The node at ${node.address} says that its address is ${plain(health.origin)}. ` +
        'Give that address with --node if it is the node that you mean.',
    )
  if (local.data.byteLength > health.maxPackageBytes)
    throw new Failure(
      `The package has ${local.data.byteLength} bytes. The node at ${node.address} takes at most ` +
        `${health.maxPackageBytes} bytes. Make the package smaller, or use another node.`,
    )
  const head = local.identity.state.entries.at(-1)!.entry
  if (health.requireHardware && !head.suites.some((suite) => suite.startsWith('sk-')))
    throw new Failure(
      `The node at ${node.address} takes only a person with a hardware key. The head of your key log has no ` +
        'hardware key. Use a node that takes key files.',
    )
  // The address in its one form: the request for a repository names it, and the node compares it with its own.
  return origin
}

/**
 * Step 4: the repository of this name on the node is this project, or the node has no such repository. The Git
 * branch is not compared: the push goes to the branch that the node pinned. `entry` is the release when the node
 * lists it already. The caller compares its manifest outside the step, as before.
 */
async function readRepo(node: NodeClient, local: Local): Promise<{ repo: Repo; entry: Entry | undefined } | undefined> {
  const repo = await node.repo(local.name)
  if (!repo) return undefined
  const { project } = local
  if (
    !project.policy.owners.includes(repo.owner) ||
    repo.project !== project.project ||
    repo.releaseBranch !== project.branch ||
    repo.policyId !== project.policy.id
  )
    throw new Failure(
      `The node has a repository named ${local.name} for another project. Change repo in xpscapes.json.`,
    )
  return { repo, entry: await node.release(local.name, local.id) }
}

/** The release as the node lists it. The same ID with another manifest is a node that lies. */
function findRelease(found: Entry | undefined, local: Local): Entry | undefined {
  if (found && found.manifest !== local.manifest)
    throw new Failure(
      `The node lists another manifest for the release ${local.id}: ${found.manifest}. Do not trust this node.`,
    )
  return found
}

/**
 * Step 5: the node holds the key log of the person at the same head. The node also needs the key log of each
 * other owner: the tool sends the log from the contacts of the person. So a node learns of a change of keys of
 * a co-owner with the first release after it.
 */
async function sendIdentities(node: NodeClient, local: Local, creating: boolean, env: Env): Promise<void> {
  const { identity, project } = local
  const person = identity.config.person
  // Read each contact before the first write: a missing one stops the command with nothing sent.
  const others: { person: string; log: Signed[]; head: string; heads: string[] }[] = []
  for (const owner of project.policy.owners) {
    if (owner === person) continue
    const contact = await contactRecord(env.home, owner)
    if (contact)
      others.push({
        person: owner,
        log: contact.log,
        head: contact.state.head,
        heads: contact.state.entries.map((item) => item.id),
      })
    // A repository that exists has a key log of each owner on the node already.
    else if (creating)
      throw new Failure(
        `The node needs the key log of the owner ${owner}, and it is not in your contacts. Add this person ` +
          'with xpscapes contact add first.',
      )
  }

  const held = await node.identity(person)
  if (held !== identity.state.head) {
    if ((await node.register(logToJson(identity.log))) === 'newer')
      throw new Failure(
        'The node holds a key log of you that is newer than yours or that conflicts with it. ' +
          'Check your key log with xpscapes doctor.',
      )
    env.io.err(held === undefined ? 'The node now holds your key log.' : 'The node now holds the head of your key log.')
  }
  for (const other of others) {
    const head = await node.identity(other.person)
    if (head === other.head) continue
    // A head that your log does not have: the node holds a newer log, or one that does not agree with yours.
    // An old log never goes over it.
    if (head !== undefined && !other.heads.includes(head)) {
      env.io.err(
        `The node holds a key log of ${other.person} that you do not have: a newer one, or one that does not ` +
          'agree with yours. The tool sent no key log of this person. Ask the person for their key log, and ' +
          'add it with xpscapes contact add.',
      )
      continue
    }
    // A refusal here is no fault: the node holds a newer log of this person.
    if ((await node.register(logToJson(other.log))) === 'stored')
      env.io.err(`The node now holds the key log of ${other.person}.`)
  }
}

/** Step 6: the person signs the request for a new repository. The signature is good on this node only. */
async function makeRepo(
  node: NodeClient,
  local: Local,
  origin: string,
  key: KeyFile,
  gitBranch: string,
  env: Env,
): Promise<Repo> {
  const { identity, project } = local
  const bytes = repoCreateBytes({
    // The origin exactly as the node gives it: the node compares the text.
    node: origin,
    issued: env.now().toISOString(),
    name: local.name,
    owner: identity.config.person,
    branch: gitBranch,
    project: project.project,
    releaseBranch: project.branch,
    policy: project.policy,
  })
  const signature = await signChecked(env.signer, key, REPO_CREATE_NAMESPACE, bytes)
  const made = await node.createRepo({
    recordBytesBase64: toBase64(bytes),
    signer: { key: key.line, keylog: identity.state.head, signature },
  })
  if (made === 'taken')
    throw new Failure(
      `Another person took the name ${local.name} on this node a moment ago. Change repo in xpscapes.json.`,
    )
  env.io.err(`The node made the repository ${local.name}.`)
  return made
}

/**
 * Step 7: a signed push of HEAD to the Git branch that the node pinned for the repository. A hardware key asks the
 * person at the terminal.
 */
async function pushSource(
  env: Env,
  local: Local,
  key: KeyFile,
  url: string,
  branch: string,
  source: Source,
): Promise<void> {
  if (key.hardware) {
    if (!env.terminal)
      throw new Failure(
        'A hardware key signs only for a person at a terminal. Run this command yourself in a terminal.',
      )
    env.io.err(`Git signs the push with ${key.path}: give the PIN, then touch the key at once when it blinks.`)
  }
  const warnings = await pushSigned({
    folder: local.root,
    vars: env.vars,
    terminal: env.terminal,
    keyPath: key.path,
    sshKeygen: source.sshKeygen ?? findSshKeygen(env.vars),
    url,
    branch,
  })
  for (const warning of warnings) env.io.err('Warning: ' + warning)
}

/** Step 8: the package goes up with a ticket, then the node takes the proof. Each answer must match. */
async function sendRelease(node: NodeClient, local: Local, proof: ProofJson): Promise<'created' | 'same'> {
  const ticket = await node.uploadTicket(local.name, proof)
  if (ticket.manifest !== local.manifest || ticket.manifestHex !== local.manifest.slice('sha256:'.length))
    throw new Failure(
      `The node gives an upload ticket for another manifest: ${ticket.manifest}. Do not trust this node.`,
    )
  const stored = await node.uploadPackage(local.name, ticket, local.data)
  if (stored.manifest !== local.manifest || stored.bytes !== local.data.byteLength)
    throw new Failure(
      `The node stores another package: ${stored.manifest}, ${stored.bytes} bytes. Do not trust this node.`,
    )
  const { state, entry } = await node.publishRelease(local.name, proof)
  if (entry.id !== local.id || entry.manifest !== local.manifest)
    throw new Failure(`The node stores another release: ${entry.id}. Do not trust this node.`)
  return state
}

type Addresses = { scapeUrl: string; proofUrl: string; trustUrl: string }

/**
 * Step 9: the node lists the release and serves a proof of the same release that passes the check of this
 * computer. The client trusts the node for nothing.
 */
async function confirm(node: NodeClient, local: Local): Promise<Addresses> {
  const found = findRelease(await node.release(local.name, local.id), local)
  if (!found) throw new Failure(`The node does not list the release ${local.id}. Run the command again later.`)
  let addresses: Addresses
  try {
    addresses = {
      scapeUrl: onNode(found.scapeUrl, node.address),
      proofUrl: onNode(found.proofUrl, node.address),
      trustUrl: onNode(found.trustUrl, node.address),
    }
  } catch (error) {
    throw new Failure(`The node gives a bad address for the release: ${reason(error)} Do not trust this node.`)
  }
  const stored = await node.storedProof(addresses.proofUrl)
  if (toBase64(stored.bytes) !== toBase64(local.proof.bytes))
    throw new Failure(`The node serves another proof for the release ${local.id}. Do not trust this node.`)
  const check = await verifyRelease(stored.bytes, stored.signatures, {
    logs: local.logs,
    policy: local.project.policy,
    expected: { manifest: local.manifest },
  })
  if (check.status !== 'verified')
    throw new Failure(
      `The node serves a proof for the release ${local.id} that does not pass the check of this computer: ` +
        `${plain(check.reason ?? check.status)}. Do not trust this node.`,
      check.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed,
    )
  return addresses
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      proof: { type: 'string' },
      node: { type: 'string' },
      'no-git': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok
  const proofFile = args.text('proof')
  if (proofFile === undefined) throw wrongUse('Name the proof with --proof <file>.\n' + USAGE)
  const noGit = args.flag('no-git')
  const json = args.flag('json')

  // 1. The local check. Nothing goes out before the release passes it.
  const local = await step('local check', () => checkLocal(env, args.positionals[0]!, proofFile))
  const { identity, project, claim, name } = local
  const person = identity.config.person
  const key = await step('local check', async () => humanKey(identity))
  const source = await step('source', () => readGit(env, local, noGit))

  // 2. The node.
  const address = await step('node', async () => chooseNode(identity, args.text('node')))
  const node = nodeClient(env.fetch, address)
  const origin = await step('node', () => checkNode(node, local))
  const pushUrl = `${address}/git/${name}.git`
  const gitRef = `refs/heads/${source.branch}`

  // 3. A dry run shows the plan and stops. It makes no write and no signature.
  if (args.flag('dry-run')) {
    report(
      env.io,
      json,
      {
        dryRun: true,
        node: address,
        person,
        repo: name,
        gitRef: noGit ? null : gitRef,
        gitUrl: noGit ? null : pushUrl,
        release: local.id,
        sequence: claim.sequence,
        manifest: local.manifest,
        bytes: local.data.byteLength,
      },
      [
        `Dry run: nothing is sent to ${address}.`,
        `Person    ${person}`,
        `Repo      ${name}`,
        `Git ref   ${noGit ? 'none (--no-git)' : `${gitRef} at ${pushUrl}`}`,
        `Release   ${local.id} (sequence ${claim.sequence})`,
        `Manifest  ${local.manifest}`,
        `Package   ${local.data.byteLength} bytes`,
      ],
    )
    return EXIT.ok
  }

  // 4. The repository on the node. A release that the node holds already skips the writes.
  const found = await step('repository', () => readRepo(node, local))
  let repo: Repo
  let state: 'created' | 'present' = 'present'
  if (found && findRelease(found.entry, local)) repo = found.repo
  else {
    // 5. The key logs.
    await step('identities', () => sendIdentities(node, local, found === undefined, env))
    // 6. The repository, when it is absent.
    repo = found?.repo ?? (await step('repository', () => makeRepo(node, local, origin, key, source.branch, env)))
    // 7. The source.
    if (!noGit) await step('source', () => pushSource(env, local, key, pushUrl, repo.branch, source))
    // 8. The package and the release.
    if ((await step('release', () => sendRelease(node, local, proofToJson(local.proof)))) === 'created')
      state = 'created'
  }

  // 9. Confirm what the node stores, then remember the release.
  const addresses = await step('confirmation', () => confirm(node, local))
  const saved = readCheckpoint(env.home, project.project, project.branch)
  if (saved?.id !== local.id || saved.manifest !== local.manifest)
    writeCheckpoint(env.home, project.project, project.branch, {
      id: local.id,
      sequence: claim.sequence,
      manifest: local.manifest,
      updatedAt: env.now().toISOString(),
      policy: project.policy.id,
    })

  report(
    env.io,
    json,
    {
      release: local.id,
      state,
      sequence: claim.sequence,
      manifest: local.manifest,
      node: address,
      repo: name,
      commit: claim.commit.id,
      ...addresses,
      gitUrl: repo.gitUrl,
      mirrorUrl: repo.mirrorUrl,
    },
    [
      state === 'created' ? `Published the release ${local.id}.` : `The node holds the release ${local.id} already.`,
      `Package  ${addresses.scapeUrl}`,
      `Proof    ${addresses.proofUrl}`,
      `Trust    ${addresses.trustUrl}`,
      `Git      ${repo.gitUrl}`,
      `Mirror   ${repo.mirrorUrl}`,
    ],
  )
  return EXIT.ok
}
