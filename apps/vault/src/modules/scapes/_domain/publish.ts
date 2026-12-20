import { encodeRecord, type Value } from '@xpscapes/protocol/record'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { VaultHttpError } from '../../../lib/security.ts'

export const NODE_PROTOCOL = 'xpscapes-node@1'
export const REPO_CREATE_NAMESPACE = 'xpscapes-repo-create@1'
export const REPO_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/
export const GIT_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/
export const STATEMENT_FILE_RE = /^[a-z0-9_-]+\.json$/
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

export type GitObjectFormat = 'sha1' | 'sha256'

export type CommitRef = {
  readonly algorithm: GitObjectFormat
  readonly id: string
}

export type TreeNode = {
  readonly files: Map<string, Uint8Array>
  readonly dirs: Map<string, TreeNode>
}

export function validatePublishRepoName(raw: string): string {
  if (typeof raw !== 'string') {
    throw new VaultHttpError(400, 'Repository name must be a string.')
  }
  const name = raw.trim()
  if (name.endsWith('.git')) {
    throw new VaultHttpError(400, 'Repository name must not include a .git suffix.')
  }
  if (!REPO_NAME_RE.test(name) || name.includes('..')) {
    throw new VaultHttpError(400, 'Repository name must match /^[a-z0-9][a-z0-9._-]{0,62}$/ and must not contain "..".')
  }
  return name
}

export function validatePublishBranchName(raw?: string): string {
  const branch = raw === undefined ? 'main' : raw.trim()
  if (
    !GIT_BRANCH_RE.test(branch) ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('/.')
  ) {
    throw new VaultHttpError(400, 'Invalid Git branch name.')
  }
  return branch
}

export function validatePublishObjectFormat(raw?: unknown): GitObjectFormat | undefined {
  if (raw === undefined) return undefined
  if (raw === 'sha1' || raw === 'sha256') return raw
  throw new VaultHttpError(400, 'Invalid Git objectFormat: expected "sha1" or "sha256".')
}

export function validateBase64Strict(raw: string, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof raw !== 'string' || !raw.length) {
    throw new VaultHttpError(400, 'packageBase64 must be a non-empty base64 string.')
  }
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4
  if (raw.length > maxEncodedLen || raw.length % 4 !== 0 || !BASE64_RE.test(raw)) {
    throw new VaultHttpError(400, 'Invalid or oversized packageBase64 payload.')
  }
  const buf = Buffer.from(raw, 'base64')
  if (buf.byteLength > maxBytes) {
    throw new VaultHttpError(413, `Package exceeds maximum allowed size (${maxBytes} bytes).`)
  }
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

export function toOwnedBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer(input.byteLength)
  const out = new Uint8Array(ab)
  out.set(input)
  return out
}

export function buildGitFileTree(files: ReadonlyMap<string, Uint8Array>): TreeNode {
  const root: TreeNode = { files: new Map(), dirs: new Map() }
  for (const [relPath, bytes] of files) {
    const parts = relPath.split('/')
    if (!parts.length) throw new VaultHttpError(400, `Invalid package path: ${relPath}`)
    let current = root
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (!part || part === '.' || part === '..' || /[\0\r\n\t\\]/.test(part)) {
        throw new VaultHttpError(400, `Invalid path segment in package: ${relPath}`)
      }
      const isLeaf = i === parts.length - 1
      if (isLeaf) {
        if (current.dirs.has(part)) {
          throw new VaultHttpError(400, `Package path collides with directory: ${relPath}`)
        }
        current.files.set(part, bytes)
      } else {
        if (current.files.has(part)) {
          throw new VaultHttpError(400, `Package directory collides with file: ${relPath}`)
        }
        let next = current.dirs.get(part)
        if (!next) {
          next = { files: new Map(), dirs: new Map() }
          current.dirs.set(part, next)
        }
        current = next
      }
    }
  }
  return root
}

/** Encodes a canonical `xpscapes-repo-create@1` record, omitting undefined optional fields. */
export function encodeRepoCreateRecord(input: {
  readonly node: string
  readonly issued: string
  readonly name: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: OwnerPolicy
  readonly objectFormat?: GitObjectFormat
}): Uint8Array {
  const policyValue: Record<string, Value> = {
    id: input.policy.id,
    owners: [...input.policy.owners],
    threshold: input.policy.threshold,
  }
  if (input.policy.version !== undefined) policyValue.version = input.policy.version
  if (input.policy.chain !== undefined) policyValue.chain = input.policy.chain
  if (input.policy.requiredSuites !== undefined) policyValue.requiredSuites = [...input.policy.requiredSuites]
  if (input.policy.requireAttested !== undefined) policyValue.requireAttested = input.policy.requireAttested
  if (input.policy.requireSourceTree !== undefined) policyValue.requireSourceTree = input.policy.requireSourceTree
  if (input.policy.forbidGuardians !== undefined) policyValue.forbidGuardians = input.policy.forbidGuardians
  if (input.policy.headSigners !== undefined) {
    policyValue.headSigners = {
      owners: [...input.policy.headSigners.owners],
      threshold: input.policy.headSigners.threshold,
    }
  }

  return encodeRecord({
    v: 1,
    kind: 'repo-create',
    node: input.node,
    issued: input.issued,
    name: input.name,
    owner: input.owner,
    branch: input.branch,
    project: input.project,
    releaseBranch: input.releaseBranch,
    policy: policyValue,
    ...(input.objectFormat !== undefined ? { objectFormat: input.objectFormat } : {}),
  })
}

/** Resolves a node-returned artifact path or URL and guarantees it stays on the exact pinned node origin. */
export function resolveUrlOnNode(rawPathOrUrl: string, nodeOrigin: string): string {
  if (typeof rawPathOrUrl !== 'string' || !rawPathOrUrl.trim()) {
    throw new VaultHttpError(502, 'Node returned an empty artifact URL.')
  }
  const trimmed = rawPathOrUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed.startsWith('/') && !trimmed.startsWith('//') ? nodeOrigin + trimmed : trimmed)
  } catch {
    throw new VaultHttpError(502, `Node returned a malformed artifact URL: ${sanitizeMessage(trimmed)}`)
  }
  if (parsed.origin !== nodeOrigin || parsed.username || parsed.password || parsed.hash) {
    throw new VaultHttpError(502, `Node returned an off-origin or unsafe artifact URL: ${sanitizeMessage(trimmed)}`)
  }
  return parsed.href
}

export function sanitizeMessage(value: string, maxLen = 300): string {
  const clean = Array.from(value, (ch) => {
    const code = ch.codePointAt(0) ?? 0
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : ch
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > maxLen ? clean.slice(0, maxLen) + '...' : clean
}

export function parseCommitAlgorithm(commitId: string): CommitRef {
  if (/^[0-9a-f]{40}$/.test(commitId)) return { algorithm: 'sha1', id: commitId }
  if (/^[0-9a-f]{64}$/.test(commitId)) return { algorithm: 'sha256', id: commitId }
  throw new VaultHttpError(500, `Unexpected Git commit ID format: ${sanitizeMessage(commitId, 80)}`)
}
