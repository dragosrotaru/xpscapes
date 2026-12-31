import { resolve } from 'node:path'
import {
  MAX_BYTES,
  MAX_PROOF,
  decodeRecord,
  followPolicy,
  followScope,
  hasHardwareSuite,
  noRootText,
  recordId,
  roleOf,
  unpack,
  verifyRelease,
  type LogState,
  type OwnerPolicy,
  type RootRef,
  type Signed,
  type Step,
} from '../../deps.ts'
import type { KeyFile } from '../identity/_domain/keys.ts'
import {
  loadIdentity,
  readCheckpoint,
  scopeCheckpoint,
  walkCheckpoint,
  writeCheckpoint,
  type Identity,
} from '../identity/_repo/home.ts'
import { nodeAddress } from '../identity/_schemas/config.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { humanKey } from '../identity/_services/human-key.ts'
import { findSshKeygen, signChecked } from '../identity/_services/signer.ts'
import { ownersFileToJson } from '../owners/_schemas/owners-file.ts'
import { openFolder, walkExit, warnForked, type OwnersFolder } from '../owners/_services/folder.ts'
import { segmentExpires } from '../scope/_domain/carry.ts'
import { SCOPE_REFUSE } from '../scope/_domain/refusals.ts'
import { loadScopeWorkspace, resolveAuthorBootstrap, trustMaterial } from '../scope/_services/context.ts'
import { needLines, pathPersons } from '../release/_domain/release.ts'
import { laterProofs, withLater } from '../release/_services/later.ts'
import { ownRepository } from '../release/_services/source.ts'
import { shownNeeds } from '../release/_services/walk.ts'
import { proofFromJson, proofToJson, type Proof, type ProofJson } from '../release/_schemas/proof.ts'
import { readerLogs } from '../release/_services/trust.ts'
import { findScape, readProjectFile } from '../scape/_repo/folder.ts'
import type { Project } from '../scape/_schemas/project.ts'
import { readArgs } from '../shared/args.ts'
import { own, toBase64, type Bytes } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain as plainText } from '../shared/_domain/plain.ts'
import { readJson, readLimited } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { freshnessProblem, readClaim, type Claim } from './_domain/claim.ts'
import { GIT_BRANCH, REPO_CREATE_NAMESPACE, repoCreateBytes, repoName } from './_domain/request.ts'
import { createGitBundle, currentBranch, pushSigned, readSource } from './_services/git.ts'
import { nodeClient, onNode, plain, type Entry, type NodeClient, type Repo } from './_services/node.ts'
import {
  DEFAULT_VAULT_URL,
  MAX_VAULT_SCAPE_BYTES,
  normalizeLocalVaultOrigin,
  sealScapeViaVault,
} from './_services/vault.ts'

const USAGE = `xpscapes publish <package.scape> --proof <file> [--node <address>] [--no-git] [--dry-run] [--json]
xpscapes publish <package.scape> --private [--share <person-id>...] [--node <address>] [--vault <url>] [--dry-run] [--json]

Sends one signed public release to a node, or encrypts a private/shared .scape through your local Vault.

Public mode sends your key log, the repository, a signed Git push of the source, the package and the proof.
Run it in the Scape folder. The folder needs xpscapes.json with a policy. This computer needs your identity.

Private mode (--private or --share) seals <package.scape> locally via your unlocked Vault daemon using
ML-KEM-1024 + X25519 and never publishes plaintext or touches /api/v1/repos. Pass --node to also sync the
opaque encrypted blobs to a node's private vault store.

  --proof <file>      The proof that xpscapes sign wrote (public mode).
  --private           Seal <package.scape> privately (Only Me) in your local Vault.
  --share <person-id> Wrap <package.scape> for one or more contact identities (repeatable or comma-separated).
  --vault <url>       Local Vault daemon URL (default: ${DEFAULT_VAULT_URL}).
  --node <address>    The node. Public mode defaults to your identity's first node; private mode syncs only if given.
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

type ScopedLocal = {
  root: RootRef
  segment: string
  signed: ReadonlyMap<string, Signed[]>
  delegateOwners: readonly string[]
}

type Local = {
  identity: Identity
  root: string
  project: Project
  /** The name of the repository on a node, without `.git`. */
  name: string
  data: Bytes
  manifest: string
  proof: Proof
  id: string
  claim: Claim
  /**
   * The merged key logs of the folder (rule L1 of docs/packages/protocol/policy-change.md): yours, your contacts,
   * logs.json and the owners files (or scope evidence for a role project).
   */
  logs: ReadonlyMap<string, LogState>
  /** The proof texts of the later releases in the folder of the proof (`laterProofs`). */
  later: string[]
  /** The steps of the walk from the first policy, and the trust of the folder. */
  steps: Step[]
  /** The steps from the first policy to the step of the release. */
  path: Step[]
  /** Present for plain projects; absent for scoped role projects (`software:`/`registry:`). */
  folder?: OwnersFolder
  /** Present for scoped role projects (`software:`/`registry:`). */
  scoped?: ScopedLocal
  /** The policy of the step of the release, and the change of owners that made it. */
  policy: OwnerPolicy
  rotation: string | null
}

/** Step 1: the release passes the same check as a reader makes, before any request. */
async function checkLocal(env: Env, packageFile: string, proofFile: string): Promise<Local> {
  const identity = await loadIdentity(env.home)
  const root = findScape(env.cwd)
  const project = readProjectFile(root)
  const isRole = project !== undefined && roleOf(project.project) !== null
  if (!project || (!isRole && !project.policy))
    throw new Failure('xpscapes.json has no ownership policy. Run xpscapes sign first.')
  const person = identity.config.person

  let folder: OwnersFolder | undefined
  let scoped: ScopedLocal | undefined
  let steps: Step[]
  let logs: ReadonlyMap<string, LogState>
  let pending: Parameters<typeof verifyRelease>[2]['pending']
  let candidates: Parameters<typeof verifyRelease>[2]['candidates']
  let records: readonly Uint8Array[]
  let saved = readCheckpoint(env.home, project.project, project.branch)
  let names: ReadonlyMap<string, string> = new Map()

  if (isRole) {
    const resolved = await resolveAuthorBootstrap(env, project.project, project.branch)
    if (resolved === null) throw new Failure(noRootText(project.project), EXIT.unknown)
    const ws = await loadScopeWorkspace(env, resolved.root, {
      workspaceDir: root,
      project: project.project,
      branch: project.branch,
      identity,
    })
    for (const fork of ws.forked) env.io.err(plainText(fork.reason, 2000))
    const material = await trustMaterial(ws, project.project, project.branch)
    const scopedLogs = new Map<string, LogState>()
    for (const who of material.persons) {
      const state = ws.logs.get(who)
      if (state) scopedLogs.set(who, state)
    }
    const scopeWalk = await followScope({
      pin: ws.pin,
      records: ws.records,
      heads: ws.heads,
      logs: scopedLogs,
      project: project.project,
      branch: project.branch,
      follow: ws.follow,
    })
    if (scopeWalk.status !== 'valid') throw new Failure(plainText(scopeWalk.reason, 2000), walkExit(scopeWalk.status))
    if (scopeWalk.ended !== null) {
      throw new Failure(SCOPE_REFUSE.chainEnded(project.project, project.branch, scopeWalk.ended))
    }
    const open = scopeWalk.segments.find((seg) => seg.closedBy === null)
    if (!open) throw new Failure(SCOPE_REFUSE.alreadyEnded())
    const liveExpires = segmentExpires(scopeWalk, open)
    if (env.now().getTime() >= Date.parse(liveExpires)) {
      throw new Failure(SCOPE_REFUSE.liveGrantEnded(open.live, project.project, project.branch, liveExpires))
    }
    const raw = await followPolicy({
      first: open.delegate,
      records: ws.records,
      logs: scopedLogs,
      project: project.project,
      branch: project.branch,
      follow: ws.follow,
    })
    if (raw.status !== 'valid') throw new Failure(plainText(raw.reason, 2000), walkExit(raw.status))
    steps = raw.steps
    if (!steps.at(-1)!.policy.owners.includes(person))
      throw new Failure(
        'You are not an owner in the delegate policy for this role project. An owner of the grant publishes it.',
      )
    logs = scopedLogs
    pending = raw.pending
    candidates = raw.candidates
    records = ws.records
    names = ws.names
    scoped = {
      root: ws.rootRef,
      segment: open.opener,
      signed: ws.signed,
      delegateOwners: open.delegate.owners,
    }
  } else {
    // The walk from the first policy of xpscapes.json over the changes of owners in releases/ (cli.md, 'After the
    // change').
    folder = await openFolder({ ...env, cwd: root }, true)
    warnForked(env, folder)
    const walk = folder.trust.walk
    if (walk.status !== 'valid') throw new Failure(plainText(walk.reason, 2000), walkExit(walk.status))
    steps = walk.steps
    // The owner check uses the owners of the TOP step.
    if (!steps.at(-1)!.policy.owners.includes(person))
      throw new Failure(
        'You are not an owner in the policy of xpscapes.json and of the changes of owners in releases/. An owner ' +
          'of the Scape publishes it.',
      )
    logs = readerLogs(folder.trust)
    pending = walk.pending
    candidates = walk.candidates
    records = folder.trust.records
    saved = folder.checkpoint
    names = folder.trust.names
  }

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

  const checkpoint = scoped
    ? (() => {
        const scopedSaved = scopeCheckpoint(saved)
        return scopedSaved !== undefined && scopedSaved.segment === scoped.segment
          ? { ...scopedSaved, segment: null as null }
          : undefined
      })()
    : walkCheckpoint(saved)
  // The proofs of the later releases in the folder of the proof: the rule of `openRelease` decides which check
  // gives the answer, so the local check gives the answer of `xpscapes verify` for the same folder.
  const later = await laterProofs(proofPath, proof.bytes)
  const { answer: check } = await withLater(proof.bytes, proof.signatures, logs, later, (chain) =>
    verifyRelease(proof.bytes, proof.signatures, {
      logs,
      steps,
      ...(checkpoint ? { checkpoint } : {}),
      expected: { manifest, project: project.project, branch: project.branch },
      pending,
      ...(candidates ? { candidates } : {}),
      records,
      ...(chain ? { later: chain } : {}),
    }),
  )
  if (check.status !== 'verified' || !check.id) {
    // The next step depends on what is missing: a key log, an approval, or a new release.
    const next =
      check.status === 'cannot-verify'
        ? /attested/.test(check.reason ?? '')
          ? 'The tool cannot publish this release.'
          : /This reader knows the owners only up to version/.test(check.reason ?? '')
            ? 'Get the changes of owners into releases/, then run the command again.'
            : 'Add each owner with xpscapes contact add, then run the command again.'
        : /^\d+ of \d+ owners approved it\.$/.test(check.reason ?? '')
          ? 'Send the package and the proof to the other owners. Each one runs: xpscapes sign --proof <file> --package <file>'
          : 'Sign the release again with xpscapes sign.'
    const needs = folder
      ? needLines(shownNeeds(check.need ?? [], folder.trust), (who) => names.get(who))
      : needLines(check.need ?? [], (who) => names.get(who))
    throw new Failure(
      [
        `The release does not pass the check of this computer: ${check.reason ?? check.status} ` +
          `(freshness: ${check.freshness}). ${next}`,
        ...needs,
      ].join('\n'),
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
  // `verifyRelease` compared the policy and its version with the step of the release (rows 8 to 14).
  for (const warning of check.warnings ?? []) env.io.err('Warning: ' + plainText(warning, 2000))
  return {
    identity,
    root,
    project,
    name,
    data,
    manifest,
    proof,
    id: check.id,
    claim,
    logs,
    later,
    steps,
    path: steps.slice(0, steps.findIndex((one) => one.policy.id === check.policy!.id) + 1),
    ...(folder ? { folder } : {}),
    ...(scoped ? { scoped } : {}),
    policy: check.policy!,
    rotation: check.rotation ?? null,
  }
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
    await ownRepository(local.root)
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
async function checkNode(node: NodeClient, local: Local): Promise<{ origin: string; capabilities: readonly string[] }> {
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
  if (health.requireHardware && !hasHardwareSuite(head.suites))
    throw new Failure(
      `The node at ${node.address} takes only a person with a hardware key. The head of your key log has no ` +
        'hardware key. Use a node that takes key files.',
    )
  // The address in its one form: the request for a repository names it, and the node compares it with its own.
  return { origin, capabilities: health.capabilities ?? [] }
}

/**
 * Step 4: the repository of this name on the node is this project, or the node has no such repository. The Git
 * branch is not compared: the push goes to the branch that the node pinned. `entry` is the release when the node
 * lists it already. The caller compares its manifest outside the step.
 */
async function readRepo(node: NodeClient, local: Local): Promise<{ repo: Repo; entry: Entry | undefined } | undefined> {
  const repo = await node.repo(local.name)
  if (!repo) return undefined
  const { project } = local
  const matches = local.scoped
    ? repo.project === project.project &&
      repo.releaseBranch === project.branch &&
      repo.root?.project === local.scoped.root.project &&
      repo.root?.branch === local.scoped.root.branch &&
      repo.root?.chain === local.scoped.root.chain
    : project.policy!.owners.includes(repo.owner) &&
      repo.project === project.project &&
      repo.releaseBranch === project.branch &&
      repo.policyId === project.policy!.id
  if (!matches)
    throw new Failure(
      `The node has a repository named ${local.name} for another project. Change repo in xpscapes.json.`,
    )
  const repoFormat = repo.objectFormat ?? 'sha1'
  if (repoFormat !== local.claim.commit.algorithm)
    throw new Failure(
      `The repository ${local.name} on ${node.address} uses Git object format ${repoFormat}, ` +
        `but this release names a ${local.claim.commit.algorithm} commit. ` +
        'Use a repository with the same Git object format, or change repo in xpscapes.json.',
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
 * other person on the path of the release (the owners of each step): the tool sends the merged log of the
 * folder (rule L1). So a node learns of a change of keys of a co-owner with the first release after it.
 */
async function sendIdentities(node: NodeClient, local: Local, creating: boolean, env: Env): Promise<void> {
  const { identity, project, folder, scoped } = local
  const person = identity.config.person
  const signedLogs = scoped ? scoped.signed : folder!.trust.signed
  const stateLogs = scoped ? local.logs : folder!.trust.logs
  const firstOwners = scoped ? scoped.delegateOwners : project.policy!.owners
  // Read each log before the first write: a missing one of a first owner stops the command with nothing sent.
  const others: { person: string; log: Signed[]; head: string; heads: string[] }[] = []
  for (const owner of pathPersons(local.path)) {
    if (owner === person) continue
    const log = signedLogs.get(owner)
    const state = stateLogs.get(owner)
    if (log && state) others.push({ person: owner, log, head: state.head, heads: state.entries.map((item) => item.id) })
    // A repository that exists has a key log of each first owner on the node already. A new node needs the
    // key log of each owner of the first policy to make the repository.
    else if (creating && firstOwners.includes(owner))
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

/**
 * Step 6b: each owners file of the folder that the node lacks (cli.md, 'After the change', `publish`): the changes of
 * the path, each resolve file of this branch up to the version of the release, and each change that such a resolve
 * drops: a reader of the node needs it to count a later approval of the same owner (the exception of rule L2). The node
 * answers `GET /owners` with the records that it holds. A project with no owners file asks nothing. A refusal of the
 * node (`cannot-verify` 422 with its needs, a conflict 409, `invalid` 403) stops the command with its plain lines.
 */
async function sendOwners(node: NodeClient, local: Local, env: Env): Promise<void> {
  const { folder, path } = local
  if (!folder) return
  const onPath = new Set(path.flatMap((one) => (one.rotation === null ? [] : [one.rotation])))
  const top = path.at(-1)!.version
  // A change that is not on the path goes only when a resolve file of the branch drops it: an open change or a
  // rival that does not count is no record that this release needs, and a node can refuse it.
  const dropped = new Set(
    folder.history.entries.flatMap((entry) =>
      entry.belongs && entry.decoded.kind === 'resolve' ? entry.decoded.record.drop : [],
    ),
  )
  const files = folder.history.entries.filter(
    (entry) =>
      entry.belongs &&
      entry.decoded.kind !== undefined &&
      entry.decoded.record.version <= top &&
      (entry.decoded.kind === 'resolve' || onPath.has(entry.id) || dropped.has(entry.id)),
  )
  if (!files.length) return
  const held = await node.owners(local.name, local.project.branch)
  const there = new Set<string>()
  for (const bytes of held?.changes ?? []) there.add(await recordId('stmt1', bytes))
  // The records in the order of their versions: a node checks each one against the step before it. In one
  // version: first the resolves, then the changes that are not on the path (a resolve drops them), then the
  // change of the path, which can count only after the resolve that drops an earlier approval of its owners.
  const rank = (entry: (typeof files)[number]) =>
    entry.decoded.kind
      ? entry.decoded.record.version * 3 + (entry.decoded.kind === 'resolve' ? 0 : onPath.has(entry.id) ? 2 : 1)
      : 0
  const ordered = files.toSorted((a, b) => rank(a) - rank(b))
  for (const entry of ordered) {
    if (there.has(entry.id)) continue
    await node.postOwners(
      local.name,
      ownersFileToJson({ record: entry.bytes, logs: entry.logs.map((item) => item.log) }),
    )
    env.io.err(`The node now holds releases/${entry.file}.`)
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
    ...(local.scoped ? {} : { policy: project.policy }),
    ...(local.claim.commit.algorithm === 'sha256' ? { objectFormat: 'sha256' } : {}),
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
  if ((made.objectFormat ?? 'sha1') !== local.claim.commit.algorithm)
    throw new Failure(
      `The node made the repository ${local.name} with Git object format ${made.objectFormat ?? 'sha1'}, ` +
        `not ${local.claim.commit.algorithm}. Do not trust this node.`,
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
  const { answer: check } = await withLater(stored.bytes, stored.signatures, local.logs, local.later, (chain) =>
    verifyRelease(stored.bytes, stored.signatures, {
      logs: local.logs,
      steps: local.steps,
      expected: { manifest: local.manifest },
      ...(chain ? { later: chain } : {}),
    }),
  )
  if (check.status !== 'verified')
    throw new Failure(
      `The node serves a proof for the release ${local.id} that does not pass the check of this computer: ` +
        `${plain(check.reason ?? check.status)}. Do not trust this node.`,
      check.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed,
    )
  return addresses
}

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/

async function publishPrivate(
  env: Env,
  options: {
    readonly packageFile: string
    readonly shareList: readonly string[]
    readonly nodeUrl: string | undefined
    readonly vaultUrl: string | undefined
    readonly dryRun: boolean
    readonly json: boolean
  },
): Promise<number> {
  const vaultOrigin = normalizeLocalVaultOrigin(options.vaultUrl)
  let syncNode: string | undefined
  if (options.nodeUrl !== undefined) {
    try {
      syncNode = nodeAddress(options.nodeUrl)
    } catch (error) {
      throw wrongUse(reason(error))
    }
  }
  const syncNodeUrls = syncNode ? [syncNode] : []
  const visibility: 'private' | 'shared' = options.shareList.length > 0 ? 'shared' : 'private'

  const packagePath = resolve(env.cwd, options.packageFile)
  const data = readLimited(packagePath, MAX_VAULT_SCAPE_BYTES, 'package')
  let manifest: string
  try {
    manifest = (await unpack(own(data))).id
  } catch (error) {
    throw new Failure(
      `The package at ${packagePath} cannot be read: ${reason(error)} Pack it again with xpscapes pack.`,
    )
  }

  if (options.dryRun) {
    report(
      env.io,
      options.json,
      {
        dryRun: true,
        vault: vaultOrigin,
        filePath: packagePath,
        visibility,
        manifest,
        bytes: data.byteLength,
        recipientPersons: options.shareList,
        syncNodeUrls,
      },
      [
        `Dry run: nothing is sealed or sent to ${vaultOrigin}.`,
        `File        ${packagePath}`,
        `Manifest    ${manifest}`,
        `Package     ${data.byteLength} bytes`,
        `Visibility  ${visibility === 'shared' ? `shared (${options.shareList.length} ${options.shareList.length === 1 ? 'person' : 'people'} + you)` : 'private (Only Me)'}`,
        `Sync nodes  ${syncNodeUrls.length ? syncNodeUrls.join(', ') : 'local only'}`,
      ],
    )
    return EXIT.ok
  }

  const sealed = await step('private vault', () =>
    sealScapeViaVault(env, {
      vaultOrigin,
      scapeBase64: toBase64(data),
      visibility,
      recipientPersons: options.shareList,
      syncNodeUrls,
    }),
  )

  const effectiveVisibility = sealed.visibility ?? visibility
  const title = sealed.scapeTitle ?? sealed.label
  const effectiveManifest = sealed.manifest ?? manifest
  const recipientCount = sealed.recipients.length
  const recipientPersons = sealed.recipientPersons ?? options.shareList

  report(
    env.io,
    options.json,
    {
      id: sealed.id,
      visibility: effectiveVisibility,
      scapeTitle: title,
      manifest: effectiveManifest,
      ciphertextId: sealed.ciphertextId,
      envelopeId: sealed.envelopeId,
      cipherBytes: sealed.cipherBytes,
      recipientCount,
      recipientPersons,
      syncedNodes: sealed.syncedNodes,
    },
    [
      `Sealed ${effectiveVisibility === 'shared' ? 'shared' : 'private'} Scape "${title}".`,
      `Ciphertext  ${sealed.ciphertextId}`,
      `Envelope    ${sealed.envelopeId}`,
      `Manifest    ${effectiveManifest}`,
      `Visibility  ${effectiveVisibility === 'shared' ? `shared (${recipientPersons.length} ${recipientPersons.length === 1 ? 'person' : 'people'} + you)` : 'private (Only Me)'}`,
      `Recipients  ${recipientCount}`,
      `Synced      ${sealed.syncedNodes.length ? sealed.syncedNodes.join(', ') : 'local only'}`,
    ],
  )
  return EXIT.ok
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
      private: { type: 'boolean' },
      share: { type: 'string', multiple: true },
      vault: { type: 'string' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok

  const rawShare = args.texts('share')
  const shareList = [
    ...new Set(
      rawShare
        .flatMap((entry) => entry.split(','))
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ]
  if (rawShare.length > 0 && shareList.length === 0) {
    throw wrongUse('Name at least one person ID with --share <person-id>.\n' + USAGE)
  }
  for (const person of shareList) {
    if (!PERSON_ID_RE.test(person)) {
      throw wrongUse(`Invalid person ID for --share: ${person}. Expected keylog1:<64 hex>.\n` + USAGE)
    }
  }

  const isPrivateMode = args.flag('private') || shareList.length > 0
  const json = args.flag('json')
  if (isPrivateMode) {
    if (args.text('proof') !== undefined) {
      throw wrongUse('Omit --proof when using --private or --share.\n' + USAGE)
    }
    return publishPrivate(env, {
      packageFile: args.positionals[0]!,
      shareList,
      nodeUrl: args.text('node'),
      vaultUrl: args.text('vault'),
      dryRun: args.flag('dry-run'),
      json,
    })
  }
  if (args.text('vault') !== undefined) {
    throw wrongUse('--vault applies only with --private or --share.\n' + USAGE)
  }

  const proofFile = args.text('proof')
  if (proofFile === undefined) throw wrongUse('Name the proof with --proof <file>.\n' + USAGE)
  const noGit = args.flag('no-git')

  // 1. The local check. Nothing goes out before the release passes it.
  const local = await step('local check', () => checkLocal(env, args.positionals[0]!, proofFile))
  const { identity, project, claim, name } = local
  const person = identity.config.person
  const key = await step('local check', async () => humanKey(identity))
  const source = await step('source', () => readGit(env, local, noGit))

  // 2. The node.
  const address = await step('node', async () => chooseNode(identity, args.text('node')))
  const node = nodeClient(env.fetch, address)
  const checkedNode = await step('node', () => checkNode(node, local))
  const origin = checkedNode.origin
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
  const found = await step('repository', async () => {
    const existing = await readRepo(node, local)
    if (
      existing === undefined &&
      local.claim.commit.algorithm === 'sha256' &&
      !checkedNode.capabilities.includes('git-sha256')
    )
      throw new Failure(
        `The node at ${node.address} does not support Git SHA-256 repositories yet. ` +
          'Use a node that supports Git SHA-256, or create a sha1 repository.',
      )
    return existing
  })
  let repo: Repo
  let state: 'created' | 'present' = 'present'
  if (found && findRelease(found.entry, local)) repo = found.repo
  else {
    // 5. The key logs.
    await step('identities', () => sendIdentities(node, local, found === undefined, env))
    const proofJson = proofToJson(local.proof)
    const useReleaseBundle = !noGit && !local.scoped && checkedNode.capabilities.includes('release-source-bundle')
    if (useReleaseBundle) {
      // 6+7 (One-Touch): auto-create repository if absent & push verified Git bundle using the already-signed release proof.
      if (found) await step('owners', () => sendOwners(node, local, env))
      const srcTicket = await step('source', () =>
        node.sourceTicket(local.name, {
          proof: proofJson,
          gitBranch: found?.repo.branch ?? source.branch,
          owner: person,
          ...(found ? {} : { policy: project.policy }),
          objectFormat: local.claim.commit.algorithm,
        }),
      )
      if (!found) {
        env.io.err(`The node made the repository ${local.name} from your signed release proof.`)
        await step('owners', () => sendOwners(node, local, env))
      }
      if (!srcTicket.alreadyPresent) {
        const bundle = await step('source', () => createGitBundle(local.root, env.vars))
        await step('source', () => node.uploadSourceBundle(local.name, srcTicket.upload, bundle))
      }
      repo =
        found?.repo ??
        (await step('repository', async () => {
          const created = await node.repo(local.name)
          if (!created) throw new Failure(`The node did not store repository ${local.name}.`)
          return created
        }))
    } else {
      // Legacy fallback: separate signed repo-create and signed Git push.
      // 6. The repository, when it is absent.
      repo = found?.repo ?? (await step('repository', () => makeRepo(node, local, origin, key, source.branch, env)))
      // 6b. The changes of owners of the path, before the release that names them.
      await step('owners', () => sendOwners(node, local, env))
      // 7. The source.
      if (!noGit) await step('source', () => pushSource(env, local, key, pushUrl, repo.branch, source))
    }
    // 8. The package and the release.
    if ((await step('release', () => sendRelease(node, local, proofJson))) === 'created') state = 'created'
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
      policy: local.policy.id,
      rotation: local.rotation,
      segment: local.scoped ? local.scoped.segment : null,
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
