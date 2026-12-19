#!/usr/bin/env node
/**
 * Zero-dependency preflight validator and release manifest generator for XP SCAPES Vault
 * desktop installers (macOS `.dmg`, Windows `.exe`/`.msi`, Linux packages).
 *
 * Usage:
 *   node apps/vault/desktop/scripts/package-desktop.mjs --preflight [--strict] [--json]
 *   node apps/vault/desktop/scripts/package-desktop.mjs --manifest <artifactPath> \
 *     --url <httpsUrl> --target <triple> --version <semver> [--out <jsonPath>]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const SCRIPTS_DIR = import.meta.dirname
export const DEFAULT_DESKTOP_DIR = resolve(SCRIPTS_DIR, '..')
export const DEFAULT_TAURI_DIR = join(DEFAULT_DESKTOP_DIR, 'src-tauri')
export const DEFAULT_ICONS_DIR = join(DEFAULT_TAURI_DIR, 'icons')

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SHA256_RE = /^[0-9a-f]{64}$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/
const TARGET_TRIPLE_RE = /^[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_-]+$/
const ALLOWED_ARTIFACT_RE = /^[a-zA-Z0-9._+-]+\.(?:dmg|msi|exe|pkg|app\.tar\.gz|AppImage|deb|rpm)$/i

export const REQUIRED_PNG_ICONS = Object.freeze([
  { name: '32x32.png', width: 32, height: 32 },
  { name: '128x128.png', width: 128, height: 128 },
  { name: '128x128@2x.png', width: 256, height: 256 },
  { name: 'icon.png', width: 512, height: 512 },
])

export const REQUIRED_ICO_SIZES = Object.freeze([32, 128, 256])

export const REQUIRED_ICNS_ENTRIES = Object.freeze([
  { type: 'ic07', width: 128, height: 128 },
  { type: 'ic08', width: 256, height: 256 },
  { type: 'ic09', width: 512, height: 512 },
])

export const SIGNING_ENV_KEYS = Object.freeze([
  'APPLE_SIGNING_IDENTITY',
  'APPLE_ID',
  'APPLE_PASSWORD',
  'APPLE_TEAM_ID',
  'APPLE_API_KEY',
  'APPLE_API_ISSUER',
  'WINDOWS_CERTIFICATE_THUMBPRINT',
  'WINDOWS_SIGNING_COMMAND',
  'TAURI_SIGNING_PRIVATE_KEY',
  'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
])

const FORBIDDEN_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.debugger',
  'com.apple.security.cs.allow-dyld-environment-variables',
  'com.apple.security.get-task-allow',
  'com.apple.security.temporary-exception.files.absolute-path.read-write',
  'com.apple.security.files.all',
])

/** Maps a Node platform and CPU architecture to a Tauri v2 target triple. */
export function detectTargetTriple(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin'
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin'
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-gnu'
  if (platform === 'linux' && arch === 'arm64') return 'aarch64-unknown-linux-gnu'
  if (platform === 'win32' && arch === 'x64') return 'x86_64-pc-windows-msvc'
  if (platform === 'win32' && arch === 'arm64') return 'aarch64-pc-windows-msvc'
  throw new Error(`Unsupported host platform/arch for Tauri target triple: ${String(platform)}/${String(arch)}`)
}

function readPngDimensions(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, error: 'Invalid PNG magic header.' }
  }
  const ihdrLen = buf.readUInt32BE(8)
  const chunkType = buf.subarray(12, 16).toString('ascii')
  if (ihdrLen !== 13 || chunkType !== 'IHDR') {
    return { ok: false, error: 'Missing or invalid PNG IHDR chunk.' }
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { ok: true, width, height }
}

function inspectIcoBuffer(buf) {
  if (buf.length < 6) return { ok: false, error: 'ICO file truncated.' }
  const reserved = buf.readUInt16LE(0)
  const type = buf.readUInt16LE(2)
  const count = buf.readUInt16LE(4)
  if (reserved !== 0 || type !== 1) {
    return { ok: false, error: 'Invalid ICO magic header (expected 00 00 01 00).' }
  }
  if (count === 0 || buf.length < 6 + count * 16) {
    return { ok: false, error: 'Invalid ICO directory entry count.' }
  }
  const sizes = []
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16
    const width = buf[entryOffset] === 0 ? 256 : buf[entryOffset]
    const height = buf[entryOffset + 1] === 0 ? 256 : buf[entryOffset + 1]
    const byteCount = buf.readUInt32LE(entryOffset + 8)
    const imgOffset = buf.readUInt32LE(entryOffset + 12)
    if (imgOffset + byteCount > buf.length) {
      return { ok: false, error: `ICO entry ${i} exceeds file bounds.` }
    }
    const payload = buf.subarray(imgOffset, imgOffset + byteCount)
    const pngInfo = readPngDimensions(payload)
    if (!pngInfo.ok) {
      return { ok: false, error: `ICO entry ${i} is not a valid PNG: ${pngInfo.error}` }
    }
    if (pngInfo.width !== width || pngInfo.height !== height) {
      return {
        ok: false,
        error: `ICO entry ${i} dimensions ${width}x${height} do not match embedded PNG ${pngInfo.width}x${pngInfo.height}.`,
      }
    }
    sizes.push(width)
  }
  for (const requiredSize of REQUIRED_ICO_SIZES) {
    if (!sizes.includes(requiredSize)) {
      return { ok: false, error: `ICO missing required ${requiredSize}x${requiredSize} resolution.` }
    }
  }
  return { ok: true, entries: sizes }
}

function inspectIcnsBuffer(buf) {
  if (buf.length < 8 || buf.subarray(0, 4).toString('ascii') !== 'icns') {
    return { ok: false, error: 'Invalid ICNS magic header (expected "icns").' }
  }
  const declaredLen = buf.readUInt32BE(4)
  if (declaredLen !== buf.length) {
    return { ok: false, error: `ICNS header length ${declaredLen} does not match file size ${buf.length}.` }
  }
  const found = new Map()
  let offset = 8
  while (offset < buf.length) {
    if (offset + 8 > buf.length) {
      return { ok: false, error: 'Truncated ICNS icon element header.' }
    }
    const type = buf.subarray(offset, offset + 4).toString('ascii')
    const chunkLen = buf.readUInt32BE(offset + 4)
    if (chunkLen < 8 || offset + chunkLen > buf.length) {
      return { ok: false, error: `Invalid ICNS chunk length for ${type}.` }
    }
    const payload = buf.subarray(offset + 8, offset + chunkLen)
    found.set(type, payload)
    offset += chunkLen
  }
  const entries = []
  for (const req of REQUIRED_ICNS_ENTRIES) {
    const payload = found.get(req.type)
    if (!payload) {
      return { ok: false, error: `ICNS missing required ${req.type} (${req.width}x${req.height}) chunk.` }
    }
    const pngInfo = readPngDimensions(payload)
    if (!pngInfo.ok) {
      return { ok: false, error: `ICNS chunk ${req.type} is not a valid PNG: ${pngInfo.error}` }
    }
    if (pngInfo.width !== req.width || pngInfo.height !== req.height) {
      return {
        ok: false,
        error: `ICNS chunk ${req.type} dimensions ${pngInfo.width}x${pngInfo.height} do not match expected ${req.width}x${req.height}.`,
      }
    }
    entries.push({ type: req.type, width: pngInfo.width, height: pngInfo.height })
  }
  return { ok: true, entries }
}

/** Verifies all 6 Tauri v2 PNG, ICO, and ICNS icon assets in `iconsDir`. */
export function verifyIconFiles(iconsDir = DEFAULT_ICONS_DIR) {
  const dir = resolve(iconsDir)
  const files = []
  const errors = []

  for (const spec of REQUIRED_PNG_ICONS) {
    const filePath = join(dir, spec.name)
    if (!existsSync(filePath)) {
      const error = `Missing icon file: ${spec.name}`
      errors.push(error)
      files.push({ name: spec.name, ok: false, format: 'png', bytes: 0, error })
      continue
    }
    const buf = readFileSync(filePath)
    const info = readPngDimensions(buf)
    if (!info.ok) {
      const error = `${spec.name}: ${info.error}`
      errors.push(error)
      files.push({ name: spec.name, ok: false, format: 'png', bytes: buf.length, error })
      continue
    }
    if (info.width !== spec.width || info.height !== spec.height) {
      const error = `${spec.name}: expected ${spec.width}x${spec.height}, got ${info.width}x${info.height}.`
      errors.push(error)
      files.push({
        name: spec.name,
        ok: false,
        format: 'png',
        bytes: buf.length,
        width: info.width,
        height: info.height,
        error,
      })
      continue
    }
    files.push({ name: spec.name, ok: true, format: 'png', bytes: buf.length, width: info.width, height: info.height })
  }

  const icoPath = join(dir, 'icon.ico')
  if (!existsSync(icoPath)) {
    const error = 'Missing icon file: icon.ico'
    errors.push(error)
    files.push({ name: 'icon.ico', ok: false, format: 'ico', bytes: 0, error })
  } else {
    const buf = readFileSync(icoPath)
    const info = inspectIcoBuffer(buf)
    if (!info.ok) {
      const error = `icon.ico: ${info.error}`
      errors.push(error)
      files.push({ name: 'icon.ico', ok: false, format: 'ico', bytes: buf.length, error })
    } else {
      files.push({ name: 'icon.ico', ok: true, format: 'ico', bytes: buf.length, entries: info.entries })
    }
  }

  const icnsPath = join(dir, 'icon.icns')
  if (!existsSync(icnsPath)) {
    const error = 'Missing icon file: icon.icns'
    errors.push(error)
    files.push({ name: 'icon.icns', ok: false, format: 'icns', bytes: 0, error })
  } else {
    const buf = readFileSync(icnsPath)
    const info = inspectIcnsBuffer(buf)
    if (!info.ok) {
      const error = `icon.icns: ${info.error}`
      errors.push(error)
      files.push({ name: 'icon.icns', ok: false, format: 'icns', bytes: buf.length, error })
    } else {
      files.push({ name: 'icon.icns', ok: true, format: 'icns', bytes: buf.length, entries: info.entries })
    }
  }

  return { ok: errors.length === 0, iconsDir: dir, files, errors }
}

/**
 * Inspects signing & notarization environment variable presence only (strict booleans).
 * Never stores, returns, or prints secret values.
 */
export function parsePreflightEnv(env = process.env) {
  const present = {}
  for (const key of SIGNING_ENV_KEYS) {
    const raw = env?.[key]
    present[key] = typeof raw === 'string' && raw.trim().length > 0
  }

  const macOSSigningReady = present.APPLE_SIGNING_IDENTITY
  const macOSNotarizationReady =
    (present.APPLE_ID && present.APPLE_PASSWORD && present.APPLE_TEAM_ID) ||
    (present.APPLE_API_KEY && present.APPLE_API_ISSUER)
  const windowsSigningReady = present.WINDOWS_CERTIFICATE_THUMBPRINT || present.WINDOWS_SIGNING_COMMAND
  const updaterSigningReady = present.TAURI_SIGNING_PRIVATE_KEY

  return {
    present,
    summary: {
      macOSSigningReady,
      macOSNotarizationReady,
      windowsSigningReady,
      updaterSigningReady,
    },
  }
}

function hashFileChunkedSync(filePath) {
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(filePath, 'r')
  let totalBytes = 0
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null)
      if (read === 0) break
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read))
      totalBytes += read
    }
  } finally {
    closeSync(fd)
  }
  return { bytes: totalBytes, sha256: hash.digest('hex') }
}

function validateHttpsReleaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Release URL must be a non-empty HTTPS URL.')
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid release URL: "${rawUrl}".`)
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
    throw new Error('Release URL must use https:// with no embedded credentials.')
  }
  return parsed.href
}

/**
 * Computes deterministic release metadata matching `apps/site/src/modules/downloads/`
 * constraints (`https://` URL without credentials, lowercase 64-hex SHA-256, exact bytes).
 * When `outPath` is provided, writes both the JSON manifest and `<file>.sha256`.
 */
export function buildDesktopReleaseManifest({ artifactPath, url, target, version, outPath } = {}) {
  if (typeof artifactPath !== 'string' || !artifactPath.trim()) {
    throw new Error('Provide a non-empty path to a built desktop artifact.')
  }
  const resolvedArtifact = resolve(artifactPath)
  if (!existsSync(resolvedArtifact) || !lstatSync(resolvedArtifact).isFile()) {
    throw new Error(`Desktop artifact file not found: ${resolvedArtifact}`)
  }

  const file = basename(resolvedArtifact)
  if (!ALLOWED_ARTIFACT_RE.test(file)) {
    throw new Error(
      `Unsupported desktop artifact filename "${file}". Expected a .dmg, .msi, .exe, .pkg, .app.tar.gz, .AppImage, .deb, or .rpm file.`,
    )
  }

  const canonicalUrl = validateHttpsReleaseUrl(url)

  if (typeof target !== 'string' || !TARGET_TRIPLE_RE.test(target.trim())) {
    throw new Error(`Invalid Tauri target triple: "${String(target)}".`)
  }
  const cleanTarget = target.trim()

  if (typeof version !== 'string' || !SEMVER_RE.test(version.trim())) {
    throw new Error(`Invalid release semver version: "${String(version)}".`)
  }
  const cleanVersion = version.trim()

  const { bytes, sha256 } = hashFileChunkedSync(resolvedArtifact)
  if (bytes === 0) {
    throw new Error(`Desktop artifact file is empty: ${file}`)
  }
  if (!SHA256_RE.test(sha256)) {
    throw new Error('Computed SHA-256 digest failed validation.')
  }

  const manifest = {
    name: 'xpscapes-vault-desktop',
    productName: 'XP SCAPES Vault',
    version: cleanVersion,
    target: cleanTarget,
    file,
    url: canonicalUrl,
    bytes,
    sha256,
    siteEnv: {
      XPSCAPES_DESKTOP_URL: canonicalUrl,
      XPSCAPES_DESKTOP_SHA256: sha256,
    },
  }
  const checksumLine = `${sha256}  ${file}\n`

  let jsonPath = null
  let checksumPath = null
  if (typeof outPath === 'string' && outPath.trim()) {
    jsonPath = resolve(outPath.trim())
    const outDir = dirname(jsonPath)
    mkdirSync(outDir, { recursive: true })
    writeFileSync(jsonPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    checksumPath = join(outDir, `${file}.sha256`)
    writeFileSync(checksumPath, checksumLine, 'utf8')
  }

  return { manifest, checksumLine, jsonPath, checksumPath }
}

/** Validates `tauri.conf.json` for schema v2, strict CSP, icons, and platform bundle fields. */
export function verifyTauriConfig(tauriDir = DEFAULT_TAURI_DIR) {
  const confPath = join(resolve(tauriDir), 'tauri.conf.json')
  const errors = []
  if (!existsSync(confPath)) {
    return { ok: false, path: confPath, errors: ['Missing tauri.conf.json'] }
  }
  let conf
  try {
    conf = JSON.parse(readFileSync(confPath, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      path: confPath,
      errors: [`Invalid JSON in tauri.conf.json: ${error instanceof Error ? error.message : String(error)}`],
    }
  }

  if (conf.$schema !== 'https://schema.tauri.app/config/2') {
    errors.push('tauri.conf.json must target Tauri v2 schema (https://schema.tauri.app/config/2).')
  }
  const csp = conf?.app?.security?.csp ?? ''
  if (!csp.includes("connect-src 'self'")) {
    errors.push("tauri.conf.json CSP must enforce connect-src 'self'.")
  }
  if (csp.includes('4191')) {
    errors.push('tauri.conf.json CSP must not allow static port 4191.')
  }
  if (conf?.bundle?.active !== true) {
    errors.push('tauri.conf.json bundle.active must be true.')
  }
  const icons = Array.isArray(conf?.bundle?.icon) ? conf.bundle.icon : []
  const expectedIcons = [
    'icons/32x32.png',
    'icons/128x128.png',
    'icons/128x128@2x.png',
    'icons/icon.png',
    'icons/icon.icns',
    'icons/icon.ico',
  ]
  for (const iconRef of expectedIcons) {
    if (!icons.includes(iconRef)) {
      errors.push(`tauri.conf.json bundle.icon missing "${iconRef}".`)
    } else if (!existsSync(join(resolve(tauriDir), iconRef))) {
      errors.push(`tauri.conf.json bundle.icon points to missing file "${iconRef}".`)
    }
  }
  if (conf?.bundle?.macOS?.entitlements !== 'entitlements.plist') {
    errors.push('tauri.conf.json bundle.macOS.entitlements must be "entitlements.plist".')
  }
  if (conf?.bundle?.macOS?.hardenedRuntime !== true) {
    errors.push('tauri.conf.json bundle.macOS.hardenedRuntime must be true.')
  }
  if (!conf?.bundle?.macOS?.minimumSystemVersion) {
    errors.push('tauri.conf.json bundle.macOS.minimumSystemVersion must be set.')
  }
  if (conf?.bundle?.windows?.webviewInstallMode?.type !== 'downloadBootstrapper') {
    errors.push('tauri.conf.json bundle.windows.webviewInstallMode.type must be "downloadBootstrapper".')
  }
  if (!conf?.bundle?.windows?.nsis || !conf?.bundle?.windows?.wix) {
    errors.push('tauri.conf.json bundle.windows must configure both nsis and wix.')
  }

  return { ok: errors.length === 0, path: confPath, version: conf?.version ?? null, errors }
}

/** Validates `entitlements.plist` XML structure and least-privilege hardened-runtime keys. */
export function verifyEntitlementsPlist(tauriDir = DEFAULT_TAURI_DIR) {
  const plistPath = join(resolve(tauriDir), 'entitlements.plist')
  const errors = []
  if (!existsSync(plistPath)) {
    return { ok: false, path: plistPath, keys: [], errors: ['Missing entitlements.plist'] }
  }
  const xml = readFileSync(plistPath, 'utf8')
  if (!xml.includes('<?xml version="1.0"') || !xml.includes('<plist version="1.0">') || !xml.includes('</plist>')) {
    errors.push('entitlements.plist is missing standard XML plist envelope.')
  }
  if (!xml.includes('<dict>') || !xml.includes('</dict>')) {
    errors.push('entitlements.plist is missing root <dict> block.')
  }
  const strippedComments = xml.replace(/<!--[\s\S]*?-->/g, '')
  const keys = [...strippedComments.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1].trim())
  const required = [
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.network.client',
  ]
  for (const key of required) {
    if (!keys.includes(key)) {
      errors.push(`entitlements.plist missing required entitlement: ${key}`)
    }
  }
  for (const key of keys) {
    if (key.includes('*') || FORBIDDEN_ENTITLEMENTS.includes(key)) {
      errors.push(`entitlements.plist contains overly broad entitlement: ${key}`)
    }
  }
  return { ok: errors.length === 0, path: plistPath, keys, errors }
}

/**
 * Verifies `resources/daemon-manifest.json` + `resources/vault-daemon.mjs` SHA-256
 * when the daemon bundle has been built; reports `status: 'not-built'` otherwise.
 */
export function verifyDaemonResources(tauriDir = DEFAULT_TAURI_DIR) {
  const dir = resolve(tauriDir)
  const manifestPath = join(dir, 'resources', 'daemon-manifest.json')
  const daemonPath = join(dir, 'resources', 'vault-daemon.mjs')

  if (!existsSync(manifestPath)) {
    if (existsSync(daemonPath)) {
      return {
        ok: false,
        status: 'corrupt',
        errors: ['resources/vault-daemon.mjs exists without resources/daemon-manifest.json.'],
      }
    }
    return { ok: true, status: 'not-built', errors: [] }
  }

  const errors = []
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      status: 'corrupt',
      errors: [`Invalid JSON in daemon-manifest.json: ${error instanceof Error ? error.message : String(error)}`],
    }
  }

  if (!existsSync(daemonPath)) {
    errors.push('Missing resources/vault-daemon.mjs referenced by daemon-manifest.json.')
  } else {
    const { sha256 } = hashFileChunkedSync(daemonPath)
    if (typeof manifest.daemonSha256 !== 'string' || !SHA256_RE.test(manifest.daemonSha256)) {
      errors.push('daemon-manifest.json has invalid daemonSha256.')
    } else if (sha256 !== manifest.daemonSha256) {
      errors.push('resources/vault-daemon.mjs SHA-256 does not match daemon-manifest.json.')
    }
  }

  if (typeof manifest.nodeSha256 === 'string' && typeof manifest.targetTriple === 'string') {
    const ext = manifest.targetTriple.includes('windows') ? '.exe' : ''
    const nodeBinPath = join(dir, 'binaries', `xpscapes-node-${manifest.targetTriple}${ext}`)
    if (!existsSync(nodeBinPath)) {
      errors.push(`Missing staged Node sidecar binary: binaries/xpscapes-node-${manifest.targetTriple}${ext}`)
    } else {
      const { sha256 } = hashFileChunkedSync(nodeBinPath)
      if (sha256 !== manifest.nodeSha256) {
        errors.push('Staged Node sidecar SHA-256 does not match daemon-manifest.json.')
      }
    }
  }

  return {
    ok: errors.length === 0,
    status: errors.length === 0 ? 'verified' : 'corrupt',
    targetTriple: manifest.targetTriple ?? null,
    errors,
  }
}

function probeCommand(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (res.error || res.status !== 0) {
    return { ok: false, output: '' }
  }
  const firstLine = (res.stdout || res.stderr || '').trim().split('\n')[0] ?? ''
  return { ok: true, output: firstLine.trim() }
}

/** Runs complete desktop packaging preflight diagnostics without printing secret values. */
export function runPreflight({ tauriDir = DEFAULT_TAURI_DIR, env = process.env } = {}) {
  const resolvedTauriDir = resolve(tauriDir)
  const nodeVersion = process.versions.node
  const nodeMajor = Number(nodeVersion.split('.')[0])
  const nodeOk = Number.isSafeInteger(nodeMajor) && nodeMajor >= 24

  const rustc = probeCommand('rustc', ['--version'])
  const cargo = probeCommand('cargo', ['--version'])
  const cargoTauri = cargo.ok ? probeCommand('cargo', ['tauri', '--version']) : { ok: false, output: '' }

  const config = verifyTauriConfig(resolvedTauriDir)
  const icons = verifyIconFiles(join(resolvedTauriDir, 'icons'))
  const entitlements = verifyEntitlementsPlist(resolvedTauriDir)
  const daemon = verifyDaemonResources(resolvedTauriDir)
  const signingEnv = parsePreflightEnv(env)

  let hostTarget = null
  try {
    hostTarget = detectTargetTriple()
  } catch {
    hostTarget = null
  }

  const staticOk = nodeOk && config.ok && icons.ok && entitlements.ok && daemon.ok
  const readyToBundle = staticOk && rustc.ok && cargo.ok && cargoTauri.ok && daemon.status === 'verified'

  return {
    ok: staticOk,
    readyToBundle,
    hostTarget,
    node: { ok: nodeOk, version: nodeVersion, requiredMajor: 24 },
    toolchain: { rustc, cargo, cargoTauri },
    config,
    icons,
    entitlements,
    daemon,
    signingEnv,
  }
}

function statusMark(ok) {
  return ok ? '[PASS]' : '[FAIL]'
}

function advisoryMark(ok) {
  return ok ? '[PASS]' : '[WARN]'
}

function formatPreflightReport(report) {
  const lines = []

  lines.push('XP SCAPES Vault Desktop Packaging Preflight')
  lines.push(`Host target: ${report.hostTarget ?? 'unsupported'}`)
  lines.push(`${statusMark(report.node.ok)} Node.js >= 24 (${report.node.version})`)
  lines.push(`${advisoryMark(report.toolchain.rustc.ok)} rustc (${report.toolchain.rustc.output || 'not found'})`)
  lines.push(`${advisoryMark(report.toolchain.cargo.ok)} cargo (${report.toolchain.cargo.output || 'not found'})`)
  lines.push(
    `${advisoryMark(report.toolchain.cargoTauri.ok)} cargo tauri (${report.toolchain.cargoTauri.output || 'not installed — run: cargo install tauri-cli --version "^2"'})`,
  )
  lines.push(
    `${statusMark(report.config.ok)} tauri.conf.json${report.config.ok ? ` (v${report.config.version ?? 'unknown'})` : `: ${report.config.errors.join('; ')}`}`,
  )
  lines.push(
    `${statusMark(report.icons.ok)} icons (${report.icons.files.filter((f) => f.ok).length}/${report.icons.files.length} verified)${report.icons.ok ? '' : `: ${report.icons.errors.join('; ')}`}`,
  )
  lines.push(
    `${statusMark(report.entitlements.ok)} entitlements.plist (${report.entitlements.keys.length} hardened keys)${report.entitlements.ok ? '' : `: ${report.entitlements.errors.join('; ')}`}`,
  )

  if (report.daemon.status === 'verified') {
    lines.push(`[PASS] daemon resources (SHA-256 verified for ${report.daemon.targetTriple ?? 'unknown'})`)
  } else if (report.daemon.status === 'not-built') {
    lines.push('[INFO] daemon resources (not built yet — run: pnpm --dir apps/vault build:daemon)')
  } else {
    lines.push(`[FAIL] daemon resources: ${report.daemon.errors.join('; ')}`)
  }

  lines.push('Signing & notarization environment presence (booleans only, values never read/printed):')
  for (const key of SIGNING_ENV_KEYS) {
    lines.push(`  ${key}: ${report.signingEnv.present[key] ? 'present' : 'missing'}`)
  }
  lines.push(
    `Readiness: static=${report.ok ? 'ok' : 'failed'}, bundle=${report.readyToBundle ? 'ready' : 'pending-toolchain-or-daemon'}, macOS-sign=${report.signingEnv.summary.macOSSigningReady}, macOS-notarize=${report.signingEnv.summary.macOSNotarizationReady}, windows-sign=${report.signingEnv.summary.windowsSigningReady}`,
  )
  return lines.join('\n')
}

const USAGE = `Usage:
  node apps/vault/desktop/scripts/package-desktop.mjs --preflight [--strict] [--json]
  node apps/vault/desktop/scripts/package-desktop.mjs --manifest <artifactPath> --url <httpsUrl> --target <triple> --version <semver> [--out <jsonPath>]`

function runCli() {
  const { values } = parseArgs({
    options: {
      preflight: { type: 'boolean' },
      strict: { type: 'boolean' },
      json: { type: 'boolean' },
      manifest: { type: 'string' },
      url: { type: 'string' },
      target: { type: 'string' },
      version: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
    strict: true,
  })

  if (values.help || (!values.preflight && !values.manifest)) {
    process.stdout.write(`${USAGE}\n`)
    if (!values.help) process.exitCode = 1
    return
  }

  if (values.preflight) {
    const report = runPreflight()
    if (values.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      process.stdout.write(`${formatPreflightReport(report)}\n`)
    }
    const passed = values.strict ? report.readyToBundle : report.ok
    if (!passed) process.exitCode = 1
    return
  }

  const artifactPath = resolve(values.manifest)
  const defaultOutPath = `${artifactPath}.release.json`
  const result = buildDesktopReleaseManifest({
    artifactPath,
    url: values.url,
    target: values.target ?? detectTargetTriple(),
    version: values.version,
    outPath: values.out ? resolve(values.out) : defaultOutPath,
  })
  process.stdout.write(`manifest: ${result.jsonPath}\n`)
  process.stdout.write(`checksum: ${result.checksumPath}\n`)
  process.stdout.write(`sha256:   ${result.manifest.sha256} (${result.manifest.bytes} bytes)\n`)
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  try {
    runCli()
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${msg.replace(/\s*\n\s*/g, ' ').trim()}\n`)
    process.exitCode = 1
  }
}
