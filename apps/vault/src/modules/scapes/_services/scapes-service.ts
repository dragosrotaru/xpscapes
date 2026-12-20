import { isSelection, matchesSelection, type CatalogSelection } from '@xpscapes/protocol/node/catalog'
import { decodeRecord } from '@xpscapes/protocol/record'
import {
  decodeBootstrapHex,
  loadBootstrap,
  mayKeep,
  noRoleText,
  noRootText,
  readerOf,
  roleNameText,
  roleOf,
  ROOT_BOOTSTRAP,
  usableText,
  type LoadedBootstrap,
  type RootBootstrap,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
} from '@xpscapes/protocol/scope'
import {
  acceptedTrust,
  evidenceToJson,
  MAX_LATER_PROOFS,
  MAX_PROOF,
  mergeOffer,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  officialRegistryTrust,
  openRelease,
  openScoped,
  TRUST_NO_ROOT,
  trustFromJson,
  trustFromRoot,
  trustPolicyText,
  trustRootText,
  trustToJson,
  type ScopeHeld,
  type TrustReading,
} from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
import { readVaultCatalog } from '../../../lib/node-catalog.ts'
import { fetchVaultNodeJson } from '../../../lib/node-fetch.ts'
import { normalizeVaultNodeOrigin, validateRemoteArtifactUrl } from '../../../lib/node-url.ts'
import { ScopeVerificationError, VaultHttpError } from '../../../lib/security.ts'
import { encodeB64 } from '../../../lib/store.ts'
import { httpStatusForScopeCheck } from '../../nodes/_domain/registry.ts'
import { BranchTrustRepo } from '../_repo/branch-trust-repo.ts'
import type { CheckpointsRepo } from '../_repo/checkpoints-repo.ts'
import { ScopeFilesRepo } from '../_repo/scope-files-repo.ts'
import { downloadArtifacts, MAX_LATER_BYTES } from './artifacts.ts'
import { branchTrust, OwnershipProblem } from './branch-trust.ts'
import { readResetTrust, resetPreview } from './checkpoint-reset.ts'
import { readOwnerRecords } from './owner-records.ts'

const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type ScapesServiceOptions = {
  /**
   * Injectable root bootstrap hex strictly for automated tests.
   * Defaults to `ROOT_BOOTSTRAP` from `@xpscapes/protocol/scope` and is never read from any HTTP request.
   */
  readonly rootBootstrapHex?: string | null
}

type RemoteInput = {
  scapeUrl: string
  proofUrl: string
  trustUrl: string
  first?: string
  accept?: boolean
  expected?: CatalogSelection
  laterProofUrls?: readonly string[]
  laterProofs?: readonly string[]
  evidence?: string
  now?: Date
}

type ValidatedRemoteUrls = {
  scapeUrl: string
  proofUrl: string
  trustUrl: string
  validatedLaterUrls?: string[]
  later?: string[]
}

const SAFE_PLAY_FILENAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.scape$/

function sanitizePlayFileStem(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/[-_]+$/g, '')
}

function safePlayFileName(title: string, project: string): string {
  const stem = sanitizePlayFileStem(title) || sanitizePlayFileStem(project) || 'scape'
  const candidate = `${stem}.scape`
  return SAFE_PLAY_FILENAME_RE.test(candidate) ? candidate : 'scape.scape'
}

function refuse(error: unknown, reading?: TrustReading, logsLeftOut?: string[]): never {
  if (error instanceof ScopeVerificationError) throw error
  const message =
    error instanceof Error && !(error instanceof SyntaxError)
      ? error.message
      : 'Cannot read the saved ownership records.'
  // A missing key history can be the reason verification stopped. Keep the warning visible in that case too.
  if (reading && logsLeftOut?.length && (!(error instanceof VaultHttpError) || error.status === 409)) {
    const problem = error instanceof OwnershipProblem ? error : new OwnershipProblem(message, reading)
    problem.review.logsLeftOut = logsLeftOut
    throw problem
  }
  if (error instanceof VaultHttpError) throw error
  throw new VaultHttpError(409, message)
}

function isScopedTrustInput(raw: Record<string, unknown>): boolean {
  const project = typeof raw.project === 'string' ? raw.project : ''
  return readerOf(project) !== 'plain' || (raw.root !== null && raw.root !== undefined)
}

function sameRootRef(a: RootRef, b: RootRef): boolean {
  return a.project === b.project && a.branch === b.branch && a.chain === b.chain
}

function wireHeadsOf(
  heads: readonly { bytes: Uint8Array; signatures: readonly { person: string; key: string; signature: string }[] }[],
) {
  return heads.map((h) => ({
    bytes: encodeB64(h.bytes),
    signatures: h.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
  }))
}

function wireLogsOf(
  logs: readonly (readonly { bytes: Uint8Array; signatures: readonly string[] }[])[],
): { bytes: string; signatures: string[] }[][] {
  return logs.map((entries) =>
    entries.map((entry) => ({
      bytes: encodeB64(entry.bytes),
      signatures: [...entry.signatures],
    })),
  )
}

function throwScopedFailure(
  check: Exclude<ScopeCheck, { status: 'verified' }>,
  project: string,
  branch: string,
  root: RootRef,
  fallbackCheckpoint: ScopeCheckpoint | null,
  evidenceRefused?: string | null,
): never {
  const role = roleOf(project)
  const expiry =
    check.status === 'cannot-verify' && check.expiry !== undefined
      ? check.expiry
      : role !== null &&
          (check.code === 'D-EXPIRED' ||
            check.code === 'D-NO-HEAD' ||
            check.code === 'D-ENDED' ||
            check.code === 'D-USABLE')
        ? { role, project, branch, root, expiredAt: null, checkpoint: fallbackCheckpoint }
        : undefined
  throw new ScopeVerificationError(httpStatusForScopeCheck(check), {
    code: check.code,
    checkStatus: check.status,
    reason: check.reason,
    ...(expiry ? { expiry } : {}),
    ...(check.status === 'cannot-verify' ? { need: check.need } : {}),
    ...(check.status === 'conflict' ? { ids: check.ids } : {}),
    ...('reset' in check && check.reset !== undefined ? { reset: check.reset } : {}),
    ...(evidenceRefused ? { evidenceRefused } : {}),
  })
}

export class ScapesService {
  private readonly checkpoints: CheckpointsRepo
  readonly rootBootstrapHex: string | null

  constructor(checkpoints: CheckpointsRepo, options: ScapesServiceOptions = {}) {
    this.checkpoints = checkpoints
    this.rootBootstrapHex = options.rootBootstrapHex === undefined ? ROOT_BOOTSTRAP : options.rootBootstrapHex
  }

  listCheckpoints() {
    return this.checkpoints.list()
  }

  async browseNodeCatalog(nodeUrl: string): Promise<unknown> {
    return readVaultCatalog(nodeUrl)
  }

  async browseNodeExpressions(nodeUrl: string, repo?: string): Promise<unknown> {
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    const qs = repo ? `?summary=1&repo=${encodeURIComponent(repo)}` : '?summary=1'
    const { data } = await fetchVaultNodeJson(`${clean}/api/v1/expressions${qs}`)
    return data
  }

  /** Export the locally held checkpoint and choices only after checking the ownership path. */
  async exportPortableTrust(options: {
    project: string
    branch: string
    policy: Record<string, unknown>
    logs: unknown[]
    changes?: unknown[]
    root?: unknown
    heads?: unknown
  }) {
    try {
      const state = await branchTrust(this.checkpoints, {
        ...options,
        changes: options.changes ?? [],
        root: options.root === undefined ? null : options.root,
        heads: options.heads === undefined ? [] : options.heads,
      })
      state.validate()
      return JSON.parse(state.reading.trust) as Record<string, unknown>
    } catch (error) {
      refuse(error)
    }
  }

  private validateRemoteInput(input: RemoteInput): ValidatedRemoteUrls {
    if (input.first !== undefined && (typeof input.first !== 'string' || !/^policy1:[0-9a-f]{64}$/.test(input.first)))
      throw new VaultHttpError(400, 'Enter the first policy ID starting with policy1:.')
    if (input.expected !== undefined && !isSelection(input.expected))
      throw new VaultHttpError(400, 'Invalid catalog selection.')
    if (input.accept !== undefined && typeof input.accept !== 'boolean')
      throw new VaultHttpError(400, 'Accept must be true or false.')
    if (input.evidence !== undefined && typeof input.evidence !== 'string')
      throw new VaultHttpError(400, 'evidence must be a JSON string.')
    const scapeUrl = validateRemoteArtifactUrl(input.scapeUrl)
    const proofUrl = validateRemoteArtifactUrl(input.proofUrl)
    const trustUrl = validateRemoteArtifactUrl(input.trustUrl)

    if (input.laterProofUrls !== undefined && input.laterProofs !== undefined) {
      throw new VaultHttpError(400, 'Provide either laterProofUrls or laterProofs, not both.')
    }

    let validatedLaterUrls: string[] | undefined
    if (input.laterProofUrls !== undefined) {
      if (!Array.isArray(input.laterProofUrls)) {
        throw new VaultHttpError(400, 'laterProofUrls must be an array of URLs.')
      }
      if (input.laterProofUrls.length > MAX_LATER_PROOFS) {
        throw new VaultHttpError(400, `laterProofUrls exceeds maximum of ${MAX_LATER_PROOFS} entries.`)
      }
      validatedLaterUrls = input.laterProofUrls.map((raw) => {
        if (typeof raw !== 'string') {
          throw new VaultHttpError(400, 'Every entry in laterProofUrls must be a URL string.')
        }
        return validateRemoteArtifactUrl(raw)
      })
    }

    let later: string[] | undefined
    if (input.laterProofs !== undefined) {
      if (!Array.isArray(input.laterProofs)) {
        throw new VaultHttpError(400, 'laterProofs must be an array of proof JSON strings.')
      }
      if (input.laterProofs.length > MAX_LATER_PROOFS) {
        throw new VaultHttpError(400, `laterProofs exceeds maximum of ${MAX_LATER_PROOFS} entries.`)
      }
      let remaining = MAX_LATER_BYTES
      later = input.laterProofs.map((raw) => {
        if (typeof raw !== 'string' || !raw.length || Buffer.byteLength(raw) > MAX_PROOF) {
          throw new VaultHttpError(400, 'Every entry in laterProofs must be a non-empty proof JSON string.')
        }
        remaining -= Buffer.byteLength(raw)
        if (remaining < 0) throw new VaultHttpError(400, 'Later release proofs exceed 32 MiB in total.')
        return raw
      })
    }

    return { scapeUrl, proofUrl, trustUrl, validatedLaterUrls, later }
  }

  private async preparePlain(input: RemoteInput) {
    const { scapeUrl, proofUrl, trustUrl, validatedLaterUrls, later: inputLater } = this.validateRemoteInput(input)
    let later = inputLater
    const {
      scapeBytes,
      proofText,
      trustRaw,
      later: fetched,
    } = await downloadArtifacts(scapeUrl, proofUrl, trustUrl, validatedLaterUrls)
    if (fetched.length) later = fetched

    try {
      if (input.expected && (trustRaw.project !== input.expected.project || trustRaw.branch !== input.expected.branch))
        throw new VaultHttpError(409, 'The trust file names another project or branch.')
      const node = await readOwnerRecords(trustUrl, input.expected)
      const state = await branchTrust(this.checkpoints, trustRaw, node, input.first)
      return { state, scapeBytes, proofText, later, node }
    } catch (error) {
      refuse(error)
    }
  }

  private async openScopedRemote(
    input: RemoteInput,
    artifacts: {
      scapeBytes: Uint8Array<ArrayBuffer>
      proofText: string
      trustRaw: Record<string, unknown>
      later?: string[]
    },
    accept: boolean,
  ) {
    const { scapeBytes, proofText, trustRaw, later } = artifacts
    const rawProject = typeof trustRaw.project === 'string' ? trustRaw.project : ''
    const rawBranch = typeof trustRaw.branch === 'string' ? trustRaw.branch : ''
    if (input.expected && (rawProject !== input.expected.project || rawBranch !== input.expected.branch)) {
      throw new VaultHttpError(409, 'The trust file names another project or branch.')
    }
    const reader = readerOf(rawProject)
    if (reader === 'plain') {
      throw new ScopeVerificationError(403, {
        code: 'D-ROLE',
        checkStatus: 'invalid',
        reason: noRoleText(rawProject),
      })
    }
    if (reader === 'bad') {
      throw new ScopeVerificationError(403, {
        code: 'D-ROLE',
        checkStatus: 'invalid',
        reason: roleNameText(rawProject),
      })
    }
    if (this.rootBootstrapHex === null) {
      throw new ScopeVerificationError(422, {
        code: 'D-NO-ROOT',
        checkStatus: 'cannot-verify',
        reason: noRootText(rawProject),
        need: [],
      })
    }

    let rawBootBytes: Uint8Array
    let loaded: LoadedBootstrap
    try {
      rawBootBytes = decodeBootstrapHex(this.rootBootstrapHex)
      loaded = await loadBootstrap(rawBootBytes)
    } catch (error) {
      throw new ScopeVerificationError(403, {
        code: 'D-ROOT',
        checkStatus: 'invalid',
        reason: error instanceof Error ? error.message : 'Invalid built-in root bootstrap.',
      })
    }
    const bootstrapRecord = decodeRecord(rawBootBytes) as unknown as RootBootstrap
    const expectedRoot: RootRef = {
      project: loaded.pin.project,
      branch: loaded.pin.branch,
      chain: loaded.pin.first.id,
    }
    if (input.first !== undefined && input.first !== loaded.pin.first.id) {
      throw new VaultHttpError(409, 'The first ownership policy differs from the pinned root.')
    }

    const now = input.now ?? new Date()
    const scopeRepo = new ScopeFilesRepo(this.checkpoints, rawProject, rawBranch)
    const branchRepo = new BranchTrustRepo(this.checkpoints, rawProject, rawBranch)
    const savedRoot = await scopeRepo.readRoot()
    const savedRecords = scopeRepo.readRecords()
    const savedHeads = scopeRepo.readHeads()
    const savedBranch = branchRepo.readState()
    const storedCheckpoint: ScopeCheckpoint | null = savedBranch.checkpoint
      ? {
          id: savedBranch.checkpoint.id,
          sequence: savedBranch.checkpoint.sequence,
          rotation: savedBranch.checkpoint.rotation,
          segment: savedBranch.checkpoint.segment,
        }
      : null

    let savedTrustJson: string | null = null
    if (savedRoot !== null) {
      const logs = savedBranch.logs.length > 0 ? savedBranch.logs : savedRoot.bootstrap.logs.map((entry) => [entry])
      savedTrustJson = JSON.stringify({
        project: rawProject,
        branch: rawBranch,
        policy: savedRoot.loaded.pin.first,
        logs,
        changes: [...savedRecords],
        follow: [...savedBranch.follow],
        root: {
          project: savedRoot.loaded.pin.project,
          branch: savedRoot.loaded.pin.branch,
          chain: savedRoot.loaded.pin.first.id,
        },
        heads: [...savedHeads],
        ...(storedCheckpoint ? { checkpoint: storedCheckpoint } : {}),
      })
    }

    let baseTrustJson: string
    if (rawProject === OFFICIAL_REGISTRY_PROJECT && rawBranch === OFFICIAL_REGISTRY_BRANCH) {
      baseTrustJson = (await officialRegistryTrust(savedTrustJson, this.rootBootstrapHex)).trust
    } else {
      const fresh = await trustFromRoot(this.rootBootstrapHex, rawProject, rawBranch)
      baseTrustJson = fresh
      if (savedTrustJson !== null) {
        try {
          const parsedSaved = await trustFromJson(savedTrustJson)
          if (
            parsedSaved.project === rawProject &&
            parsedSaved.branch === rawBranch &&
            parsedSaved.root !== null &&
            sameRootRef(parsedSaved.root, expectedRoot) &&
            parsedSaved.policy.id === loaded.pin.first.id
          ) {
            baseTrustJson = savedTrustJson
          }
        } catch {
          baseTrustJson = fresh
        }
      }
    }

    // Parse remote trust strictly as untrusted offered material (never importing its checkpoint or follow).
    const remote = await trustFromJson(JSON.stringify({ ...trustRaw, follow: [], checkpoint: undefined }))
    let trustForCheck = baseTrustJson
    let effectiveEvidence = input.evidence

    if (remote.root === null) {
      if (effectiveEvidence === undefined) {
        throw new ScopeVerificationError(403, {
          code: 'D-ROOT',
          checkStatus: 'invalid',
          reason: TRUST_NO_ROOT,
        })
      }
    } else if (!sameRootRef(remote.root, expectedRoot)) {
      if (effectiveEvidence === undefined) {
        throw new ScopeVerificationError(403, {
          code: 'D-ROOT',
          checkStatus: 'invalid',
          reason: trustRootText(remote.root, expectedRoot),
        })
      }
    } else if (remote.policy.id !== loaded.pin.first.id) {
      if (effectiveEvidence === undefined) {
        throw new ScopeVerificationError(403, {
          code: 'D-ROOT',
          checkStatus: 'invalid',
          reason: trustPolicyText(remote.policy.id, loaded.pin.first.id),
        })
      }
    } else if (effectiveEvidence === undefined) {
      effectiveEvidence = evidenceToJson({
        v: 1,
        kind: 'xpscapes-scope-evidence',
        root: expectedRoot,
        project: rawProject,
        branch: rawBranch,
        records: [...remote.changes],
        heads: [...remote.heads],
        logs: remote.logs.map((l) => [...l]),
        later: [],
      })
    } else {
      const base = await trustFromJson(baseTrustJson)
      const mergedRemote = await mergeOffer(
        {
          project: base.project,
          branch: base.branch,
          records: base.changes,
          heads: base.heads,
          logs: base.logs,
          follow: base.follow,
          later: [],
          checkpoint: base.checkpoint ?? null,
        },
        {
          source: 'the release trust file',
          records: remote.changes,
          heads: remote.heads,
          logs: remote.logs,
        },
        loaded.pin,
        now,
      )
      if (mergedRemote.refused === null) {
        trustForCheck = trustToJson({
          project: base.project,
          branch: base.branch,
          policy: base.policy,
          logs: mergedRemote.merged.logs.map((l) => [...l]),
          changes: [...mergedRemote.merged.records],
          follow: [...mergedRemote.merged.follow],
          root: base.root,
          heads: [...mergedRemote.merged.heads],
          ...(base.checkpoint ? { checkpoint: base.checkpoint } : {}),
        })
      }
    }

    const res = await openScoped(scapeBytes, proofText, trustForCheck, {
      now,
      bootstrap: this.rootBootstrapHex,
      ...(input.expected
        ? { pin: input.expected.manifest, expected: { project: input.expected.project, branch: input.expected.branch } }
        : { expected: { project: rawProject, branch: rawBranch } }),
      ...(later?.length ? { later } : {}),
      ...(effectiveEvidence !== undefined ? { evidence: effectiveEvidence } : {}),
    })

    if (res.check.status !== 'verified' || !res.opened) {
      if (res.check.status === 'verified') {
        throw new VaultHttpError(403, 'Incomplete scoped release proof.')
      }
      throwScopedFailure(res.check, rawProject, rawBranch, expectedRoot, storedCheckpoint, res.evidence?.refused)
    }

    const saveNow = input.now ?? new Date()
    if (!mayKeep(res.check, saveNow)) {
      const role = roleOf(rawProject)!
      throw new ScopeVerificationError(422, {
        code: 'D-USABLE',
        checkStatus: 'cannot-verify',
        reason: usableText(res.check.usableUntil!),
        need: [],
        expiry: {
          role,
          project: rawProject,
          branch: rawBranch,
          root: expectedRoot,
          expiredAt: res.check.usableUntil,
          checkpoint: res.check.checkpoint,
        },
      })
    }

    if (input.expected && !matchesSelection(input.expected, res.opened)) {
      throw new VaultHttpError(
        409,
        accept
          ? 'The signed release does not match the catalog selection. The saved checkpoint did not change.'
          : 'The signed release does not match the catalog selection. Refusing to open an unverified package.',
      )
    }

    const baseTrust = await trustFromJson(trustForCheck)
    let held: ScopeHeld = {
      project: baseTrust.project,
      branch: baseTrust.branch,
      records: baseTrust.changes,
      heads: baseTrust.heads,
      logs: baseTrust.logs,
      follow: baseTrust.follow,
      later: [],
      checkpoint: baseTrust.checkpoint ?? null,
    }
    if (effectiveEvidence !== undefined && (res.evidence?.refused ?? null) === null) {
      const offerRes = await mergeOffer(held, effectiveEvidence, loaded.pin, now)
      if (offerRes.refused === null) {
        held = offerRes.merged
      }
    }

    const mergedTrustJson = trustToJson({
      project: rawProject,
      branch: rawBranch,
      policy: loaded.pin.first,
      logs: held.logs.map((l) => [...l]),
      changes: [...held.records],
      follow: [...held.follow],
      root: expectedRoot,
      heads: [...held.heads],
      ...(accept
        ? { checkpoint: res.check.checkpoint }
        : baseTrust.checkpoint
          ? { checkpoint: baseTrust.checkpoint }
          : {}),
    })

    let portableTrust: Record<string, unknown> | undefined
    if (accept) {
      try {
        await acceptedTrust(trustForCheck, res.opened, saveNow)
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Cannot accept scoped checkpoint.'
        if (res.check.usableUntil !== null && reason === usableText(res.check.usableUntil)) {
          throw new ScopeVerificationError(422, {
            code: 'D-USABLE',
            checkStatus: 'cannot-verify',
            reason,
            need: [],
            expiry: {
              role: roleOf(rawProject)!,
              project: rawProject,
              branch: rawBranch,
              root: expectedRoot,
              expiredAt: res.check.usableUntil,
              checkpoint: res.check.checkpoint,
            },
          })
        }
        throw new VaultHttpError(409, reason)
      }

      const commitRoot = await scopeRepo.prepareRoot(bootstrapRecord)
      const commitRecords = scopeRepo.prepareRecords(held.records.map(encodeB64))
      const commitHeads = scopeRepo.prepareHeads(wireHeadsOf(held.heads))
      const commitLogs = branchRepo.prepare('logs', wireLogsOf(held.logs))
      const commitCheckpoint = this.checkpoints.prepareSave(rawProject, rawBranch, {
        project: rawProject,
        branch: rawBranch,
        policy: res.opened.policy.id,
        id: res.check.checkpoint.id,
        sequence: res.check.checkpoint.sequence,
        rotation: res.check.checkpoint.rotation,
        segment: res.check.checkpoint.segment,
        manifest: res.opened.item.id,
        updatedAt: saveNow.toISOString(),
      })

      commitRoot()
      commitRecords()
      commitHeads()
      commitLogs()
      commitCheckpoint()

      portableTrust = JSON.parse(mergedTrustJson) as Record<string, unknown>
    }

    const scapePal = res.opened.item.files.get('scape.pal')
    const title = scapePal ? header(EXACT_UTF8.decode(scapePal)).title : res.opened.project

    return {
      opened: res.opened,
      check: res.check,
      title,
      firstOwners: loaded.pin.first.owners,
      trustJson: mergedTrustJson,
      portableTrust,
    }
  }

  /** A preview never writes. Confirmation recomputes the same signed destination from the start. */
  async reset(input: RemoteInput, confirm?: unknown, review?: unknown) {
    if (
      !input.first ||
      !input.expected ||
      !isSelection(input.expected) ||
      input.accept !== undefined ||
      (confirm !== undefined && confirm !== true) ||
      (confirm === true) !== (typeof review === 'string') ||
      (confirm === undefined && review !== undefined)
    )
      throw new VaultHttpError(400, 'Select a release and its first policy. Review the checkpoint before confirming.')
    const trustUrl = validateRemoteArtifactUrl(input.trustUrl)
    const node = await readOwnerRecords(trustUrl, input.expected)
    if (!node) throw new VaultHttpError(400, 'Choose a release from the node catalog to review a checkpoint.')
    const raw = await readResetTrust(trustUrl, input.expected.project, input.expected.branch)
    try {
      const state = await branchTrust(this.checkpoints, raw, node, input.first)
      const preview = await resetPreview(state.reading, state.checkpoint, trustUrl)
      state.unchanged()
      if (confirm === undefined) return { ...preview, logsLeftOut: node.logsLeftOut, applied: false }
      if (review !== preview.review)
        throw new VaultHttpError(409, 'The checkpoint or ownership records changed. Review the reset again.')
      this.checkpoints.reset(
        preview.from,
        preview.to === null
          ? null
          : { ...preview.to, project: preview.project, branch: preview.branch, updatedAt: new Date().toISOString() },
      )
      return { ...preview, logsLeftOut: node.logsLeftOut, applied: true }
    } catch (error) {
      if (error instanceof VaultHttpError) throw error
      throw new VaultHttpError(
        409,
        'Could not confirm the checkpoint and the ownership records. Check the saved files.',
      )
    }
  }

  async follow(input: RemoteInput, id: string) {
    if (!input.expected || !input.first || !/^stmt1:[0-9a-f]{64}$/.test(id))
      throw new VaultHttpError(400, 'Select a release, its first policy and a competing record.')
    const { state, node } = await this.preparePlain(input)
    try {
      return { ...(await state.choose(id)), logsLeftOut: node?.logsLeftOut ?? [] }
    } catch (error) {
      refuse(error, state.reading, node?.logsLeftOut)
    }
  }

  /** Verification never imports a server's checkpoint or choices. Only explicit acceptance writes the result. */
  async verifyRemoteRelease(input: RemoteInput) {
    const { scapeUrl, proofUrl, trustUrl, validatedLaterUrls, later: inputLater } = this.validateRemoteInput(input)
    let later = inputLater
    const {
      scapeBytes,
      proofText,
      trustRaw,
      later: fetched,
    } = await downloadArtifacts(scapeUrl, proofUrl, trustUrl, validatedLaterUrls)
    if (fetched.length) later = fetched

    if (isScopedTrustInput(trustRaw)) {
      const scoped = await this.openScopedRemote(
        input,
        { scapeBytes, proofText, trustRaw, later },
        Boolean(input.accept),
      )
      const { opened, check, title, firstOwners, portableTrust } = scoped
      return {
        verified: true,
        accepted: Boolean(input.accept),
        title,
        project: opened.project,
        branch: opened.branch,
        first: opened.first,
        firstOwners,
        policy: opened.policy.id,
        rotation: opened.rotation,
        segment: check.checkpoint.segment,
        usableUntil: check.usableUntil,
        owners: opened.policy.owners,
        threshold: opened.policy.threshold,
        changes: [],
        warnings: opened.warnings,
        need: opened.need,
        forked: [],
        changesIgnored: 0,
        logsIgnored: 0,
        nodeForks: [],
        logsLeftOut: [],
        ...(portableTrust ? { portableTrust } : {}),
        releaseId: opened.release.id,
        sequence: opened.release.sequence,
        manifest: opened.item.id,
        commit: opened.release.commit,
        ...(opened.release.policyVersion === undefined ? {} : { policyVersion: opened.release.policyVersion }),
        ...(opened.release.policyRotation === undefined ? {} : { policyRotation: opened.release.policyRotation }),
        ...(opened.release.sourceTree === undefined ? {} : { sourceTree: opened.release.sourceTree }),
        ...(opened.release.resolves === undefined ? {} : { resolves: opened.release.resolves }),
        freshness: opened.release.freshness,
        fileCount: opened.item.files.size,
        ideaCount: opened.ideas.length,
      }
    }

    let state
    let node
    try {
      if (input.expected && (trustRaw.project !== input.expected.project || trustRaw.branch !== input.expected.branch))
        throw new VaultHttpError(409, 'The trust file names another project or branch.')
      node = await readOwnerRecords(trustUrl, input.expected)
      state = await branchTrust(this.checkpoints, trustRaw, node, input.first)
    } catch (error) {
      refuse(error)
    }

    const { reading, follow } = state
    const now = input.now ?? new Date()
    let opened
    try {
      state.validate()
      opened = await openRelease(scapeBytes, proofText, reading.trust, input.expected?.manifest, {
        later,
        chosenHere: follow,
        now,
      })
    } catch (error) {
      refuse(error, reading, node?.logsLeftOut)
    }

    if (input.expected && !matchesSelection(input.expected, opened))
      throw new VaultHttpError(
        409,
        'The signed release does not match the catalog selection. The saved checkpoint did not change.',
      )
    const scapePal = opened.item.files.get('scape.pal')
    const title = scapePal ? header(EXACT_UTF8.decode(scapePal)).title : opened.project

    let portableTrust
    if (input.accept) {
      try {
        portableTrust = await state.accept(opened, input.now ?? new Date())
      } catch (error) {
        refuse(error)
      }
    }

    return {
      verified: true,
      accepted: Boolean(input.accept),
      title,
      project: opened.project,
      branch: opened.branch,
      first: opened.first,
      firstOwners: reading.policy.owners,
      policy: opened.policy.id,
      rotation: opened.rotation,
      segment: null,
      usableUntil: null,
      owners: opened.policy.owners,
      threshold: opened.policy.threshold,
      changes: reading.changes.slice(0, opened.steps.length - 1),
      warnings: opened.warnings,
      need: opened.need,
      forked: reading.forked,
      changesIgnored: reading.changesIgnored,
      logsIgnored: reading.logsIgnored,
      nodeForks: node?.forked ?? [],
      logsLeftOut: node?.logsLeftOut ?? [],
      ...(portableTrust ? { portableTrust } : {}),
      releaseId: opened.release.id,
      sequence: opened.release.sequence,
      manifest: opened.item.id,
      commit: opened.release.commit,
      ...(opened.release.policyVersion === undefined ? {} : { policyVersion: opened.release.policyVersion }),
      ...(opened.release.policyRotation === undefined ? {} : { policyRotation: opened.release.policyRotation }),
      ...(opened.release.sourceTree === undefined ? {} : { sourceTree: opened.release.sourceTree }),
      ...(opened.release.resolves === undefined ? {} : { resolves: opened.release.resolves }),
      freshness: opened.release.freshness,
      fileCount: opened.item.files.size,
      ideaCount: opened.ideas.length,
    }
  }

  /**
   * Downloads and cryptographically verifies a remote release end-to-end without mutating local
   * checkpoints, returning verified package bytes, proof, and trust for isolated sandboxed playback.
   */
  async fetchVerifiedForPlay(input: Omit<RemoteInput, 'accept'>) {
    const { scapeUrl, proofUrl, trustUrl, validatedLaterUrls, later: inputLater } = this.validateRemoteInput(input)
    let later = inputLater
    const {
      scapeBytes,
      proofText,
      trustRaw,
      later: fetched,
    } = await downloadArtifacts(scapeUrl, proofUrl, trustUrl, validatedLaterUrls)
    if (fetched.length) later = fetched

    if (isScopedTrustInput(trustRaw)) {
      const scoped = await this.openScopedRemote(input, { scapeBytes, proofText, trustRaw, later }, false)
      const { opened, check, title, firstOwners, trustJson } = scoped
      return {
        fileName: safePlayFileName(title, opened.project),
        title,
        manifest: opened.item.id,
        packageBase64: encodeB64(scapeBytes),
        proofJson: proofText,
        trustJson,
        ...(later?.length ? { laterProofsJson: later } : {}),
        verification: {
          verified: true as const,
          title,
          project: opened.project,
          branch: opened.branch,
          first: opened.first,
          firstOwners,
          policy: opened.policy.id,
          rotation: opened.rotation,
          segment: check.checkpoint.segment,
          usableUntil: check.usableUntil,
          owners: opened.policy.owners,
          threshold: opened.policy.threshold,
          changes: [],
          warnings: opened.warnings,
          need: opened.need,
          forked: [],
          changesIgnored: 0,
          logsIgnored: 0,
          nodeForks: [],
          logsLeftOut: [],
          releaseId: opened.release.id,
          sequence: opened.release.sequence,
          manifest: opened.item.id,
          commit: opened.release.commit,
          ...(opened.release.policyVersion === undefined ? {} : { policyVersion: opened.release.policyVersion }),
          ...(opened.release.policyRotation === undefined ? {} : { policyRotation: opened.release.policyRotation }),
          ...(opened.release.sourceTree === undefined ? {} : { sourceTree: opened.release.sourceTree }),
          ...(opened.release.resolves === undefined ? {} : { resolves: opened.release.resolves }),
          freshness: opened.release.freshness,
          fileCount: opened.item.files.size,
          ideaCount: opened.ideas.length,
        },
      }
    }

    let state
    let node
    try {
      if (input.expected && (trustRaw.project !== input.expected.project || trustRaw.branch !== input.expected.branch))
        throw new VaultHttpError(409, 'The trust file names another project or branch.')
      node = await readOwnerRecords(trustUrl, input.expected)
      state = await branchTrust(this.checkpoints, trustRaw, node, input.first)
    } catch (error) {
      refuse(error)
    }

    const { reading, follow } = state
    const now = input.now ?? new Date()
    let opened
    try {
      state.validate()
      opened = await openRelease(scapeBytes, proofText, reading.trust, input.expected?.manifest, {
        later,
        chosenHere: follow,
        now,
      })
    } catch (error) {
      refuse(error, reading, node?.logsLeftOut)
    }

    if (input.expected && !matchesSelection(input.expected, opened)) {
      throw new VaultHttpError(
        409,
        'The signed release does not match the catalog selection. Refusing to open an unverified package.',
      )
    }

    const scapePal = opened.item.files.get('scape.pal')
    const title = scapePal ? header(EXACT_UTF8.decode(scapePal)).title : opened.project

    return {
      fileName: safePlayFileName(title, opened.project),
      title,
      manifest: opened.item.id,
      packageBase64: encodeB64(scapeBytes),
      proofJson: proofText,
      trustJson: reading.trust,
      ...(later?.length ? { laterProofsJson: later } : {}),
      verification: {
        verified: true as const,
        title,
        project: opened.project,
        branch: opened.branch,
        first: opened.first,
        firstOwners: reading.policy.owners,
        policy: opened.policy.id,
        rotation: opened.rotation,
        segment: null,
        usableUntil: null,
        owners: opened.policy.owners,
        threshold: opened.policy.threshold,
        changes: reading.changes.slice(0, opened.steps.length - 1),
        warnings: opened.warnings,
        need: opened.need,
        forked: reading.forked,
        changesIgnored: reading.changesIgnored,
        logsIgnored: reading.logsIgnored,
        nodeForks: node?.forked ?? [],
        logsLeftOut: node?.logsLeftOut ?? [],
        releaseId: opened.release.id,
        sequence: opened.release.sequence,
        manifest: opened.item.id,
        commit: opened.release.commit,
        ...(opened.release.policyVersion === undefined ? {} : { policyVersion: opened.release.policyVersion }),
        ...(opened.release.policyRotation === undefined ? {} : { policyRotation: opened.release.policyRotation }),
        ...(opened.release.sourceTree === undefined ? {} : { sourceTree: opened.release.sourceTree }),
        ...(opened.release.resolves === undefined ? {} : { resolves: opened.release.resolves }),
        freshness: opened.release.freshness,
        fileCount: opened.item.files.size,
        ideaCount: opened.ideas.length,
      },
    }
  }
}
