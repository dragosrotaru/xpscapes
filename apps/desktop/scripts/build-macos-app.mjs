#!/usr/bin/env node
/**
 * Zero-dependency macOS `.app` bundle assembler for the Unified XP Scapes Native Desktop Shell.
 *
 * Packages the compiled Tauri v2 release binary (`xpscapes-desktop`), brand icon (`icon.icns`),
 * and `Info.plist` into a double-clickable macOS application bundle at:
 *   apps/desktop/src-tauri/target/release/bundle/macos/XP Scapes.app
 *
 * Usage:
 *   node apps/desktop/scripts/build-macos-app.mjs
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

const SCRIPTS_DIR = import.meta.dirname
const DESKTOP_DIR = resolve(SCRIPTS_DIR, '..')
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri')
const TAURI_CONF_PATH = join(TAURI_DIR, 'tauri.conf.json')
const ENTITLEMENTS_PATH = join(TAURI_DIR, 'entitlements.plist')
const ICON_ICNS_PATH = join(TAURI_DIR, 'icons', 'icon.icns')
const RELEASE_DIR = join(TAURI_DIR, 'target', 'release')
const BINARY_NAME = 'xpscapes-desktop'
const RELEASE_BINARY_PATH = join(RELEASE_DIR, BINARY_NAME)
const APP_BUNDLE_NAME = 'XP Scapes.app'
const BUNDLE_OUT_DIR = join(RELEASE_DIR, 'bundle', 'macos')
const APP_BUNDLE_DIR = join(BUNDLE_OUT_DIR, APP_BUNDLE_NAME)

const MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC (32-bit BE)
  0xcefaedfe, // MH_CIGAM (32-bit LE)
  0xfeedfacf, // MH_MAGIC_64 (64-bit BE)
  0xcffaedfe, // MH_CIGAM_64 (64-bit LE)
  0xcafebabe, // FAT_MAGIC (universal BE)
  0xbebafeca, // FAT_CIGAM (universal LE)
])

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function assertMachOBinary(filePath) {
  const buf = readFileSync(filePath)
  if (buf.length < 4) {
    throw new Error(`Compiled binary is truncated (${buf.length} bytes): ${filePath}`)
  }
  const magic = buf.readUInt32BE(0)
  if (!MACHO_MAGICS.has(magic)) {
    throw new Error(`Expected Mach-O executable at ${filePath}, got magic 0x${magic.toString(16).padStart(8, '0')}.`)
  }
  return buf.length
}

function buildInfoPlist({ productName, identifier, version, minSystemVersion }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>English</string>
  <key>CFBundleDisplayName</key>
  <string>${xmlEscape(productName)}</string>
  <key>CFBundleExecutable</key>
  <string>${xmlEscape(BINARY_NAME)}</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>${xmlEscape(identifier)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${xmlEscape(productName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${xmlEscape(version)}</string>
  <key>CFBundleVersion</key>
  <string>${xmlEscape(version)}</string>
  <key>CSResourcesFileMapped</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>${xmlEscape(minSystemVersion)}</string>
  <key>LSRequiresCarbon</key>
  <false/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>XP Scapes uses audio input for live audio-reactive Scapes and Studio controls.</string>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
</dict>
</plist>
`
}

function adHocSignBundle(appDir) {
  if (process.platform !== 'darwin') {
    return { signed: false, reason: 'non-macOS host' }
  }
  const probe = spawnSync('which', ['codesign'], { encoding: 'utf8' })
  if (probe.status !== 0) {
    return { signed: false, reason: 'codesign not found' }
  }
  const args = ['--force', '--deep', '--sign', '-']
  if (existsSync(ENTITLEMENTS_PATH)) {
    args.push('--entitlements', ENTITLEMENTS_PATH)
  }
  args.push(appDir)

  const signed = spawnSync('codesign', args, { encoding: 'utf8' })
  if (signed.status === 0) {
    return { signed: true, entitlements: existsSync(ENTITLEMENTS_PATH) }
  }
  // Retry plain ad-hoc signature without entitlements if the host rejects entitlement signing.
  const fallback = spawnSync('codesign', ['--force', '--deep', '--sign', '-', appDir], {
    encoding: 'utf8',
  })
  if (fallback.status === 0) {
    return { signed: true, entitlements: false }
  }
  const errText = (fallback.stderr || signed.stderr || 'unknown codesign error').trim()
  throw new Error(`Ad-hoc codesign failed: ${errText}`)
}

function main() {
  if (!existsSync(TAURI_CONF_PATH)) {
    throw new Error(`Missing tauri.conf.json at ${TAURI_CONF_PATH}`)
  }
  if (!existsSync(RELEASE_BINARY_PATH)) {
    throw new Error(
      `Missing compiled release binary at ${RELEASE_BINARY_PATH}. Run: cargo build --release --manifest-path apps/desktop/src-tauri/Cargo.toml`,
    )
  }
  if (!existsSync(ICON_ICNS_PATH)) {
    throw new Error(`Missing macOS icon at ${ICON_ICNS_PATH}`)
  }

  const conf = JSON.parse(readFileSync(TAURI_CONF_PATH, 'utf8'))
  const productName = conf.productName || 'XP Scapes'
  const identifier = conf.identifier || 'com.xpscapes.desktop'
  const version = conf.version || '0.1.0'
  const minSystemVersion = conf?.bundle?.macOS?.minimumSystemVersion || '13.0'

  const contentsDir = join(APP_BUNDLE_DIR, 'Contents')
  const macOsDir = join(contentsDir, 'MacOS')
  const resourcesDir = join(contentsDir, 'Resources')

  rmSync(APP_BUNDLE_DIR, { recursive: true, force: true })
  mkdirSync(macOsDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })

  const destBinaryPath = join(macOsDir, BINARY_NAME)
  copyFileSync(RELEASE_BINARY_PATH, destBinaryPath)
  chmodSync(destBinaryPath, 0o755)

  copyFileSync(ICON_ICNS_PATH, join(resourcesDir, 'icon.icns'))

  // Optionally include staged daemon resources or bundled Node sidecar if present.
  const stagedResources = join(TAURI_DIR, 'resources')
  if (existsSync(stagedResources) && statSync(stagedResources).isDirectory()) {
    cpSync(stagedResources, join(resourcesDir, 'resources'), { recursive: true })
  }
  const stagedNode = join(TAURI_DIR, 'binaries', 'xpscapes-node')
  if (existsSync(stagedNode) && statSync(stagedNode).isFile()) {
    const destNode = join(macOsDir, 'xpscapes-node')
    copyFileSync(stagedNode, destNode)
    chmodSync(destNode, 0o755)
  }

  const plistXml = buildInfoPlist({ productName, identifier, version, minSystemVersion })
  writeFileSync(join(contentsDir, 'Info.plist'), plistXml, 'utf8')
  writeFileSync(join(contentsDir, 'PkgInfo'), 'APPL????', 'ascii')

  const binaryBytes = process.platform === 'darwin' ? assertMachOBinary(destBinaryPath) : statSync(destBinaryPath).size
  const signResult = adHocSignBundle(APP_BUNDLE_DIR)

  process.stdout.write(`Built macOS bundle: ${APP_BUNDLE_DIR}\n`)
  process.stdout.write(`Executable:         ${destBinaryPath} (${binaryBytes} bytes)\n`)
  process.stdout.write(`Identifier:         ${identifier} (v${version})\n`)
  process.stdout.write(
    `Code signing:       ${signResult.signed ? `ad-hoc signed${signResult.entitlements ? ' (with entitlements)' : ''}` : `skipped (${signResult.reason})`}\n`,
  )
}

try {
  main()
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
