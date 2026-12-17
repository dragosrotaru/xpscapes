import { resolve } from 'node:path'
import { MAX_BYTES, MAX_PROOF, decodeRecord, unpack, verifyRelease, type LogState } from '../../deps.ts'
import type { KeyFile } from '../identity/_domain/keys.ts'
import {
  contactLog,
  deviceKeys,
  loadIdentity,
  readCheckpoint,
  writeCheckpoint,
  type Identity,
} from '../identity/_repo/home.ts'
import { nodeAddress } from '../identity/_schemas/config.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { findSshKeygen, signChecked } from '../identity/_services/signer.ts'
import { proofFromJson, proofToJson, type Proof } from '../release/_schemas/proof.ts'
import { findScape, readProjectFile } from '../scape/_repo/folder.ts'
import type { Project } from '../scape/_schemas/project.ts'
import { readArgs } from '../shared/args.ts'
import { own, toBase64, type Bytes } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { readJson, readLimited } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { freshnessProblem, readClaim, type Claim } from './_domain/claim.ts'
import { GIT_BRANCH, MAX_UPLOAD, REPO_CREATE_NAMESPACE, repoCreateBytes } from './_domain/request.ts'
import { currentBranch, pushSigned, readSource } from './_services/git.ts'
import { nodeClient, resolveAddress, type Listed, type NodeClient } from './_services/node.ts'

const USAGE = `xpscapes publish <package.scape> --proof <file> [--node <address>] [--no-git] [--dry-run] [--json]

Sends one signed release to a node: your key log, the repository, a signed Git push of the source, the
package and the proof. Run it in the Scape folder. The folder needs xpscapes.json with a policy. This
computer needs your identity.

The tool checks the release before it sends anything. After the upload, it checks what the node stores.
The node has no accounts and no passwords: each write carries a signature.

  --proof <file>      The proof that xpscapes sign wrote.
  --node <address>    The node. The default is the first node of your identity.
  --no-git            Do not push the source.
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
  data: Bytes
  manifest: string
  proof: Proof
  id: string
  claim: Claim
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

  const path = resolve(env.cwd, packageFile)
  const data = readLimited(path, MAX_BYTES, 'package')
  if (data.byteLength > MAX_UPLOAD)
    throw new Failure(
      `The package has ${data.byteLength} bytes. One release request takes at most ${MAX_UPLOAD} bytes (11 MiB). ` +
        'A separate upload for large packages comes later. For now, make the package smaller.',
    )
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
  const checkpoint = saved && { id: saved.id, sequence: saved.sequence }
  const check = await verifyRelease(proof.bytes, proof.signatures, {
    logs,
    policy,
    ...(checkpoint ? { checkpoint } : {}),
    expected: { manifest },
  })
  if (check.status !== 'verified' || !check.id)
    throw new Failure(
      `The release does not pass the check of this computer: ${check.reason ?? check.status} ` +
        `(freshness: ${check.freshness}). Sign the release again with xpscapes sign.`,
      check.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed,
    )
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
  return { identity, root, project: { ...project, policy }, data, manifest, proof, id: check.id, claim }
}

/** The key that signs for the person on the node: the first hardware key, else the first device key. */
function signingKey(identity: Identity): KeyFile {
  const keys = deviceKeys(identity)
  const key = keys.find((item) => item.hardware) ?? keys[0]
  if (!key) throw new Failure('No key file of your identity is a device in your key log. Run xpscapes doctor.')
  return key
}

type Source = { branch: string; sshKeygen?: string }

/**
 * The Git branch, and with a push the program that signs it. Git is only read here, before any request. The
 * push comes in step 6. Its commit must be the commit of the release.
 */
async function readGit(env: Env, local: Local, noGit: boolean): Promise<Source> {
  let source: Source
  if (noGit) source = { branch: (await currentBranch(local.root, env.vars)) ?? 'main' }
  else {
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

/** Step 2: the address of the node. A wrong --node is a wrong use of the command. */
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

/** Step 4: the node holds the key log of the person, at the same head. */
async function sendIdentity(node: NodeClient, identity: Identity, env: Env): Promise<void> {
  const head = await node.identity(identity.config.person)
  if (head === identity.state.head) return
  await node.register(logToJson(identity.log))
  env.io.err(head === undefined ? 'The node now holds your key log.' : 'The node now holds the head of your key log.')
}

/** Step 5: the repository is on the node. The person signs the request for a new one. */
async function makeRepo(node: NodeClient, local: Local, key: KeyFile, gitBranch: string, env: Env): Promise<void> {
  const { identity, project } = local
  if ((await node.repoReleases(project.repo)) !== undefined) return
  const person = identity.config.person
  const bytes = repoCreateBytes({
    name: project.repo,
    owner: person,
    branch: gitBranch,
    project: project.project,
    releaseBranch: project.branch,
    policy: project.policy,
  })
  const signature = await signChecked(env.signer, key, REPO_CREATE_NAMESPACE, bytes)
  await node.createRepo(
    { owner: person, key: key.line, keylog: identity.state.head, requestBytes: toBase64(bytes), signature },
    project.repo,
  )
  env.io.err(`The node made the repository ${project.repo}.`)
}

/** Step 6: a signed push of HEAD. A hardware key asks the person at the terminal. */
async function pushSource(env: Env, local: Local, key: KeyFile, url: string, source: Source): Promise<void> {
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
    branch: source.branch,
  })
  for (const warning of warnings) env.io.err('Warning: ' + warning)
}

/** Step 8: the node lists the release with the same manifest. The client trusts the node for nothing. */
function confirm(listed: Listed[] | undefined, local: Local): Listed {
  const found = listed?.find((item) => item.id === local.id)
  if (!found) throw new Failure(`The node does not list the release ${local.id}. Run the command again later.`)
  if (found.manifest !== local.manifest)
    throw new Failure(
      `The node lists another manifest for the release ${local.id}: ${found.manifest}. Do not trust this node.`,
    )
  return found
}

function fullAddress(value: string | undefined, node: string, what: string): string {
  if (value === undefined) throw new Failure(`The node gives no address of the ${what}. Do not trust this node.`)
  try {
    return resolveAddress(value, node)
  } catch (error) {
    throw new Failure(`The node gives a bad address of the ${what}: ${reason(error)}`)
  }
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
  const { identity, project, claim } = local
  const person = identity.config.person
  const key = await step('local check', async () => signingKey(identity))
  const source = await step('source', () => readGit(env, local, noGit))

  // 2. The node.
  const address = await step('node', async () => chooseNode(identity, args.text('node')))
  const node = nodeClient(env.fetch, address)
  const gitUrl = await step('node', async () => {
    const { gitBaseUrl } = await node.health()
    if (noGit) return undefined
    if (gitBaseUrl === undefined)
      throw new Failure('The node gives no Git address. Publish with --no-git to send the release without the source.')
    return `${gitBaseUrl}/${project.repo}`
  })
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
        repo: project.repo,
        gitRef: noGit ? null : gitRef,
        gitUrl: gitUrl ?? null,
        release: local.id,
        sequence: claim.sequence,
        manifest: local.manifest,
        bytes: local.data.byteLength,
      },
      [
        `Dry run: nothing is sent to ${address}.`,
        `Person    ${person}`,
        `Repo      ${project.repo}`,
        `Git ref   ${noGit ? 'none (--no-git)' : `${gitRef} at ${gitUrl}`}`,
        `Release   ${local.id} (sequence ${claim.sequence})`,
        `Manifest  ${local.manifest}`,
        `Package   ${local.data.byteLength} bytes`,
      ],
    )
    return EXIT.ok
  }

  // 4. The identity on the node.
  await step('identity on the node', () => sendIdentity(node, identity, env))

  // 5. The repository.
  await step('repository', () => makeRepo(node, local, key, source.branch, env))

  // 6. The source.
  if (gitUrl !== undefined) await step('source', () => pushSource(env, local, key, gitUrl, source))

  // 7. The release.
  const state = await step('release', () =>
    node.publishRelease(
      { packageBase64: toBase64(local.data), proof: proofToJson(local.proof), policy: project.policy },
      project.repo,
    ),
  )

  // 8. Confirm what the node stored, then remember the release.
  const { packageUrl, proofUrl } = await step('confirmation', async () => {
    const stored = confirm(await node.repoReleases(project.repo), local)
    return {
      packageUrl: fullAddress(stored.packageUrl, address, 'package'),
      proofUrl: fullAddress(stored.proofUrl, address, 'proof'),
    }
  })
  const saved = readCheckpoint(env.home, project.project, project.branch)
  if (saved?.id !== local.id || saved.manifest !== local.manifest)
    writeCheckpoint(env.home, project.project, project.branch, {
      id: local.id,
      sequence: claim.sequence,
      manifest: local.manifest,
      updatedAt: env.now().toISOString(),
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
      repo: project.repo,
      commit: noGit ? null : claim.commit.id,
      package: packageUrl,
      proof: proofUrl,
    },
    [
      state === 'created' ? `Published the release ${local.id}.` : `The node holds the release ${local.id} already.`,
      `Package  ${packageUrl}`,
      `Proof    ${proofUrl}`,
    ],
  )
  return EXIT.ok
}
