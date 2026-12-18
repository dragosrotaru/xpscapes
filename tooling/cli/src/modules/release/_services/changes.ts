import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  LIVE_FOLDER,
  MAX_BYTES,
  MAX_PROOF,
  decodeRecord,
  fileRole,
  openLive,
  recordId,
  unpack,
  type EditRecord,
  type Release,
} from '../../../deps.ts'
import type { Bytes } from '../../shared/_domain/bytes.ts'
import { readJson, readLimited } from '../../shared/_services/files.ts'
import {
  changeLines,
  compareFiles,
  entryOf,
  markChanges,
  sinceRelease,
  unlistedLines,
  type Base,
  type Change,
} from '../_domain/changes.ts'
import { proofFromJson } from '../_schemas/proof.ts'
import { PACKED } from './source.ts'

type Vars = Readonly<Record<string, string | undefined>>

/** The release that the person accepted last: the fields of the checkpoint that this module reads. */
export type Accepted = { id: string; sequence: number; manifest: string }

/** The store keeps no text of a file over 1 MiB or of a trimmed text over 64 KiB. */
const MAX_ENTRY_FILE = 1024 * 1024
const MAX_ENTRY_TEXT = 64 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })

/** `sha256:` and the hex SHA-256 of bytes, or of a text as UTF-8. The store hashes a text the same way. */
export function sha256(data: Uint8Array | string): string {
  return 'sha256:' + createHash('sha256').update(data).digest('hex')
}

/** The hash that the store gives the text of an entry file, or undefined when the store cannot hold it. */
function entryHash(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength > MAX_ENTRY_FILE) return undefined
  let text: string
  try {
    text = utf8.decode(bytes).trim()
  } catch {
    return undefined
  }
  // The empty text is a text: the history holds it for an entry file with only white space.
  return text.length <= MAX_ENTRY_TEXT ? sha256(text) : undefined
}

/** The hash of each file of a package, and the hash of the text of each entry. Unpack checks the digest. */
export async function packageFiles(
  data: Bytes,
  manifest: string,
): Promise<{ hashes: Map<string, string>; texts: Map<string, string | undefined> }> {
  const { files } = await unpack(data, manifest)
  const hashes = new Map<string, string>()
  const texts = new Map<string, string | undefined>()
  for (const [path, bytes] of files) {
    hashes.set(path, sha256(bytes))
    if (entryOf(path) !== undefined) texts.set(path, entryHash(bytes))
  }
  return { hashes, texts }
}

/** The plain files of `releases/` that end with a suffix. A link in the place of the folder gives none. */
function releaseFiles(root: string, suffix: string): string[] {
  const folder = join(root, 'releases')
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return []
  return readdirSync(folder, { withFileTypes: true })
    .filter((item) => item.isFile() && item.name.endsWith(suffix))
    .map((item) => item.name)
    .toSorted()
}

/** The files of the package in `releases/` whose manifest is the accepted one. The digest checks each byte. */
async function fromPackage(root: string, manifest: string): Promise<Found | undefined> {
  const short = '-' + manifest.slice('sha256:'.length, 'sha256:'.length + 12) + '.scape'
  const names = releaseFiles(root, '.scape')
  // The usual name first. A package that was renamed is still found, only later.
  const ordered = [...names.filter((name) => name.endsWith(short)), ...names.filter((name) => !name.endsWith(short))]
  for (const name of ordered) {
    try {
      const data = readLimited(join(root, 'releases', name), MAX_BYTES, 'package')
      const { hashes } = await packageFiles(data, manifest)
      return { files: hashes, from: 'package', where: 'releases/' + name }
    } catch {
      // Another package, or a damaged one: try the next.
    }
  }
  return undefined
}

/** The commit that a proof in `releases/` names for the accepted release. The ID of the record proves it is that release. */
async function acceptedCommit(root: string, accepted: Accepted): Promise<Release['commit'] | undefined> {
  for (const name of releaseFiles(root, '.proof.json')) {
    try {
      const proof = proofFromJson(readJson(join(root, 'releases', name), MAX_PROOF, 'proof'))
      if ((await recordId('stmt1', proof.bytes)) !== accepted.id) continue
      const release = decodeRecord(proof.bytes) as unknown as Release
      if (release.manifest !== accepted.manifest) continue
      const { algorithm, id } = release.commit
      if ((algorithm === 'sha1' && /^[0-9a-f]{40}$/.test(id)) || (algorithm === 'sha256' && /^[0-9a-f]{64}$/.test(id)))
        return release.commit
    } catch {
      // A proof that cannot be read names no commit.
    }
  }
  return undefined
}

function environment(vars: Vars): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(vars)) if (value !== undefined) out[name] = value
  return out
}

/** Runs Git and gives its output as bytes. Nothing here starts a shell. Output over the limit is a failure. */
function gitBytes(root: string, vars: Vars, args: readonly string[], input = ''): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    // A replace ref would show another object in the place of the old commit.
    const child = spawn('git', ['--no-replace-objects', '-C', root, ...args], {
      env: environment(vars),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let size = 0
    let over = false
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > MAX_BYTES + 16 * 1024 * 1024) {
        over = true
        child.kill()
      } else chunks.push(chunk)
    })
    child.once('error', () => resolve(undefined))
    child.once('close', (code) => resolve(code === 0 && !over ? Buffer.concat(chunks) : undefined))
    child.stdin.on('error', () => undefined)
    child.stdin.end(input)
  })
}

/** A path of a Scape folder that a package can hold. */
function packable(path: string): boolean {
  try {
    return ['header', 'entry', 'media', 'statement'].includes(fileRole(path))
  } catch {
    return false
  }
}

/**
 * The packed files at a commit: each plain file under the packed paths, read with Git and hashed with SHA-256.
 * Each file of the repository can be changed by another program, and a release made with --allow-dirty holds
 * files that its commit does not hold. So the files count only when their manifest is the accepted manifest.
 */
async function fromGit(
  root: string,
  vars: Vars,
  commit: Release['commit'],
  manifest: string,
): Promise<Found | undefined> {
  const kind = await gitBytes(root, vars, ['cat-file', '-t', commit.id])
  if (kind?.toString('utf8').trim() !== 'commit') return undefined
  const tree = await gitBytes(root, vars, ['ls-tree', '-r', '-z', commit.id, '--', ...PACKED])
  if (!tree) return undefined
  const blobs: Array<{ path: string; id: string }> = []
  for (const row of tree.toString('utf8').split('\0')) {
    const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/s.exec(row)
    if (match && packable(match[3]!)) blobs.push({ path: match[3]!, id: match[2]! })
  }
  const files = new Map<string, string>()
  const records: Array<[string, string, number]> = []
  if (blobs.length) {
    const out = await gitBytes(root, vars, ['cat-file', '--batch'], blobs.map((blob) => blob.id + '\n').join(''))
    if (!out) return undefined
    let at = 0
    for (const blob of blobs) {
      const end = out.indexOf(0x0a, at)
      if (end < 0) return undefined
      const head = /^([0-9a-f]+) blob (\d+)$/.exec(out.subarray(at, end).toString('utf8'))
      if (!head || head[1] !== blob.id) return undefined
      const size = Number(head[2])
      if (end + 1 + size > out.byteLength) return undefined
      const hash = sha256(out.subarray(end + 1, end + 1 + size))
      files.set(blob.path, hash)
      records.push([blob.path, hash, size])
      at = end + 1 + size + 1
    }
  }
  // The manifest of a package: its sorted paths, with the SHA-256 and the size of each file, as JSON.
  const sorted = records.toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  if (sha256(JSON.stringify(sorted)) !== manifest) return undefined
  return { files, from: 'git', where: `${commit.algorithm}:${commit.id}` }
}

type Found = { files: Map<string, string>; from: 'package' | 'git'; where: string }

/**
 * The files of the accepted release, from the first place that has them: (1) its package in `releases/`,
 * (2) the Git commit that its proof in `releases/` names, when the files of that commit have the accepted
 * manifest. Undefined when neither is on this computer.
 */
export async function acceptedFiles(root: string, vars: Vars, accepted: Accepted): Promise<Found | undefined> {
  const found = await fromPackage(root, accepted.manifest)
  if (found) return found
  const commit = await acceptedCommit(root, accepted)
  return commit && fromGit(root, vars, commit, accepted.manifest)
}

/** Each record of the history of the live folder. A missing or damaged history gives fewer records, never a fault. */
export function readHistory(root: string): EditRecord[] {
  try {
    return openLive({ live: join(root, LIVE_FOLDER), content: join(root, 'content') }).records()
  } catch {
    return []
  }
}

/** Adds the mark of a signed release to the history. Gives the reason of a failure, or undefined. */
export function markRelease(root: string, id: string, manifest: string): string | undefined {
  try {
    openLive({ live: join(root, LIVE_FOLDER), content: join(root, 'content') }).markRelease(id, manifest, {
      via: 'tool',
      by: null,
    })
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export type ChangeList = {
  /** null when the old files are not on this computer. */
  changes: Change[] | null
  /** The lines for the person. Each text from a file name or the history went through `plain`. */
  lines: string[]
}

/** The changes of a package since the release that the person accepted, with the marks of the history. */
export async function listChanges(input: {
  root: string
  vars: Vars
  accepted: Accepted | undefined
  data: Bytes
  manifest: string
}): Promise<ChangeList> {
  const { root, accepted } = input
  const now = await packageFiles(input.data, input.manifest)
  let base: Base = { kind: 'first' }
  let old: Map<string, string> | undefined
  if (accepted) {
    const found = await acceptedFiles(root, input.vars, accepted)
    if (!found) return { changes: null, lines: unlistedLines(accepted.sequence, [...now.hashes.keys()]) }
    old = found.files
    base = {
      kind: 'release',
      sequence: accepted.sequence,
      manifest: accepted.manifest,
      from: found.from,
      where: found.where,
    }
  }
  const records = sinceRelease(readHistory(root), accepted?.manifest)
  const changes = markChanges(compareFiles(old, now.hashes), records, now.texts, sha256)
  return { changes, lines: changeLines(base, changes) }
}
