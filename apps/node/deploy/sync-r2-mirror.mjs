#!/usr/bin/env node
// Zero-dependency static read-only mirror manifest builder & Cloudflare R2 / S3 sync helper.
// Scans ONLY public static subtrees of a node /data directory (mirrors/, releases/, expressions/, vault/),
// strictly refusing symlinks, path traversals, /keys, node-key.pem, roots.json, .env, and private Git internals.
//
// Usage:
//   node apps/node/deploy/sync-r2-mirror.mjs --data /path/to/data --manifest ./mirror-manifest.json
//   node apps/node/deploy/sync-r2-mirror.mjs --data /path/to/data --bucket xpscapes-mirror --execute

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const MIRROR_MANIFEST_PROTOCOL = 'xpscapes-r2-mirror-manifest@1'
export const PUBLIC_MIRROR_DIRS = Object.freeze(['mirrors', 'releases', 'expressions', 'vault'])
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
export const SHORT_CACHE_CONTROL = 'public, max-age=20'
export const TRUST_CACHE_CONTROL = 'public, max-age=60'

const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const PREFIX_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const REPO_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
const HEX64_RE = /^[0-9a-f]{64}$/

const DUMB_HTTP_MIRROR_RE =
  /^mirrors\/[a-z0-9][a-z0-9._-]*\.git\/(?:HEAD|info\/refs|objects\/(?:info\/packs|[0-9a-f]{2}\/[0-9a-f]{38}(?:[0-9a-f]{24})?|pack\/pack-[0-9a-f]{40}(?:[0-9a-f]{24})?\.(?:pack|idx)))$/
const MIRROR_IMMUTABLE_OBJECT_RE =
  /^mirrors\/[a-z0-9][a-z0-9._-]*\.git\/objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}(?:[0-9a-f]{24})?|pack\/pack-[0-9a-f]{40}(?:[0-9a-f]{24})?\.(?:pack|idx))$/

const RELEASE_SCAPE_RE = /^releases\/([a-z0-9][a-z0-9._-]*)\/([0-9a-f]{64})\.scape$/
const RELEASE_PROOF_RE = /^releases\/([a-z0-9][a-z0-9._-]*)\/([0-9a-f]{64})\.proof\.json$/
const RELEASE_TRUST_RE = /^releases\/([a-z0-9][a-z0-9._-]*)\/([0-9a-f]{64})\.trust\.json$/
const EXPRESSION_RE = /^expressions\/[0-9a-f]{64}\.json$/
const VAULT_RE = /^vault\/(?:cipher1|env1)\/[0-9a-f]{64}\.bin$/

// Bare git mirror metadata directories/files created by `git clone --mirror` that must NEVER be exported.
const PRIVATE_GIT_SKIP_RE =
  /^mirrors\/[a-z0-9][a-z0-9._-]*\.git\/(?:config|description|packed-refs|FETCH_HEAD|ORIG_HEAD|info\/exclude|hooks(?:\/.*)?|refs(?:\/.*)?|logs(?:\/.*)?|branches(?:\/.*)?)$/

function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function assertSafePosixRelative(relPosix) {
  if (typeof relPosix !== 'string' || !relPosix.length) {
    throw new Error('Relative mirror path must be non-empty.')
  }
  if (relPosix.startsWith('/') || relPosix.includes('\\') || relPosix.includes('\0')) {
    throw new Error(`Refused unsafe mirror path: "${relPosix}".`)
  }
  for (const part of relPosix.split('/')) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`Refused path traversal in mirror path: "${relPosix}".`)
    }
  }
}

function assertNotForbiddenSensitivePath(relPosix, segmentName) {
  const lower = segmentName.toLowerCase()
  if (
    lower === '.env' ||
    lower.startsWith('.env.') ||
    lower === 'node-key.pem' ||
    lower === 'roots.json' ||
    lower === 'keys' ||
    lower === 'xpscapes-owners' ||
    lower === 'xpscapes-signers' ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.pins.json')
  ) {
    throw new Error(`Refused forbidden sensitive path inside public mirror subtree: "${relPosix}".`)
  }
}

/**
 * Returns the Cache-Control header matching `apps/node/deploy/README.md`:
 * - `public, max-age=31536000, immutable` for content-addressed `scapes/`, `proofs/`, `vault/`, and `mirrors/` objects.
 * - `public, max-age=20` for mutable `expressions/`, `catalog`, and mutable Git mirror refs (`HEAD`, `info/refs`, `objects/info/packs`).
 * - `public, max-age=60` for `releases/<repo>/<hex>.trust.json` preview trust files.
 */
export function cacheControlForPath(relPosix) {
  assertSafePosixRelative(relPosix)
  if (
    relPosix.startsWith('expressions/') ||
    relPosix === 'catalog' ||
    relPosix === 'catalog.json' ||
    relPosix.endsWith('/catalog.json')
  ) {
    return SHORT_CACHE_CONTROL
  }
  if (RELEASE_TRUST_RE.test(relPosix)) {
    return TRUST_CACHE_CONTROL
  }
  if (
    RELEASE_SCAPE_RE.test(relPosix) ||
    RELEASE_PROOF_RE.test(relPosix) ||
    relPosix.startsWith('scapes/') ||
    relPosix.startsWith('proofs/') ||
    VAULT_RE.test(relPosix) ||
    relPosix.startsWith('vault/') ||
    MIRROR_IMMUTABLE_OBJECT_RE.test(relPosix)
  ) {
    return IMMUTABLE_CACHE_CONTROL
  }
  if (DUMB_HTTP_MIRROR_RE.test(relPosix)) {
    // Mutable dumb-HTTP index files (HEAD, info/refs, objects/info/packs) stay short-lived so clones see new pushes.
    return SHORT_CACHE_CONTROL
  }
  throw new Error(`No public cache policy for non-mirror path: "${relPosix}".`)
}

export function contentTypeForPath(relPosix) {
  assertSafePosixRelative(relPosix)
  if (relPosix.endsWith('.json')) return 'application/json; charset=utf-8'
  if (relPosix.endsWith('/HEAD') || relPosix.endsWith('/info/refs') || relPosix.endsWith('/objects/info/packs')) {
    return 'text/plain; charset=utf-8'
  }
  return 'application/octet-stream'
}

function isAllowedPublicFile(relPosix) {
  if (relPosix.startsWith('mirrors/')) {
    if (DUMB_HTTP_MIRROR_RE.test(relPosix)) return true
    if (PRIVATE_GIT_SKIP_RE.test(relPosix)) return false
    return false
  }
  if (relPosix.startsWith('releases/')) {
    const scape = RELEASE_SCAPE_RE.exec(relPosix)
    if (scape && REPO_NAME_RE.test(scape[1]) && HEX64_RE.test(scape[2])) return true
    const proof = RELEASE_PROOF_RE.exec(relPosix)
    if (proof && REPO_NAME_RE.test(proof[1]) && HEX64_RE.test(proof[2])) return true
    const trust = RELEASE_TRUST_RE.exec(relPosix)
    if (trust && REPO_NAME_RE.test(trust[1]) && HEX64_RE.test(trust[2])) return true
    return false
  }
  if (relPosix.startsWith('expressions/')) {
    return EXPRESSION_RE.test(relPosix)
  }
  if (relPosix.startsWith('vault/')) {
    return VAULT_RE.test(relPosix)
  }
  return false
}

/**
 * Scans ONLY public read-only static subtrees (`mirrors/`, `releases/`, `expressions/`, `vault/`)
 * inside `dataDir`, refusing symlinks, path traversals, and forbidden sensitive files, and returns
 * a deterministic SHA-256 `mirror-manifest.json` object.
 */
export function buildMirrorManifest(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('dataDir is required.')
  }
  const absRoot = resolve(dataDir)
  const rootStat = lstatSync(absRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`dataDir (${absRoot}) must be a plain directory (symlinks are refused).`)
  }
  const realRoot = realpathSync(absRoot)

  const collected = []

  const walk = (currentDir) => {
    const names = readdirSync(currentDir).toSorted(compareUtf8)
    for (const name of names) {
      const fullPath = join(currentDir, name)
      const relPosix = relative(absRoot, fullPath).split(sep).join('/')
      assertSafePosixRelative(relPosix)
      assertNotForbiddenSensitivePath(relPosix, name)

      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink inside public mirror subtree: "${relPosix}".`)
      }
      const realFull = realpathSync(fullPath)
      if (!realFull.startsWith(`${realRoot}${sep}`)) {
        throw new Error(`Refused path escaping dataDir: "${relPosix}".`)
      }

      if (st.isDirectory()) {
        walk(fullPath)
      } else if (st.isFile()) {
        if (!isAllowedPublicFile(relPosix)) continue
        const bytes = readFileSync(fullPath)
        const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
        collected.push({
          path: relPosix,
          bytes: bytes.byteLength,
          sha256,
          contentType: contentTypeForPath(relPosix),
          cacheControl: cacheControlForPath(relPosix),
        })
      } else {
        throw new Error(`Refused special file inside public mirror subtree: "${relPosix}".`)
      }
    }
  }

  for (const sub of PUBLIC_MIRROR_DIRS) {
    const subPath = join(absRoot, sub)
    let st
    try {
      st = lstatSync(subPath)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') continue
      throw error
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink at public mirror root: "${sub}".`)
    }
    if (!st.isDirectory()) {
      throw new Error(`Expected directory at public mirror root: "${sub}".`)
    }
    const realSub = realpathSync(subPath)
    if (!realSub.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`Refused public mirror root escaping dataDir: "${sub}".`)
    }
    walk(subPath)
  }

  collected.sort((a, b) => compareUtf8(a.path, b.path))
  const totalBytes = collected.reduce((sum, entry) => sum + entry.bytes, 0)
  const manifestSha256 = `sha256:${createHash('sha256').update(JSON.stringify(collected), 'utf8').digest('hex')}`

  return {
    v: 1,
    protocol: MIRROR_MANIFEST_PROTOCOL,
    fileCount: collected.length,
    totalBytes,
    manifestSha256,
    files: collected,
  }
}

export function normalizeObjectPrefix(prefix = '') {
  if (!prefix) return ''
  const trimmed = String(prefix).replace(/^\/+|\/+$/g, '')
  if (!trimmed) return ''
  assertSafePosixRelative(trimmed)
  for (const seg of trimmed.split('/')) {
    if (!PREFIX_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid prefix segment "${seg}". Expected [A-Za-z0-9][A-Za-z0-9._-]{0,127}.`)
    }
  }
  return `${trimmed}/`
}

export function validateBucketName(bucket) {
  if (typeof bucket !== 'string' || !BUCKET_RE.test(bucket)) {
    throw new Error(`Invalid R2/S3 bucket name "${String(bucket)}". Expected 3-63 lower-case letters, digits, or "-".`)
  }
  return bucket
}

function defaultExecRunner(command, args) {
  execFileSync(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  })
}

/**
 * Generates a deterministic mirror manifest and upload plan.
 * Defaults to dry-run (`execute: false`). When `execute: true`, uploads each verified static file
 * via `wrangler r2 object put` or `rclone copyto` without printing credentials or environment variables.
 */
export function syncMirrorToR2({
  dataDir,
  bucket = '',
  prefix = '',
  execute = false,
  tool = 'wrangler',
  remote = 'r2',
  manifestOut,
  execRunner = defaultExecRunner,
}) {
  if (tool !== 'wrangler' && tool !== 'rclone') {
    throw new Error(`Unsupported sync tool "${String(tool)}". Expected "wrangler" or "rclone".`)
  }
  if (tool === 'rclone' && !REMOTE_RE.test(remote)) {
    throw new Error(`Invalid rclone remote name "${String(remote)}".`)
  }
  if (execute) {
    validateBucketName(bucket)
  } else if (bucket) {
    validateBucketName(bucket)
  }

  const absData = resolve(dataDir)
  const cleanPrefix = normalizeObjectPrefix(prefix)
  const manifest = buildMirrorManifest(absData)

  let manifestPath = null
  if (manifestOut) {
    manifestPath = resolve(manifestOut)
    let existing = null
    try {
      existing = lstatSync(manifestPath)
    } catch (error) {
      if (!(error && typeof error === 'object' && error.code === 'ENOENT')) {
        throw error
      }
    }
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new Error(`Refused to write --manifest to symlink target: ${manifestPath}`)
      }
      if (!existing.isFile()) {
        throw new Error(`Refused to write --manifest to non-file target: ${manifestPath}`)
      }
    }
    mkdirSync(dirname(manifestPath), { recursive: true })
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  }

  const plan = manifest.files.map((entry) => {
    const key = `${cleanPrefix}${entry.path}`
    const sourcePath = resolve(absData, ...entry.path.split('/'))
    const command =
      tool === 'wrangler'
        ? {
            bin: 'wrangler',
            args: [
              'r2',
              'object',
              'put',
              `${bucket || '<bucket>'}/${key}`,
              '--file',
              sourcePath,
              '--content-type',
              entry.contentType,
              '--cache-control',
              entry.cacheControl,
              '--remote',
            ],
          }
        : {
            bin: 'rclone',
            args: [
              'copyto',
              sourcePath,
              `${remote}:${bucket || '<bucket>'}/${key}`,
              '--header-upload',
              `Cache-Control: ${entry.cacheControl}`,
              '--header-upload',
              `Content-Type: ${entry.contentType}`,
            ],
          }
    return { ...entry, key, sourcePath, command }
  })

  if (!execute) {
    return {
      mode: 'dry-run',
      tool,
      bucket: bucket || null,
      prefix: cleanPrefix,
      manifestPath,
      manifest,
      plan,
      uploaded: 0,
    }
  }

  for (const item of plan) {
    execRunner(item.command.bin, item.command.args)
  }

  return {
    mode: 'execute',
    tool,
    bucket,
    prefix: cleanPrefix,
    manifestPath,
    manifest,
    plan,
    uploaded: plan.length,
  }
}

const USAGE = `Usage:
  node apps/node/deploy/sync-r2-mirror.mjs --data <node-data-dir> [--manifest <mirror-manifest.json>] [--bucket <name>] [--prefix <prefix>] [--tool wrangler|rclone] [--remote <rclone-remote>] [--dry-run | --execute]

Defaults to --dry-run (builds manifest and prints upload plan without modifying any remote bucket).
`

export function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      data: { type: 'string' },
      manifest: { type: 'string' },
      bucket: { type: 'string' },
      prefix: { type: 'string' },
      tool: { type: 'string' },
      remote: { type: 'string' },
      'dry-run': { type: 'boolean' },
      execute: { type: 'boolean' },
    },
  })

  if (values.help) {
    process.stdout.write(USAGE)
    return 0
  }
  if (!values.data) {
    process.stderr.write(`--data <node-data-dir> is required.\n\n${USAGE}`)
    return 2
  }
  if (values['dry-run'] && values.execute) {
    process.stderr.write('Specify either --dry-run or --execute, not both.\n')
    return 2
  }

  const execute = Boolean(values.execute)
  if (execute && !values.bucket) {
    process.stderr.write('--execute requires --bucket <name>.\n')
    return 2
  }

  const result = syncMirrorToR2({
    dataDir: values.data,
    bucket: values.bucket ?? '',
    prefix: values.prefix ?? '',
    execute,
    tool: values.tool ?? 'wrangler',
    remote: values.remote ?? 'r2',
    manifestOut: values.manifest,
  })

  process.stdout.write(
    `R2 static mirror (${result.mode}, tool=${result.tool}): ${result.manifest.fileCount} files, ${result.manifest.totalBytes} bytes, manifest=${result.manifest.manifestSha256}\n`,
  )
  if (result.manifestPath) {
    process.stdout.write(`  manifest written: ${result.manifestPath}\n`)
  }
  if (result.mode === 'dry-run') {
    for (const item of result.plan) {
      process.stdout.write(`  [plan] ${item.key} (${item.bytes} B, ${item.cacheControl})\n`)
    }
  } else {
    process.stdout.write(`  uploaded: ${result.uploaded} objects to bucket ${result.bucket}\n`)
  }
  return 0
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    const code = runCli()
    if (code !== 0) process.exit(code)
  } catch (error) {
    process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
