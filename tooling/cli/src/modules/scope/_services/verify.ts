import { existsSync, openSync, readSync, closeSync, readdirSync, lstatSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  CHECKPOINT_GRANT,
  MAX_PROOF,
  MAX_TRUST_CHANGES,
  MAX_TRUST_HEADS,
  MAX_TRUST_LOGS,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  SCOPE_LIMITS,
  acceptedTrust,
  compareLogs,
  decodeRelease,
  decodeRotation,
  encodeRelease,
  followPolicy,
  followScope,
  holdHeads,
  holderOf,
  mayKeep,
  mergeOffer,
  noRoleText,
  noRootText,
  officialRegistryTrust,
  openScoped,
  readScopeEvidence,
  readerOf,
  recordId,
  roleNameText,
  trustFromRoot,
  trustText,
  verifyLog,
  verifyScoped,
  type CheckedTrust,
  type HeadFile,
  type LogState,
  type Release,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeHeld,
  type ScopeNeed,
  type ScopeProof,
  type Signed,
  type TrustFile,
  type openRelease,
} from '../../../deps.ts'
import { contactRecord, saveContact } from '../../identity/_repo/contacts.ts'
import {
  hasIdentity,
  loadIdentity,
  readCheckpoint,
  resetCheckpoint,
  scopeCheckpoint,
  writeBranchLogs,
  writeCheckpoint,
  type Checkpoint,
  type Identity,
} from '../../identity/_repo/home.ts'
import { nodeClient } from '../../publish/_services/node.ts'
import { changedLines, FRESHNESS, needLines, pathPersons } from '../../release/_domain/release.ts'
import { proofFromJson, trustFromJson } from '../../release/_schemas/proof.ts'
import { laterProofs } from '../../release/_services/later.ts'
import { findScape, readProjectFile } from '../../scape/_repo/folder.ts'
import { policyId } from '../../scape/_schemas/project.ts'
import type { Args } from '../../shared/args.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { parseJson, readText } from '../../shared/_services/files.ts'
import { report } from '../../shared/_services/io.ts'
import { packScopeEvidence } from '../_domain/evidence.ts'
import { writeScopeHeads, writeScopeRecords, writeStoredRoot } from '../_repo/store.ts'
import { type ParsedRootFile } from '../_schemas/files.ts'
import { loadScopeWorkspace, nodesForScope, resolveReaderBootstrap, trustMaterial } from './context.ts'

/**
 * Scoped verification (`xpscapes verify` and `xpscapes verify --reset`) for role projects
 * (`software:<name>` and `registry:<name>`).
 *
 * Uses `openScoped`, `officialRegistryTrust`, `mergeOffer`, `acceptedTrust`, and `checkpointMoves`.
 */

const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

type OpenedRelease = Awaited<ReturnType<typeof openRelease>>

/**
 * Reads an evidence file up to `SCOPE_LIMITS.evidenceBytes + 1` bytes so `openScoped` can emit
 * `EVIDENCE_TOO_LARGE` when oversized (continuing the check with held material) instead of aborting early.
 */
function readEvidenceText(path: string): string {
  const limit = SCOPE_LIMITS.evidenceBytes
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(limit + 1)
    let total = 0
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null)
      if (n === 0) break
      total += n
    }
    if (total > limit) {
      // Return a string strictly over 2 MiB UTF-8 bytes so `openScoped` reports `EVIDENCE_TOO_LARGE`.
      return ' '.repeat(limit + 1)
    }
    try {
      return EXACT_UTF8.decode(buf.subarray(0, total))
    } catch {
      return '\u0000'
    }
  } finally {
    closeSync(fd)
  }
}

/** Finds the Scape folder around `dir` if any. */
function scapeAt(dir: string): string | undefined {
  try {
    return findScape(dir)
  } catch {
    return undefined
  }
}

/** Peeks at a proof file's `(project, branch)` without trusting its signatures. */
export function peekProofPlace(proofText: string): { project: string; branch: string } | undefined {
  try {
    const { bytes } = proofFromJson(JSON.parse(proofText))
    const rel = decodeRelease(bytes)
    return { project: rel.project, branch: rel.branch }
  } catch {
    return undefined
  }
}

/** Decides whether a `verify` invocation targets a role project or scoped trust file. */
export async function detectScopedTarget(
  env: Env,
  trustPath: string | undefined,
  proofText: string | undefined,
): Promise<{
  scoped: boolean
  project?: string
  branch?: string
  trustText?: string
  parsedTrust?: CheckedTrust
  projectNode?: string
}> {
  if (trustPath !== undefined) {
    const raw = readText(resolve(env.cwd, trustPath), MAX_PROOF, 'trust file')
    let parsed: CheckedTrust
    try {
      parsed = await trustFromJson(raw)
    } catch (error) {
      // If it is for the official registry, let officialRegistryTrust ignore a damaged saved trust!
      if (proofText !== undefined) {
        const place = peekProofPlace(proofText)
        if (place && place.project === OFFICIAL_REGISTRY_PROJECT && place.branch === OFFICIAL_REGISTRY_BRANCH) {
          return { scoped: true, project: place.project, branch: place.branch, trustText: raw }
        }
      }
      if (error instanceof Failure) throw error
      throw new Failure(`The trust file cannot be read: ${plain(reason(error), 300)}`)
    }
    const isScoped = readerOf(parsed.project) !== 'plain' || parsed.root !== null
    return {
      scoped: isScoped,
      project: parsed.project,
      branch: parsed.branch,
      trustText: raw,
      parsedTrust: parsed,
    }
  }

  if (proofText !== undefined) {
    const place = peekProofPlace(proofText)
    if (place && readerOf(place.project) !== 'plain') {
      return { scoped: true, project: place.project, branch: place.branch }
    }
  }

  const scape = scapeAt(env.cwd)
  if (scape !== undefined) {
    const proj = readProjectFile(scape)
    if (proj && readerOf(proj.project) !== 'plain') {
      return {
        scoped: true,
        project: proj.project,
        branch: proj.branch,
      }
    }
  }
  return { scoped: false }
}

/** Merges stored checkpoint and optional trust-file checkpoint, rejecting plain/scoped mismatch or conflict. */
function pickScopedCheckpoint(
  stored: Checkpoint | undefined,
  given: ScopeCheckpoint | undefined,
): ScopeCheckpoint | undefined {
  const kept = scopeCheckpoint(stored)
  if (kept && kept.segment === null) throw new Failure(CHECKPOINT_GRANT)
  if (given && given.segment === null) throw new Failure(CHECKPOINT_GRANT)
  if (!kept || !given) return kept ?? given
  if (kept.sequence === given.sequence && (kept.id !== given.id || kept.segment !== given.segment)) {
    throw new Failure(
      `invalid: Your trust file and your private folder name two different releases ${kept.sequence} of this branch: a conflict.`,
    )
  }
  return given.sequence > kept.sequence ? given : kept
}

const sameRoot = (a: RootRef, b: RootRef) => a.project === b.project && a.branch === b.branch && a.chain === b.chain

/** Builds the held trust JSON for `openScoped` from the pinned root, private files, and optional `--trust`. */
async function buildScopedTrustJson(o: {
  env: Env
  project: string
  branch: string
  root: ParsedRootFile
  identity: Identity | undefined
  workspaceDir: string | undefined
  givenTrustText: string | undefined
  parsedTrust: CheckedTrust | undefined
  storedCheckpoint: Checkpoint | undefined
}): Promise<{ trustJson: string; ignoredNote: string | null; names: Map<string, string> }> {
  const { env, project, branch, root, identity, workspaceDir, givenTrustText, parsedTrust, storedCheckpoint } = o
  const expectedRoot: RootRef = {
    project: root.loaded.pin.project,
    branch: root.loaded.pin.branch,
    chain: root.loaded.pin.first.id,
  }

  let effectiveTrust = parsedTrust
  let ignoredNote: string | null = null

  // Official registry guard: saved/given trust is checked strictly against built-in root and ignored on mismatch.
  if (project === OFFICIAL_REGISTRY_PROJECT && branch === OFFICIAL_REGISTRY_BRANCH) {
    const guarded = await officialRegistryTrust(givenTrustText ?? null, root.hex)
    ignoredNote = guarded.ignored
    effectiveTrust = guarded.ignored === null ? parsedTrust : await trustFromJson(guarded.trust)
  } else if (givenTrustText !== undefined && parsedTrust !== undefined) {
    // Non-official role project with an explicit --trust that fails root/policy pin: pass through to openScoped
    // so openScoped returns the exact D-ROOT refusal.
    if (
      parsedTrust.root === null ||
      !sameRoot(parsedTrust.root, expectedRoot) ||
      parsedTrust.policy.id !== root.loaded.pin.first.id
    ) {
      return { trustJson: givenTrustText, ignoredNote: null, names: new Map() }
    }
  }

  const ws = await loadScopeWorkspace(env, root, {
    ...(workspaceDir ? { workspaceDir } : {}),
    project,
    branch,
    ...(identity ? { identity } : {}),
    ...(effectiveTrust
      ? {
          extraRecords: effectiveTrust.changes,
          extraHeads: effectiveTrust.heads,
          extraLogs: [...effectiveTrust.keylogs.entries()].map(([, state], i) => ({
            log: effectiveTrust!.logs[i]!,
            state,
            source: 'the trust file',
          })),
        }
      : {}),
  })

  const checkpoint = pickScopedCheckpoint(storedCheckpoint, effectiveTrust?.checkpoint)
  const follow = [...new Set([...ws.follow, ...(effectiveTrust?.follow ?? [])])].toSorted()

  // Keep heads bounded to <= 16 in keepHeads order (preserving diagnostic heads when none count).
  const holder = await holderOf({ pin: ws.pin, records: ws.records, logs: ws.logs, follow }, [{ project, branch }])
  let heads: HeadFile[] = ws.heads
  if (holder.rootSteps.length && ws.heads.length) {
    const kept = await holdHeads(ws.heads, holder, ws.logs, env.now())
    heads = kept.length > 0 ? kept : ws.heads.slice(0, MAX_TRUST_HEADS)
  } else {
    heads = ws.heads.slice(0, MAX_TRUST_HEADS)
  }

  // The logs and records that the walk needs come first (`trustMaterial`), so the limits of a trust file never
  // drop them; a role `sign` counts with the same logs.
  const material = await trustMaterial(ws, project, branch)
  let persons = material.persons
  let changes = material.records
  const trustFile = (): TrustFile => ({
    project,
    branch,
    policy: ws.pin.first,
    logs: persons.map((person) => ws.signed.get(person)!),
    changes,
    follow,
    root: expectedRoot,
    heads,
    ...(checkpoint ? { checkpoint } : {}),
  })

  let trustJson: string | undefined
  while (trustJson === undefined) {
    try {
      trustJson = trustText(trustFile())
    } catch {
      // Over 2 MiB: drop the last log, then the last record, that the walk does not need.
      const person = persons.findLastIndex((p) => !material.essentialPersons.has(p))
      if (person >= 0) {
        persons = persons.toSpliced(person, 1)
        continue
      }
      const record = changes.findLastIndex((bytes) => !material.essentialRecords.has(bytes))
      if (record >= 0) {
        changes = changes.toSpliced(record, 1)
        continue
      }
      // What the walk needs does not fit: the minimal root trust; the evidence or a fetch still applies.
      trustJson = await trustFromRoot(root.hex, project, branch)
    }
  }

  return { trustJson, ignoredNote, names: ws.names }
}

/** Fetches scope evidence from nodes in memory and merges via `mergeOffer` (NEVER writes to disk). */
async function fetchOfferInMemory(o: {
  env: Env
  nodes: readonly string[]
  root: ParsedRootFile
  project: string
  branch: string
  baseTrustJson: string
  evidenceText: string | undefined
  now: Date
}): Promise<{ evidenceJson: string | undefined; notes: string[] }> {
  const { env, nodes, root, project, branch, baseTrustJson, evidenceText, now } = o
  const rootRef: RootRef = {
    project: root.loaded.pin.project,
    branch: root.loaded.pin.branch,
    chain: root.loaded.pin.first.id,
  }
  const baseTrust = await trustFromJson(baseTrustJson)
  let held: ScopeHeld = {
    project,
    branch,
    records: baseTrust.changes,
    heads: baseTrust.heads,
    logs: baseTrust.logs,
    follow: baseTrust.follow,
    later: [],
    checkpoint: baseTrust.checkpoint ?? null,
  }
  const notes: string[] = []
  const collectedLater: ScopeProof[] = []
  let mergedAny = false

  if (evidenceText !== undefined) {
    try {
      const parsed = readScopeEvidence(evidenceText, rootRef)
      const res = await mergeOffer(
        held,
        {
          source: 'the evidence file',
          raw: evidenceText,
          records: parsed.records,
          heads: parsed.heads,
          logs: parsed.logs,
          later: parsed.later,
        },
        root.loaded.pin,
        now,
      )
      if (res.refused !== null) notes.push(`Warning: ${res.refused}`)
      else {
        held = res.merged
        for (const p of parsed.later) collectedLater.push(p)
        mergedAny = true
      }
    } catch (error) {
      notes.push(`Warning: ${plain(reason(error), 400)}`)
    }
  }

  for (const node of nodes) {
    let raw: string | undefined
    try {
      raw = await nodeClient(env.fetch, node).getScope({
        rootProject: rootRef.project,
        rootBranch: rootRef.branch,
        chain: rootRef.chain,
        project,
        branch,
      })
    } catch (error) {
      notes.push(`Warning: ${node}: ${plain(reason(error), 400)}`)
      continue
    }
    if (raw === undefined) continue
    let parsed: ReturnType<typeof readScopeEvidence>
    try {
      parsed = readScopeEvidence(raw, rootRef)
    } catch (error) {
      notes.push(`Warning: ignored offer from ${node}: ${plain(reason(error), 400)}`)
      continue
    }
    if (parsed.project !== project || parsed.branch !== branch) {
      notes.push(`Warning: ignored offer from ${node} for ${plain(parsed.project)} ${plain(parsed.branch)}.`)
      continue
    }
    const res = await mergeOffer(
      held,
      {
        source: `the node ${node}`,
        raw,
        records: parsed.records,
        heads: parsed.heads,
        logs: parsed.logs,
        later: parsed.later,
      },
      root.loaded.pin,
      now,
    )
    if (res.refused !== null) {
      notes.push(`Warning: ${res.refused}`)
      continue
    }
    held = res.merged
    for (const p of parsed.later) collectedLater.push(p)
    mergedAny = true
  }

  if (!mergedAny) return { evidenceJson: undefined, notes }

  const packed = await packScopeEvidence({
    root: rootRef,
    project,
    branch,
    records: held.records,
    heads: held.heads,
    logs: held.logs,
    later: collectedLater,
  })
  return { evidenceJson: packed.json, notes }
}

/** Saves private scope files atomically when `verify --accept` succeeds on a scoped release. */
async function saveScopedAcceptance(o: {
  env: Env
  root: ParsedRootFile
  trustJson: string
  opened: OpenedRelease
  check: Extract<ScopeCheck, { status: 'verified' }>
  identity: Identity | undefined
  now: Date
}): Promise<string[]> {
  const { env, root, trustJson, opened, check, identity, now } = o
  const { project, branch, item } = opened

  if (!mayKeep(check, now)) {
    throw new Failure(`invalid: This check expired at ${check.usableUntil} and can no longer be accepted.`, EXIT.failed)
  }

  // `acceptedTrust` enforces D-USABLE, checkpointMoves, and fits records/heads/logs within 2 MiB.
  let nextTrustJson: string
  try {
    nextTrustJson = await acceptedTrust(trustJson, opened, now)
  } catch (error) {
    throw new Failure(plain(reason(error), 2000), EXIT.failed)
  }
  const nextTrust = await trustFromJson(nextTrustJson)

  // Check contacts before writing anything.
  const notes: string[] = []
  const me = identity?.config.person
  const updates: Parameters<typeof saveContact>[1][] = []
  const persons = new Set<string>([...pathPersons(opened.steps), ...nextTrust.keylogs.keys()])
  const states = [...nextTrust.keylogs.keys()]
  const signedByPerson = new Map<string, Signed[]>()
  nextTrust.logs.forEach((log, i) => signedByPerson.set(states[i]!, [...log]))

  for (const person of persons) {
    if (person === me) continue
    const merged = nextTrust.keylogs.get(person)
    const signed = signedByPerson.get(person)
    if (!merged || !signed) continue
    const held = await contactRecord(env.home, person)
    if (!held) continue
    if (compareLogs(merged, held.state) !== 'ahead') continue
    updates.push({ ...held, log: signed, state: merged })
    notes.push(`Updated the key log of ${held.name || person}: ${merged.entries.length} entries.`)
  }

  // 1. Pin root.json first (refuses if folder already belongs to another root).
  await writeStoredRoot(env.home, project, branch, root.bootstrap)
  // 2. Write checkpoint.json (enforces checkpointMoves).
  writeCheckpoint(env.home, project, branch, {
    id: check.checkpoint.id,
    sequence: check.checkpoint.sequence,
    manifest: item.id,
    updatedAt: now.toISOString(),
    policy: opened.policy.id,
    rotation: check.checkpoint.rotation,
    segment: check.checkpoint.segment,
  })
  // 3. Write records.json, heads.json, logs.json, and updated contacts.
  writeScopeRecords(env.home, project, branch, nextTrust.changes)
  writeScopeHeads(env.home, project, branch, nextTrust.heads)
  writeBranchLogs(env.home, project, branch, nextTrust.logs)
  for (const contact of updates) saveContact(env.home, contact, now, false)

  return notes
}

export interface ScopedVerifyInput {
  args: Args
  env: Env
  json: boolean
  data: Uint8Array<ArrayBuffer>
  proofFile: string
  proofText: string
  pin: string | undefined
  project: string
  branch: string
  trustText: string | undefined
  parsedTrust: CheckedTrust | undefined
  projectNode: string | undefined
  checkSource?: (
    release: OpenedRelease['release'],
    rows: OpenedRelease['item']['rows'],
  ) => Promise<{
    tree: string
    line: string
    form: 'git' | 'copy'
    package: unknown
    packageLines: string[]
  }>
}

/** Runs scoped verification via `openScoped`, supporting `--evidence`, `--fetch`, `--accept`, and `--source`. */
export async function runScopedVerify(input: ScopedVerifyInput): Promise<number> {
  const {
    args,
    env,
    json,
    data,
    proofFile,
    proofText,
    pin,
    project,
    branch,
    trustText: givenTrustText,
    parsedTrust,
  } = input
  const now = env.now()
  const reader = readerOf(project)
  if (reader === 'bad') {
    throw new Failure('invalid: ' + roleNameText(project), EXIT.failed)
  }
  if (reader === 'plain') {
    throw new Failure('invalid: ' + noRoleText(project), EXIT.failed)
  }

  const resolved = await resolveReaderBootstrap(env, project, branch)
  if (resolved === null) {
    const why = noRootText(project)
    if (json) {
      env.io.out(
        JSON.stringify({ status: 'cannot verify', code: 'D-NO-ROOT', reason: why, accepted: false, need: [] }, null, 2),
      )
    }
    const err = new Failure('cannot verify: ' + why, EXIT.unknown)
    ;(err as Failure & { jsonPrinted?: boolean }).jsonPrinted = json
    throw err
  }

  const { root } = resolved
  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const storedCheckpoint = readCheckpoint(env.home, project, branch)
  const nearScape = scapeAt(dirname(proofFile)) ?? scapeAt(env.cwd)

  const { trustJson, ignoredNote, names } = await buildScopedTrustJson({
    env,
    project,
    branch,
    root,
    identity,
    workspaceDir: nearScape,
    givenTrustText,
    parsedTrust,
    storedCheckpoint,
  })
  if (ignoredNote !== null) env.io.err('Warning: ' + plain(ignoredNote, 2000))

  const evidencePath = args.text('evidence')
  const rawEvidenceText = evidencePath !== undefined ? readEvidenceText(resolve(env.cwd, evidencePath)) : undefined

  let effectiveEvidence = rawEvidenceText
  if (args.flag('fetch')) {
    const nodes = nodesForScope(env, identity, args.texts('node'), false, input.projectNode ? [input.projectNode] : [])
    if (!nodes.length) {
      throw new Failure('No node is configured for --fetch. Pass --node <address>.', EXIT.failed)
    }
    const fetched = await fetchOfferInMemory({
      env,
      nodes,
      root,
      project,
      branch,
      baseTrustJson: trustJson,
      evidenceText: rawEvidenceText,
      now,
    })
    for (const note of fetched.notes) env.io.err(note)
    if (fetched.evidenceJson !== undefined) effectiveEvidence = fetched.evidenceJson
  }

  let later: string[] = []
  try {
    later = await laterProofs(proofFile, proofFromJson(JSON.parse(proofText)).bytes)
  } catch {
    // Ignore malformed proof here; openScoped gives exact D-RELEASE refusal.
  }

  const res = await openScoped(data, proofText, trustJson, {
    now,
    bootstrap: root.hex,
    later,
    ...(effectiveEvidence !== undefined ? { evidence: effectiveEvidence } : {}),
    ...(pin !== undefined ? { pin } : {}),
  })

  if (res.evidence?.refused) {
    env.io.err('Warning: ' + plain(res.evidence.refused, 2000))
  }

  const { check } = res
  if (check.status !== 'verified') {
    const exit = check.status === 'cannot-verify' ? EXIT.unknown : EXIT.failed
    const statusLabel =
      check.status === 'conflict' ? 'conflict' : check.status === 'cannot-verify' ? 'cannot verify' : 'invalid'
    const needs: readonly ScopeNeed[] = check.status === 'cannot-verify' ? check.need : []
    const extraLines =
      check.status === 'conflict' ? check.ids.map((id) => `  ${id}`) : needLines(needs, (person) => names.get(person))
    if (json) {
      env.io.out(
        JSON.stringify(
          {
            status: statusLabel,
            code: check.code,
            reason: plain(check.reason, 2000),
            accepted: false,
            ...(check.status === 'cannot-verify' ? { need: check.need } : {}),
            ...(check.status === 'conflict' ? { ids: check.ids } : {}),
            ...('reset' in check && check.reset !== undefined ? { reset: check.reset } : {}),
            ...('expiry' in check && check.expiry !== undefined ? { expiry: check.expiry } : {}),
          },
          null,
          2,
        ),
      )
    }
    const prefix = statusLabel === 'conflict' ? 'conflict: ' : `${statusLabel}: `
    const err = new Failure([prefix + plain(check.reason, 2000), ...extraLines].join('\n'), exit)
    // Mark that JSON was already emitted so `verify.ts` top-level handler doesn't print a duplicate JSON block.
    ;(err as Failure & { jsonPrinted?: boolean }).jsonPrinted = json
    throw err
  }

  const opened = res.opened!
  const { release, item } = opened
  const matched = input.checkSource ? await input.checkSource(release, item.rows) : undefined

  let accepted = false
  let notes: string[] = []
  if (args.flag('accept')) {
    notes = await saveScopedAcceptance({
      env,
      root,
      trustJson,
      opened,
      check,
      identity,
      now,
    })
    accepted = true
  }

  const warnings = check.warnings.map((w) => plain(w, 2000))
  const freshness = storedCheckpoint || parsedTrust?.checkpoint ? check.freshness : 'unknown'
  report(
    env.io,
    json,
    {
      status: 'verified',
      project,
      branch,
      root: {
        project: root.loaded.pin.project,
        branch: root.loaded.pin.branch,
        chain: root.loaded.pin.first.id,
      },
      release: release.id,
      sequence: release.sequence,
      manifest: item.id,
      files: item.files.size,
      freshness,
      accepted,
      policy: opened.policy.id,
      version: opened.steps.at(-1)!.version,
      rotation: check.checkpoint.rotation,
      segment: check.checkpoint.segment,
      usableUntil: check.usableUntil,
      warnings,
      ...(matched !== undefined
        ? {
            source: {
              tree: matched.tree,
              form: matched.form,
              matched: true,
              ...(matched.package === null ? {} : { package: matched.package }),
            },
          }
        : release.sourceTree !== undefined
          ? { sourceTree: { tree: release.sourceTree, checked: false } }
          : {}),
    },
    [
      `verified: release ${release.sequence} of ${plain(project)} (${plain(branch)})`,
      `Release  ${release.id}`,
      `Manifest ${item.id}`,
      `Grant    ${check.checkpoint.segment}`,
      ...(check.usableUntil ? [`Usable   until ${check.usableUntil}`] : []),
      ...(matched !== undefined
        ? [matched.line, ...matched.packageLines]
        : release.sourceTree !== undefined
          ? [
              `Source tree ${plain(release.sourceTree)} (named by the owners; not checked. Check it with --source ` +
                '<dir>.)',
            ]
          : []),
      ...changedLines(opened.steps),
      ...warnings.map((w) => 'Warning: ' + w),
      `Freshness: ${freshness}. ${FRESHNESS[freshness]}`,
      accepted
        ? 'You accepted this release. A later check accepts only this release or the next one.'
        : 'Nothing was stored. Add --accept to remember this release.',
      ...notes,
    ],
  )
  return EXIT.ok
}

/** Collects held release bytes from `releases/*.proof.json` in `dirs` for scoped reset checks. */
async function readHeldReleaseMap(
  dirs: readonly string[],
): Promise<Map<string, { bytes: Uint8Array; release: Release }>> {
  const out = new Map<string, { bytes: Uint8Array; release: Release }>()
  for (const base of dirs) {
    const dir = join(resolve(base), 'releases')
    if (!existsSync(dir)) continue
    let files: string[]
    try {
      files = readdirSync(dir).filter((name) => name.endsWith('.proof.json'))
    } catch {
      continue
    }
    for (const file of files) {
      const full = join(dir, file)
      const stat = lstatSync(full, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MAX_PROOF) continue
      try {
        const proof = proofFromJson(parseJson(readText(full, MAX_PROOF, 'proof'), file))
        const release = decodeRelease(proof.bytes)
        const id = await recordId('stmt1', proof.bytes)
        if (!out.has(id)) out.set(id, { bytes: proof.bytes, release })
      } catch {
        // Ignore unreadable proofs.
      }
    }
  }
  return out
}

/** Runs `xpscapes verify --reset` on a role project. */
export async function runScopedReset(o: {
  args: Args
  env: Env
  json: boolean
  project: string
  branch: string
  trustText: string | undefined
  parsedTrust: CheckedTrust | undefined
  projectNode: string | undefined
}): Promise<number> {
  const { args, env, json, project, branch, trustText: givenTrustText, parsedTrust } = o
  const now = env.now()
  const stored = readCheckpoint(env.home, project, branch)
  if (!stored) throw new Failure('You accepted no release of this branch. There is nothing to go back from.')
  const cp = scopeCheckpoint(stored)!

  const resolved = await resolveReaderBootstrap(env, project, branch)
  if (!resolved) {
    throw new Failure('cannot verify: ' + noRootText(project), EXIT.unknown)
  }
  const { root } = resolved
  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const nearScape = scapeAt(env.cwd)

  const { trustJson, ignoredNote } = await buildScopedTrustJson({
    env,
    project,
    branch,
    root,
    identity,
    workspaceDir: nearScape,
    givenTrustText,
    parsedTrust,
    storedCheckpoint: stored,
  })
  if (ignoredNote !== null) env.io.err('Warning: ' + plain(ignoredNote, 2000))

  const evidencePath = args.text('evidence')
  const rawEvidenceText = evidencePath !== undefined ? readEvidenceText(resolve(env.cwd, evidencePath)) : undefined

  let effectiveTrustJson = trustJson
  const extraHeld = new Map<string, { bytes: Uint8Array; release: Release }>()
  if (args.flag('fetch') || rawEvidenceText !== undefined) {
    const nodes = args.flag('fetch')
      ? nodesForScope(env, identity, args.texts('node'), false, o.projectNode ? [o.projectNode] : [])
      : []
    const fetched = await fetchOfferInMemory({
      env,
      nodes,
      root,
      project,
      branch,
      baseTrustJson: trustJson,
      evidenceText: rawEvidenceText,
      now,
    })
    for (const note of fetched.notes) env.io.err(note)
    if (fetched.evidenceJson !== undefined) {
      const parsedEv = readScopeEvidence(fetched.evidenceJson, {
        project: root.loaded.pin.project,
        branch: root.loaded.pin.branch,
        chain: root.loaded.pin.first.id,
      })
      for (const proof of parsedEv.later) {
        try {
          const release = decodeRelease(proof.bytes)
          const id = await recordId('stmt1', proof.bytes)
          extraHeld.set(id, { bytes: proof.bytes, release })
        } catch {
          // Ignore malformed proof.
        }
      }
      const baseTrust = await trustFromJson(trustJson)
      const merged = await mergeOffer(
        {
          project,
          branch,
          records: baseTrust.changes,
          heads: baseTrust.heads,
          logs: baseTrust.logs,
          follow: baseTrust.follow,
          later: [],
          checkpoint: cp,
        },
        {
          source: 'the evidence',
          records: parsedEv.records,
          heads: parsedEv.heads,
          logs: parsedEv.logs,
          later: parsedEv.later,
        },
        root.loaded.pin,
        now,
      )
      if (merged.refused === null) {
        effectiveTrustJson = trustText({
          project,
          branch,
          policy: baseTrust.policy,
          logs: merged.merged.logs.slice(0, MAX_TRUST_LOGS),
          changes: merged.merged.records.slice(0, MAX_TRUST_CHANGES),
          follow: merged.merged.follow,
          root: baseTrust.root,
          heads: merged.merged.heads.slice(0, MAX_TRUST_HEADS),
          checkpoint: cp,
        })
      }
    }
  }

  const trust = await trustFromJson(effectiveTrustJson)
  const keylogs = new Map<string, LogState>()
  for (const entries of trust.logs) {
    const checked = await verifyLog(entries)
    if (checked.status === 'valid') keylogs.set(checked.state.person, checked.state)
  }

  const walk = await followScope({
    pin: root.loaded.pin,
    records: trust.changes,
    heads: trust.heads,
    logs: keylogs,
    project,
    branch,
    follow: trust.follow,
  })

  const heldMap = await readHeldReleaseMap(nearScape ? [nearScape, env.cwd] : [env.cwd])
  for (const [id, entry] of extraHeld) if (!heldMap.has(id)) heldMap.set(id, entry)
  const heldBytes = [...heldMap.values()].map((item) => item.bytes)

  // Construct a valid-form probe release so `verifyScoped` evaluates checkpointRows (rows 3 and 4) and returns `reset`.
  const probeBytes = encodeRelease({
    v: 1,
    kind: 'release',
    project,
    branch,
    sequence: stored.sequence + 1,
    previous: stored.id,
    manifest: stored.manifest,
    policy: stored.policy,
    commit: { algorithm: 'sha1', id: '0'.repeat(40) },
    signers: [{ person: 'keylog1:' + '0'.repeat(64), keylog: 'keylog1:' + '0'.repeat(64) }],
  })

  const check = await verifyScoped(probeBytes, [], walk, {
    checkpoint: cp,
    now,
    held: heldBytes,
    later: [],
  })

  let target: ScopeCheckpoint | null | undefined = 'reset' in check ? check.reset : undefined

  // Also check delegate-walk reset (when `follow` dropped a delegate rotation at row 10).
  if (target === undefined && walk.status === 'valid' && cp.segment !== null) {
    const seg = walk.segments.find((s) => s.opener === cp.segment)
    if (seg !== undefined) {
      const delWalk = await followPolicy({
        first: seg.delegate,
        records: trust.changes,
        logs: keylogs,
        project,
        branch,
        follow: trust.follow,
        checkpoint: { ...cp, segment: null },
      })
      if (delWalk.status === 'cannot-verify' && delWalk.reset !== undefined) {
        if (delWalk.reset === null) {
          target = null
        } else {
          const covering = walk.segments.find(
            (s) => delWalk.reset!.sequence >= s.start && (s.end === null || delWalk.reset!.sequence <= s.end),
          )
          target = covering ? { ...delWalk.reset, segment: covering.opener } : null
        }
      }
    }
  }

  if (target === undefined) {
    throw new Failure(
      'The scope records do not ask you to go back.' +
        (check.status === 'verified' ? '' : ' ' + plain(check.reason, 2000)) +
        ' Nothing changed.',
    )
  }

  const lines: string[] = [
    check.status === 'verified'
      ? `You accepted release ${stored.sequence}, which is no longer valid under the scope.`
      : plain(check.reason, 2000),
    `These releases stop being valid here: release ${target === null ? 0 : target.sequence + 1} to release ` +
      `${stored.sequence} (you accepted ${stored.id}).`,
  ]

  if (target === null) {
    resetCheckpoint(env.home, project, branch, null)
    lines.push('You have no accepted release of this branch now. Check the first release under the live grant.')
  } else {
    const heldTarget = heldMap.get(target.id)
    if (!heldTarget) {
      throw new Failure(
        `The proof of release ${target.sequence} (${target.id}) is not in releases/. Put it there, then run ` +
          'xpscapes verify --reset again. Nothing changed.',
      )
    }
    // Resolve target policy ID from the target segment's delegate policy or delegate rotation.
    let targetPolicy: string | undefined
    if (walk.status === 'valid' && target.segment !== null) {
      const seg = walk.segments.find((s) => s.opener === target.segment)
      if (seg) {
        if (target.rotation === null) {
          targetPolicy = seg.delegate.id
        } else {
          for (const raw of trust.changes) {
            if ((await recordId('stmt1', raw)) !== target.rotation) continue
            try {
              targetPolicy = policyId(decodeRotation(raw).next)
            } catch {
              // Ignore non-rotation.
            }
            break
          }
        }
      }
    }
    if (!targetPolicy) {
      throw new Failure(
        `You do not hold the policy of release ${target.sequence}. Provide the scope records and run xpscapes verify --reset again. Nothing changed.`,
      )
    }
    resetCheckpoint(env.home, project, branch, {
      id: target.id,
      sequence: target.sequence,
      manifest: heldTarget.release.manifest,
      updatedAt: now.toISOString(),
      policy: targetPolicy,
      rotation: target.rotation,
      segment: target.segment,
    })
    lines.push(`Your last accepted release is release ${target.sequence} now: ${target.id}.`)
  }

  report(
    env.io,
    json,
    {
      status: 'reset',
      project,
      branch,
      from: { id: stored.id, sequence: stored.sequence, segment: stored.segment },
      to: target,
    },
    lines,
  )
  return EXIT.ok
}
