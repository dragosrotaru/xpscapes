/**
 * Extracts decoded, cryptographically pre-verified inputs from
 * `packages/protocol/test-vectors/scope-walk-v1.json` for executable cross-checking
 * against the Lean 4 formal model (`CheckVectors.lean`).
 *
 * Boundary discipline: this script performs ONLY operations explicitly outside the
 * Lean trust boundary: canonical `csexp1` decoding, SHA-256 record hashing, key log
 * verification, SSHSIG signature checks, and raw policy/scope walks. It NEVER calls
 * `countedSigners`, `headRank`, `keepHeads`, `holdHeads`, or `checkpointRows`; Lean
 * executes its own `poolHeadSigners`, `holderRank`, `keepHeads`, and
 * `checkCheckpointRoot` definitions and checks exact agreement with `scope-walk-v1.json`.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareUtf8 } from '../src/modules/canonical/_domain/canonical.ts'
import { keyLine, mergeLogs, verifyLog } from '../src/modules/identity/_domain/keylog.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '../src/modules/identity/_domain/sshsig.ts'
import { recordId } from '../src/modules/release/_domain/record.ts'
import { followPolicy } from '../src/modules/release/_domain/rotation.ts'
import { headLive, headPlaces, rawDelegateWalks, topHeadSigners } from '../src/modules/release/_domain/scope-heads.ts'
import {
  decodeHead,
  HEAD_NAMESPACE,
  loadBootstrap,
  SCOPE_LIMITS,
} from '../src/modules/release/_domain/scope-records.ts'
import { followScope, scopeApproval } from '../src/modules/release/_domain/scope-walk.ts'

const here = dirname(fileURLToPath(import.meta.url))
const vectorPath = join(here, '..', 'test-vectors', 'scope-walk-v1.json')
const vectors = JSON.parse(readFileSync(vectorPath, 'utf8'))

const fromHex = (h) => new Uint8Array(Buffer.from(h, 'hex'))
const scopeKey = (project, branch) => `${project}\t${branch}`
const sameRoot = (a, b) => a.project === b.project && a.branch === b.branch && a.chain === b.chain

/** Verify one named key log copy from `vectors.people`. */
const verifiedCopies = new Map()
async function copyOf(label) {
  let state = verifiedCopies.get(label)
  if (state !== undefined) return state
  const copy = vectors.people[label]
  if (copy === undefined) throw new Error(`Missing key log copy: ${label}`)
  const result = await verifyLog(copy.entries.map((e) => ({ bytes: fromHex(e.bytes), signatures: e.signatures })))
  if (result.status !== 'valid') throw new Error(`Invalid key log copy ${label}: ${result.reason}`)
  verifiedCopies.set(label, result.state)
  return result.state
}

async function logsOf(labels) {
  const offered = []
  for (const label of labels) offered.push({ state: await copyOf(label), source: label })
  return mergeLogs(new Map(), offered).logs
}

/**
 * Pool head files of `root` by canonical statement ID without counting signatures.
 * Deduplicates signature items by exact `(person, key, signature)` tuple.
 */
async function decodeAndPoolRootHeads(headFiles, root) {
  if (headFiles.length > SCOPE_LIMITS.headsRead) return []
  const pooled = new Map()
  for (const row of headFiles) {
    const rawBytes = fromHex(row.bytes)
    let head
    try {
      head = decodeHead({ bytes: rawBytes, signatures: row.signatures })
    } catch {
      continue
    }
    if (!sameRoot(head.root, root)) continue
    const id = await recordId('stmt1', rawBytes)
    const entry = pooled.get(id) ?? { id, head, bytes: rawBytes, items: new Map() }
    for (const s of row.signatures) {
      const k = JSON.stringify([s.person, s.key, s.signature])
      entry.items.set(k, { person: s.person, key: s.key, signature: s.signature })
    }
    pooled.set(id, entry)
  }
  return [...pooled.values()]
    .map((e) => ({
      id: e.id,
      head: e.head,
      bytes: e.bytes,
      signatures: [...e.items.values()].toSorted(
        (a, b) => compareUtf8(a.person, b.person) || compareUtf8(a.key, b.key) || compareUtf8(a.signature, b.signature),
      ),
    }))
    .toSorted((a, b) => compareUtf8(a.id, b.id))
}

/** Check one head signature item cryptographically under its own key alone. */
async function checkSigCrypto(item, line, bytes) {
  const result = await verifySignature(item.signature, bytes, {
    namespace: HEAD_NAMESPACE,
    key: readPublicKey(line).blob,
    application: XPSCAPES_APPLICATION,
    present: false,
    verified: false,
  })
  return result.status === 'valid'
}

const isStatementId = (x) => typeof x === 'string' && /^stmt1:[0-9a-f]{64}$/.test(x)

function isCheckpointShape(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 4 &&
    isStatementId(value.id) &&
    typeof value.sequence === 'number' &&
    Number.isSafeInteger(value.sequence) &&
    value.sequence >= 0 &&
    (value.rotation === null || isStatementId(value.rotation)) &&
    isStatementId(value.segment)
  )
}

/**
 * Determine the expected checkpoint-grant check outcome implied by `c.check` in
 * `scope-walk-v1.json`. Only cases with a structurally valid checkpoint and a valid
 * scope walk reach the checkpoint grant check.
 */
function expectedCheckpointOutcome(check) {
  if (check.status === 'verified') return { kind: 'proceed', emitsReset: false }
  if (check.status === 'invalid' && check.code === 'D-DROPPED' && 'reset' in check) {
    return { kind: 'dropped', emitsReset: true }
  }
  if (
    check.status === 'cannot-verify' &&
    check.code === 'D-CUT-CHAIN' &&
    check.reason.startsWith('Get the releases from ') &&
    !check.reason.includes('They show if')
  ) {
    // `voidReset` only runs after `checkCheckpointRoot` returned `.dropped` (branch c).
    return { kind: 'dropped', emitsReset: true }
  }
  if (check.status === 'cannot-verify' && check.code === 'D-NONE') {
    return { kind: 'cannotVerify', emitsReset: false }
  }
  if (
    check.status === 'invalid' &&
    check.code === 'D-RELEASE' &&
    check.reason === 'The checkpoint of the reader is not valid.'
  ) {
    return { kind: 'invalid', emitsReset: false }
  }
  // Every other check result (D-STALE, D-NO-HEAD, D-HEAD-NEED, D-NOT-COVERED, D-EXPIRED, etc.)
  // occurs only after the checkpoint grant check returned `.proceed`.
  return { kind: 'proceed', emitsReset: false }
}

const outCases = []

for (const c of vectors.cases) {
  const pin = c.pin === null ? null : (await loadBootstrap(fromHex(c.pin))).pin
  const logs = await logsOf(c.logs)
  const records = c.records.map(fromHex)
  const now = new Date(c.now)
  const rawHeadFiles = c.heads.map((row) => ({ bytes: fromHex(row.bytes), signatures: row.signatures }))

  // Expected kept heads directly from `scope-walk-v1.json`.
  const expectedKept = []
  for (const row of c.keptHeads) {
    const id = await recordId('stmt1', fromHex(row.bytes))
    expectedKept.push({
      id,
      counted: row.signatures.map((s) => s.person),
    })
  }
  const heldRaw = []
  if (c.heads.length <= SCOPE_LIMITS.headsRead) {
    for (const row of c.heads) {
      const id = await recordId('stmt1', fromHex(row.bytes))
      heldRaw.push({
        id,
        counted: row.signatures.map((s) => s.person),
      })
    }
  }

  let holderData = null
  let pooledHeadsData = []
  let headThreshold = null

  if (pin !== null) {
    const root = { project: pin.project, branch: pin.branch, chain: pin.first.id }
    const rootWalk = await followPolicy({
      first: pin.first,
      records,
      logs,
      project: pin.project,
      branch: pin.branch,
      follow: c.follow,
    })
    const rootSteps = rootWalk.status === 'valid' ? rootWalk.steps : []
    const signers = topHeadSigners(rootSteps)
    headThreshold = signers === undefined ? null : signers.threshold

    const pooled = await decodeAndPoolRootHeads(c.heads, root)
    const places =
      c.holder === 'node' ? headPlaces(pooled.map((p) => p.head)) : [{ project: c.project, branch: c.branch }]

    const scopes = []
    for (const { project, branch } of places) {
      const w = await followScope({ pin, records, heads: [], logs, project, branch, follow: c.follow })
      const dels = await rawDelegateWalks(w, { records, logs, project, branch, follow: c.follow })
      const delegates = []
      for (const [opener, dWalk] of dels) {
        delegates.push({
          opener,
          valid: dWalk.status === 'valid',
          steps: dWalk.status === 'valid' ? dWalk.steps.map((s) => s.rotation) : [],
        })
      }
      const revokes =
        w.status === 'valid'
          ? [...w.records.entries()].filter(([, rec]) => rec.kind === 'scope-revoke').map(([id]) => id)
          : []
      scopes.push({
        scope: scopeKey(project, branch),
        walkValid: w.status === 'valid',
        chain: w.status === 'valid' ? w.chain : [],
        openers: w.status === 'valid' ? w.segments.map((s) => s.opener) : [],
        revokes,
        delegates,
      })
    }

    holderData = {
      rootSteps: rootSteps.map((s) => s.rotation),
      scopes,
    }

    for (const p of pooled) {
      const authorized = signers === undefined ? [] : signers.owners.filter((o) => p.head.signers.includes(o))
      const sigItems = []
      for (const item of p.signatures) {
        let line
        try {
          line = keyLine(item.key)
        } catch {
          continue
        }
        if (line !== item.key) continue
        const sigValid = await checkSigCrypto(item, line, p.bytes)
        const log = logs.get(item.person)
        let keyStatus
        if (log === undefined) {
          keyStatus = 'missingLog'
        } else {
          const newest = log.entries.at(-1)
          keyStatus = newest !== undefined && newest.entry.devices.includes(line) ? 'activeInLog' : 'inactiveInLog'
        }
        sigItems.push({ person: item.person, key: line, sigValid, keyStatus })
      }
      pooledHeadsData.push({
        id: p.id,
        rootTop: p.head.rootTop,
        scopes: p.head.scopes.map((s) => ({
          scope: scopeKey(s.project, s.branch),
          tip: s.tip,
          delegateTop: s.delegateTop,
        })),
        expires: Date.parse(p.head.expires),
        live: headLive(p.head, now),
        authorized,
        signatures: sigItems,
      })
    }
  }

  // Extract checkpoint grant state for Lean's `checkCheckpointRoot` whenever the case has a
  // structurally valid checkpoint and a valid scope walk.
  let checkpointData = null
  const cp = c.checkpoint
  if (isCheckpointShape(cp) && c.check.code !== 'D-ROLE' && c.check.code !== 'D-PLACE') {
    const walk = await followScope({
      pin,
      records,
      heads: rawHeadFiles,
      logs,
      project: c.project,
      branch: c.branch,
      follow: c.follow,
    })
    if (walk.status === 'valid') {
      const rootTop = walk.rootSteps.length
      const scopeRecords = []
      for (const [id, rec] of walk.records) {
        if (rec.rootVersion <= rootTop) {
          const step = walk.rootSteps[rec.rootVersion - 1]
          const { count, missing } = await scopeApproval(id, rec, step.policy.owners, logs)
          scopeRecords.push({
            id,
            rootVersion: rec.rootVersion,
            approvals: count,
            missingOwners: missing.length,
            threshold: step.policy.threshold,
          })
        } else {
          scopeRecords.push({
            id,
            rootVersion: rec.rootVersion,
            approvals: 0,
            missingOwners: 0,
            threshold: 0,
          })
        }
      }
      const heldSet = new Set(walk.recordIds)
      heldSet.add(await recordId('stmt1', fromHex(c.release.record)))
      for (const h of c.held) heldSet.add(await recordId('stmt1', fromHex(h)))
      checkpointData = {
        grantId: cp.segment,
        reader: {
          rootTop,
          segmentOpeners: walk.segments.map((s) => s.opener),
          scopeRecords,
          heldBytes: [...heldSet],
        },
        expected: expectedCheckpointOutcome(c.check),
      }
    }
  }

  outCases.push({
    name: c.name,
    holderKind: c.holder ?? 'reader',
    hasPin: pin !== null,
    rawHeadsCount: c.heads.length,
    heldRaw,
    headThreshold,
    holder: holderData,
    pooledHeads: pooledHeadsData,
    expectedKept,
    checkpoint: checkpointData,
  })
}

process.stdout.write(JSON.stringify({ version: vectors.version, cases: outCases }))
