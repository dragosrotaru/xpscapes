import { lstatSync, readFileSync } from 'node:fs'
import { decodeRecord, encodeRecord, type Value } from '@xpscapes/protocol/record'
import { MAX_RELEASE_BYTES, MAX_RELEASE_SIGNATURES, type ReleaseSignature } from '@xpscapes/protocol/release'
import {
  decodeHead,
  folderName,
  loadBootstrap,
  ROOT_FILE_FORM,
  SCOPE_LIMITS,
  type LoadedBootstrap,
  type RootBootstrap,
} from '@xpscapes/protocol/scope'
import { MAX_CHANGE_TEXT, MAX_PROOF, MAX_TRUST_CHANGES } from '@xpscapes/scape-core/proof'
import { VaultHttpError } from '../../../lib/security.ts'
import { safeVaultJoin, writePrivateBytesAtomic } from '../../../lib/store.ts'
import type { CheckpointsRepo, StoredCheckpoint } from './checkpoints-repo.ts'

type ScopeFileName = 'root.json' | 'records.json' | 'heads.json' | 'registry-artifact.json'

const HEAD_KEYS = ['bytes', 'signatures'] as const
const SIG_KEYS = ['person', 'key', 'signature'] as const
const REGISTRY_ARTIFACT_KEYS = ['v', 'releaseBytesBase64', 'proof'] as const
const PROOF_KEYS = ['bytes', 'signatures'] as const
const MAX_PERSON_LEN = 160

/** Spec §10.2 T1: refusal when a branch folder already holds a different pinned root. */
export const ROOT_MISMATCH_MESSAGE = (rp: string, rb: string, chain: string): string =>
  `This place already has a checkpoint under the root ${rp} ${rb} ${chain}. Remove its folder to start again.`

/** Spec §10.2 T2: refusal when a scope storage file has an unknown field or lacks a required one. */
export const BAD_FILE_FIELDS_MESSAGE = (filename: string): string =>
  `The file ${filename} has a field that this program does not know, or lacks one.`

export type WireHeadFile = {
  readonly bytes: string
  readonly signatures: readonly ReleaseSignature[]
}

export type StoredRootFile = {
  readonly bootstrap: RootBootstrap
  readonly bytes: Uint8Array
  readonly loaded: LoadedBootstrap
}

export type WireReleaseProof = {
  readonly bytes: string
  readonly signatures: readonly ReleaseSignature[]
}

export type StoredRegistryArtifact = {
  readonly v: 1
  readonly releaseBytesBase64: string
  readonly proof: WireReleaseProof
}

export type StoredScopeFiles = {
  readonly checkpoint: StoredCheckpoint | null
  readonly root: StoredRootFile | null
  readonly records: readonly string[]
  readonly heads: readonly WireHeadFile[]
  readonly registryArtifact: StoredRegistryArtifact | null
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function safeFolder(id: string): string {
  try {
    return folderName(id)
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid folder ID.')
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasExactKeys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false
  const own = Object.keys(value)
  return own.length === names.length && names.every((name) => Object.hasOwn(value, name))
}

function isRecordValue(value: unknown): value is Value {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return true
  }
  if (Array.isArray(value)) {
    return value.every(isRecordValue)
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (!isRecordValue(value[key])) return false
    }
    return true
  }
  return false
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function decodeCanonicalBase64(input: unknown, maxDecodedBytes: number, errorMessage: string): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'string' || !input.length) {
    throw new VaultHttpError(409, errorMessage)
  }
  if (input.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input)) {
    throw new VaultHttpError(409, errorMessage)
  }
  const estimated = Math.floor((input.length * 3) / 4)
  if (estimated > maxDecodedBytes + 3) {
    throw new VaultHttpError(409, errorMessage)
  }
  const buf = Buffer.from(input, 'base64')
  if (buf.byteLength === 0 || buf.byteLength > maxDecodedBytes || buf.toString('base64') !== input) {
    throw new VaultHttpError(409, errorMessage)
  }
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

function validateRecordEntry(entry: unknown): string {
  if (typeof entry !== 'string' || !entry.length || entry.length > MAX_CHANGE_TEXT) {
    throw new VaultHttpError(409, 'Every entry in records.json must be a canonical base64 record string.')
  }
  decodeCanonicalBase64(
    entry,
    SCOPE_LIMITS.recordBytes,
    'Every entry in records.json must be a canonical base64 record string.',
  )
  return entry
}

function validateWireHead(raw: unknown): WireHeadFile {
  if (!hasExactKeys(raw, HEAD_KEYS)) {
    throw new VaultHttpError(409, 'Each head in heads.json must have exact fields "bytes" and "signatures".')
  }
  const decodedBytes = decodeCanonicalBase64(
    raw.bytes,
    SCOPE_LIMITS.recordBytes,
    'Each head in heads.json must hold canonical base64 bytes.',
  )
  if (!Array.isArray(raw.signatures)) {
    throw new VaultHttpError(409, 'Each head in heads.json must hold a signatures list.')
  }
  const signatures: ReleaseSignature[] = []
  for (const sig of raw.signatures) {
    if (
      !hasExactKeys(sig, SIG_KEYS) ||
      typeof sig.person !== 'string' ||
      typeof sig.key !== 'string' ||
      typeof sig.signature !== 'string'
    ) {
      throw new VaultHttpError(
        409,
        'Each signature in heads.json must have exact string fields "person", "key", and "signature".',
      )
    }
    signatures.push({ person: sig.person, key: sig.key, signature: sig.signature })
  }
  try {
    decodeHead({ bytes: decodedBytes, signatures })
  } catch (error) {
    throw new VaultHttpError(409, error instanceof Error ? error.message : 'Invalid head in heads.json.')
  }
  return { bytes: raw.bytes as string, signatures }
}

function validateReleaseProof(raw: unknown): WireReleaseProof {
  if (!hasExactKeys(raw, PROOF_KEYS)) {
    throw new VaultHttpError(
      409,
      'The proof in registry-artifact.json must have exact fields "bytes" and "signatures".',
    )
  }
  decodeCanonicalBase64(
    raw.bytes,
    MAX_RELEASE_BYTES,
    'The proof.bytes field in registry-artifact.json must be canonical base64 within the release size limit.',
  )
  if (!Array.isArray(raw.signatures) || raw.signatures.length < 1 || raw.signatures.length > MAX_RELEASE_SIGNATURES) {
    throw new VaultHttpError(
      409,
      `The proof.signatures field in registry-artifact.json must hold 1 to ${MAX_RELEASE_SIGNATURES} signatures.`,
    )
  }
  const signatures: ReleaseSignature[] = []
  for (const item of raw.signatures) {
    if (
      !hasExactKeys(item, SIG_KEYS) ||
      typeof item.person !== 'string' ||
      !item.person.length ||
      item.person.length > MAX_PERSON_LEN ||
      typeof item.key !== 'string' ||
      !item.key.length ||
      item.key.length > SCOPE_LIMITS.signatureChars ||
      typeof item.signature !== 'string' ||
      !item.signature.length ||
      item.signature.length > SCOPE_LIMITS.signatureChars
    ) {
      throw new VaultHttpError(409, 'Each proof signature in registry-artifact.json is invalid.')
    }
    signatures.push({ person: item.person, key: item.key, signature: item.signature })
  }
  return { bytes: raw.bytes as string, signatures }
}

function validateRegistryArtifact(raw: unknown): StoredRegistryArtifact {
  if (!hasExactKeys(raw, REGISTRY_ARTIFACT_KEYS)) {
    throw new VaultHttpError(409, BAD_FILE_FIELDS_MESSAGE('registry-artifact.json'))
  }
  if (raw.v !== 1) {
    throw new VaultHttpError(409, 'The file registry-artifact.json must have v equal to 1.')
  }
  decodeCanonicalBase64(
    raw.releaseBytesBase64,
    MAX_PROOF,
    'The releaseBytesBase64 field in registry-artifact.json must be canonical base64.',
  )
  const proof = validateReleaseProof(raw.proof)
  return {
    v: 1,
    releaseBytesBase64: raw.releaseBytesBase64 as string,
    proof,
  }
}

async function parseRootBootstrap(raw: unknown): Promise<StoredRootFile> {
  if (!isPlainObject(raw) || !isRecordValue(raw)) {
    throw new VaultHttpError(409, ROOT_FILE_FORM)
  }
  let bytes: Uint8Array
  try {
    bytes = encodeRecord(raw)
  } catch {
    throw new VaultHttpError(409, ROOT_FILE_FORM)
  }
  let loaded: LoadedBootstrap
  try {
    loaded = await loadBootstrap(bytes)
  } catch (error) {
    throw new VaultHttpError(409, error instanceof Error ? error.message : ROOT_FILE_FORM)
  }
  const bootstrap = decodeRecord(bytes) as unknown as RootBootstrap
  return { bootstrap, bytes, loaded }
}

/**
 * Private atomic persistence for Step 5 scope files in the shared CLI/Vault branch folder:
 * `releases/<folderName(project)>/<folderName(branch)>/{root.json,records.json,heads.json,registry-artifact.json}`.
 */
export class ScopeFilesRepo {
  private readonly checkpoints: CheckpointsRepo
  private readonly project: string
  private readonly branch: string

  constructor(checkpoints: CheckpointsRepo, project: string, branch: string) {
    this.checkpoints = checkpoints
    this.project = project
    this.branch = branch
  }

  private projectDir(): string {
    return safeVaultJoin(this.checkpoints.dir, safeFolder(this.project))
  }

  private branchDir(): string {
    return safeVaultJoin(this.checkpoints.dir, safeFolder(this.project), safeFolder(this.branch))
  }

  private path(filename: ScopeFileName): string {
    return safeVaultJoin(this.checkpoints.dir, safeFolder(this.project), safeFolder(this.branch), filename)
  }

  private assertSafeParents(filename: ScopeFileName): void {
    for (const dir of [this.projectDir(), this.branchDir()]) {
      try {
        const info = lstatSync(dir)
        if (!info.isDirectory()) {
          throw new VaultHttpError(409, `Cannot read the saved ${filename} file for this branch.`)
        }
      } catch (error) {
        if (isEnoent(error)) return
        if (error instanceof VaultHttpError) throw error
        throw new VaultHttpError(409, `Cannot read the saved ${filename} file for this branch.`)
      }
    }
  }

  private assertTargetNotSymlink(filename: ScopeFileName): string {
    this.assertSafeParents(filename)
    const filePath = this.path(filename)
    try {
      const info = lstatSync(filePath)
      if (!info.isFile()) {
        throw new VaultHttpError(409, `Cannot write the ${filename} file for this branch.`)
      }
    } catch (error) {
      if (isEnoent(error)) return filePath
      if (error instanceof VaultHttpError) throw error
      throw new VaultHttpError(409, `Cannot write the ${filename} file for this branch.`)
    }
    return filePath
  }

  private readJsonFile(filename: ScopeFileName): unknown | undefined {
    this.assertSafeParents(filename)
    const filePath = this.path(filename)
    let info
    try {
      info = lstatSync(filePath)
    } catch (error) {
      if (isEnoent(error)) return undefined
      throw new VaultHttpError(409, `Cannot read the saved ${filename} file for this branch.`)
    }
    if (!info.isFile()) {
      throw new VaultHttpError(409, `Cannot read the saved ${filename} file for this branch.`)
    }
    if (info.size > MAX_PROOF) {
      throw new VaultHttpError(409, `The saved ${filename} file exceeds 2 MiB.`)
    }
    let rawBytes: Buffer
    try {
      rawBytes = readFileSync(filePath)
    } catch {
      throw new VaultHttpError(409, `Cannot read the saved ${filename} file for this branch.`)
    }
    if (rawBytes.byteLength > MAX_PROOF) {
      throw new VaultHttpError(409, `The saved ${filename} file exceeds 2 MiB.`)
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
      return JSON.parse(text) as unknown
    } catch {
      throw new VaultHttpError(409, `Cannot read the saved ${filename} file for this branch.`)
    }
  }

  async readRoot(): Promise<StoredRootFile | null> {
    const raw = this.readJsonFile('root.json')
    if (raw === undefined) return null
    return parseRootBootstrap(raw)
  }

  readRecords(): readonly string[] {
    const raw = this.readJsonFile('records.json')
    if (raw === undefined) return []
    if (!hasExactKeys(raw, ['records'])) {
      throw new VaultHttpError(409, BAD_FILE_FIELDS_MESSAGE('records.json'))
    }
    if (!Array.isArray(raw.records)) {
      throw new VaultHttpError(409, 'The saved records.json file must hold a list of records.')
    }
    if (raw.records.length > MAX_TRUST_CHANGES) {
      throw new VaultHttpError(409, `The saved records.json file holds more than ${MAX_TRUST_CHANGES} records.`)
    }
    return raw.records.map(validateRecordEntry)
  }

  readHeads(): readonly WireHeadFile[] {
    const raw = this.readJsonFile('heads.json')
    if (raw === undefined) return []
    if (!hasExactKeys(raw, ['heads'])) {
      throw new VaultHttpError(409, BAD_FILE_FIELDS_MESSAGE('heads.json'))
    }
    if (!Array.isArray(raw.heads)) {
      throw new VaultHttpError(409, 'The saved heads.json file must hold a list of heads.')
    }
    if (raw.heads.length > SCOPE_LIMITS.headsPerRoot) {
      throw new VaultHttpError(409, `The saved heads.json file holds more than ${SCOPE_LIMITS.headsPerRoot} heads.`)
    }
    return raw.heads.map(validateWireHead)
  }

  readRegistryArtifact(): StoredRegistryArtifact | null {
    const raw = this.readJsonFile('registry-artifact.json')
    if (raw === undefined) return null
    return validateRegistryArtifact(raw)
  }

  async readAll(): Promise<StoredScopeFiles> {
    return {
      checkpoint: this.checkpoints.get(this.project, this.branch),
      root: await this.readRoot(),
      records: this.readRecords(),
      heads: this.readHeads(),
      registryArtifact: this.readRegistryArtifact(),
    }
  }

  /** Validates a canonical `RootBootstrap` and checks for root mismatch before returning an atomic commit thunk. */
  async prepareRoot(bootstrap: RootBootstrap): Promise<() => void> {
    const candidate = await parseRootBootstrap(bootstrap)
    const filePath = this.assertTargetNotSymlink('root.json')
    const existing = await this.readRoot()
    if (existing !== null && !bytesEqual(existing.bytes, candidate.bytes)) {
      throw new VaultHttpError(
        409,
        ROOT_MISMATCH_MESSAGE(existing.loaded.pin.project, existing.loaded.pin.branch, existing.loaded.pin.first.id),
      )
    }
    const payload = Buffer.from(JSON.stringify(candidate.bootstrap, null, 2) + '\n', 'utf8')
    if (payload.byteLength > MAX_PROOF) {
      throw new VaultHttpError(409, 'The saved root.json file would exceed 2 MiB.')
    }
    return () => {
      this.assertTargetNotSymlink('root.json')
      writePrivateBytesAtomic(filePath, payload)
    }
  }

  /** Validates `records.json` limits and canonical base64 entries before returning an atomic commit thunk. */
  prepareRecords(records: readonly string[]): () => void {
    if (!Array.isArray(records)) {
      throw new VaultHttpError(409, 'The records list must be an array.')
    }
    if (records.length > MAX_TRUST_CHANGES) {
      throw new VaultHttpError(409, `The saved records.json file would exceed ${MAX_TRUST_CHANGES} records.`)
    }
    const normalized = records.map(validateRecordEntry)
    const payload = Buffer.from(JSON.stringify({ records: normalized }) + '\n', 'utf8')
    if (payload.byteLength > MAX_PROOF) {
      throw new VaultHttpError(409, 'The saved records.json file would exceed 2 MiB.')
    }
    const filePath = this.assertTargetNotSymlink('records.json')
    return () => {
      this.assertTargetNotSymlink('records.json')
      writePrivateBytesAtomic(filePath, payload)
    }
  }

  /** Validates `heads.json` limits and every head via `decodeHead` before returning an atomic commit thunk. */
  prepareHeads(heads: readonly WireHeadFile[]): () => void {
    if (!Array.isArray(heads)) {
      throw new VaultHttpError(409, 'The heads list must be an array.')
    }
    if (heads.length > SCOPE_LIMITS.headsPerRoot) {
      throw new VaultHttpError(409, `The saved heads.json file would exceed ${SCOPE_LIMITS.headsPerRoot} heads.`)
    }
    const normalized = heads.map(validateWireHead)
    const payload = Buffer.from(JSON.stringify({ heads: normalized }) + '\n', 'utf8')
    if (payload.byteLength > MAX_PROOF) {
      throw new VaultHttpError(409, 'The saved heads.json file would exceed 2 MiB.')
    }
    const filePath = this.assertTargetNotSymlink('heads.json')
    return () => {
      this.assertTargetNotSymlink('heads.json')
      writePrivateBytesAtomic(filePath, payload)
    }
  }

  /** Validates `registry-artifact.json` shape and 2 MiB bound before returning an atomic commit thunk. */
  prepareRegistryArtifact(artifact: StoredRegistryArtifact): () => void {
    const normalized = validateRegistryArtifact(artifact)
    const payload = Buffer.from(JSON.stringify(normalized) + '\n', 'utf8')
    if (payload.byteLength > MAX_PROOF) {
      throw new VaultHttpError(409, 'The saved registry-artifact.json file would exceed 2 MiB.')
    }
    const filePath = this.assertTargetNotSymlink('registry-artifact.json')
    return () => {
      this.assertTargetNotSymlink('registry-artifact.json')
      writePrivateBytesAtomic(filePath, payload)
    }
  }
}
