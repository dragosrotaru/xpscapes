import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const VAULT_DIR = resolve(import.meta.dirname, '..')
const DESKTOP_DIR = join(VAULT_DIR, 'desktop')
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri')
const ICONS_DIR = join(TAURI_DIR, 'icons')
const SCRIPTS_DIR = join(DESKTOP_DIR, 'scripts')

type IconFileCheck = {
  readonly name: string
  readonly ok: boolean
  readonly format: 'png' | 'ico' | 'icns'
  readonly bytes: number
  readonly width?: number
  readonly height?: number
  readonly entries?: ReadonlyArray<number | { readonly type: string; readonly width: number; readonly height: number }>
  readonly error?: string
}

type IconVerificationResult = {
  readonly ok: boolean
  readonly iconsDir: string
  readonly files: readonly IconFileCheck[]
  readonly errors: readonly string[]
}

type DesktopReleaseManifest = {
  readonly name: string
  readonly productName: string
  readonly version: string
  readonly target: string
  readonly file: string
  readonly url: string
  readonly bytes: number
  readonly sha256: string
  readonly siteEnv: {
    readonly XPSCAPES_DESKTOP_URL: string
    readonly XPSCAPES_DESKTOP_SHA256: string
  }
}

type DesktopReleaseManifestResult = {
  readonly manifest: DesktopReleaseManifest
  readonly checksumLine: string
  readonly jsonPath: string | null
  readonly checksumPath: string | null
}

type PreflightEnvReport = {
  readonly present: Readonly<Record<string, boolean>>
  readonly summary: {
    readonly macOSSigningReady: boolean
    readonly macOSNotarizationReady: boolean
    readonly windowsSigningReady: boolean
    readonly updaterSigningReady: boolean
  }
}

type DaemonResourceCheck = {
  readonly ok: boolean
  readonly status: 'not-built' | 'verified' | 'corrupt'
  readonly targetTriple?: string | null
  readonly errors: readonly string[]
}

type PackageDesktopModule = {
  readonly SIGNING_ENV_KEYS: readonly string[]
  readonly detectTargetTriple: (platform?: NodeJS.Platform, arch?: string) => string
  readonly verifyIconFiles: (iconsDir?: string) => IconVerificationResult
  readonly buildDesktopReleaseManifest: (options: {
    readonly artifactPath: string
    readonly url: string
    readonly target: string
    readonly version: string
    readonly outPath?: string
  }) => DesktopReleaseManifestResult
  readonly parsePreflightEnv: (env?: Readonly<Record<string, string | undefined>>) => PreflightEnvReport
  readonly verifyTauriConfig: (tauriDir?: string) => { readonly ok: boolean; readonly errors: readonly string[] }
  readonly verifyEntitlementsPlist: (tauriDir?: string) => {
    readonly ok: boolean
    readonly keys: readonly string[]
    readonly errors: readonly string[]
  }
  readonly verifyDaemonResources: (tauriDir?: string) => DaemonResourceCheck
}

type GenerateIconsModule = {
  readonly generateIcons: (outDir?: string) => {
    readonly outDir: string
    readonly files: ReadonlyArray<{ readonly name: string; readonly path: string; readonly bytes: number }>
  }
}

describe('apps/vault desktop brand icons, entitlements, tauri.conf.json, and release packaging', () => {
  let pkg: PackageDesktopModule
  let iconGen: GenerateIconsModule
  let workDir: string

  beforeAll(async () => {
    pkg = (await import(pathToFileURL(join(SCRIPTS_DIR, 'package-desktop.mjs')).href)) as PackageDesktopModule
    iconGen = (await import(pathToFileURL(join(SCRIPTS_DIR, 'generate-icons.mjs')).href)) as GenerateIconsModule
    workDir = mkdtempSync(join(tmpdir(), 'xps-vault-desktop-pkg-'))
  })

  afterAll(() => {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true })
    }
  })

  it('commits all 6 deterministic brand icons with valid PNG, ICO, and ICNS headers and exact dimensions', () => {
    const pngSpecs = [
      { name: '32x32.png', width: 32, height: 32 },
      { name: '128x128.png', width: 128, height: 128 },
      { name: '128x128@2x.png', width: 256, height: 256 },
      { name: 'icon.png', width: 512, height: 512 },
    ] as const

    for (const spec of pngSpecs) {
      const filePath = join(ICONS_DIR, spec.name)
      expect(existsSync(filePath)).toBe(true)
      const buf = readFileSync(filePath)
      expect(buf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47])) // \x89PNG
      expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR')
      expect(buf.readUInt32BE(16)).toBe(spec.width)
      expect(buf.readUInt32BE(20)).toBe(spec.height)
    }

    const icoBuf = readFileSync(join(ICONS_DIR, 'icon.ico'))
    expect(icoBuf.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x00, 0x01, 0x00]))
    expect(icoBuf.readUInt16LE(4)).toBe(3)

    const icnsBuf = readFileSync(join(ICONS_DIR, 'icon.icns'))
    expect(icnsBuf.subarray(0, 4).toString('ascii')).toBe('icns')
    expect(icnsBuf.readUInt32BE(4)).toBe(icnsBuf.length)

    const verified = pkg.verifyIconFiles(ICONS_DIR)
    expect(verified.ok).toBe(true)
    expect(verified.errors).toEqual([])
    expect(verified.files).toHaveLength(6)

    // Verify icon generator determinism: regenerating into a temp dir yields byte-identical files.
    const regenDir = join(workDir, 'regen-icons')
    iconGen.generateIcons(regenDir)
    for (const name of ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.ico', 'icon.icns']) {
      expect(readFileSync(join(regenDir, name))).toEqual(readFileSync(join(ICONS_DIR, name)))
    }

    // Verify verifyIconFiles catches missing/corrupted assets.
    const badIconsDir = join(workDir, 'bad-icons')
    mkdirSync(badIconsDir, { recursive: true })
    writeFileSync(join(badIconsDir, '32x32.png'), Buffer.from('not-a-png'))
    const badResult = pkg.verifyIconFiles(badIconsDir)
    expect(badResult.ok).toBe(false)
    expect(badResult.errors.length).toBeGreaterThanOrEqual(6)
  })

  it('keeps tauri.conf.json valid with strict CSP, every icon, macOS entitlements, and Windows installer config', () => {
    const confPath = join(TAURI_DIR, 'tauri.conf.json')
    const conf = JSON.parse(readFileSync(confPath, 'utf8')) as {
      $schema?: string
      productName?: string
      identifier?: string
      app?: { security?: { csp?: string } }
      bundle?: {
        active?: boolean
        category?: string
        shortDescription?: string
        longDescription?: string
        icon?: string[]
        resources?: string[]
        externalBin?: string[]
        macOS?: { entitlements?: string; minimumSystemVersion?: string; hardenedRuntime?: boolean }
        windows?: {
          digestAlgorithm?: string
          webviewInstallMode?: { type?: string }
          nsis?: { installMode?: string }
          wix?: { language?: string[] }
        }
      }
    }

    expect(conf.$schema).toBe('https://schema.tauri.app/config/2')
    expect(conf.productName).toBe('XP SCAPES Vault')
    expect(conf.identifier).toBe('com.xpscapes.vault')

    const csp = conf.app?.security?.csp ?? ''
    expect(csp).toContain("connect-src 'self'")
    expect(csp).not.toContain('4191')

    expect(conf.bundle?.active).toBe(true)
    expect(conf.bundle?.category).toBe('Utility')
    expect(conf.bundle?.shortDescription?.length).toBeGreaterThan(10)
    expect(conf.bundle?.longDescription?.length).toBeGreaterThan(20)
    expect(conf.bundle?.resources).toEqual(['resources/**/*'])
    expect(conf.bundle?.externalBin).toEqual(['binaries/xpscapes-node'])

    const expectedIcons = [
      'icons/32x32.png',
      'icons/128x128.png',
      'icons/128x128@2x.png',
      'icons/icon.png',
      'icons/icon.icns',
      'icons/icon.ico',
    ]
    expect(conf.bundle?.icon).toEqual(expectedIcons)
    for (const relIcon of expectedIcons) {
      expect(existsSync(join(TAURI_DIR, relIcon))).toBe(true)
    }

    expect(conf.bundle?.macOS).toEqual({
      entitlements: 'entitlements.plist',
      minimumSystemVersion: '13.0',
      hardenedRuntime: true,
    })
    expect(existsSync(join(TAURI_DIR, conf.bundle?.macOS?.entitlements ?? ''))).toBe(true)

    expect(conf.bundle?.windows?.webviewInstallMode?.type).toBe('downloadBootstrapper')
    expect(conf.bundle?.windows?.nsis?.installMode).toBe('currentUser')
    expect(conf.bundle?.windows?.wix?.language).toEqual(['en-US'])

    expect(pkg.verifyTauriConfig(TAURI_DIR).ok).toBe(true)
  })

  it('provides a well-formed minimal hardened-runtime macOS entitlements.plist with zero wildcard or root grants', () => {
    const plistPath = join(TAURI_DIR, 'entitlements.plist')
    expect(existsSync(plistPath)).toBe(true)
    const xml = readFileSync(plistPath, 'utf8')

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>')
    expect(xml).toContain('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"')
    expect(xml).toContain('<plist version="1.0">')
    expect(xml).toContain('<dict>')
    expect(xml).toContain('</dict>')
    expect(xml).toContain('</plist>')

    const check = pkg.verifyEntitlementsPlist(TAURI_DIR)
    expect(check.ok).toBe(true)
    expect(check.errors).toEqual([])
    expect(check.keys).toEqual([
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.network.client',
    ])

    for (const key of check.keys) {
      expect(key).not.toContain('*')
      expect(key).not.toContain('debugger')
      expect(key).not.toContain('dyld')
      expect(key).not.toContain('get-task-allow')
      expect(key).not.toContain('files.')
    }
  })

  it('builds reproducible release manifests matching apps/site HTTPS & SHA-256 desktop rules', () => {
    const artifactPath = join(workDir, 'XP-SCAPES-Vault_0.1.0_aarch64.dmg')
    const payload = Buffer.from('deterministic-dmg-test-bytes-for-xpscapes-vault')
    writeFileSync(artifactPath, payload)
    const expectedSha = createHash('sha256').update(payload).digest('hex')

    const outPath = join(workDir, 'release-out', 'xpscapes-vault-desktop.release.json')
    const url = 'https://downloads.example.org/vault/XP-SCAPES-Vault_0.1.0_aarch64.dmg'
    const result = pkg.buildDesktopReleaseManifest({
      artifactPath,
      url,
      target: 'aarch64-apple-darwin',
      version: '0.1.0',
      outPath,
    })

    expect(result.manifest).toEqual({
      name: 'xpscapes-vault-desktop',
      productName: 'XP SCAPES Vault',
      version: '0.1.0',
      target: 'aarch64-apple-darwin',
      file: 'XP-SCAPES-Vault_0.1.0_aarch64.dmg',
      url,
      bytes: payload.byteLength,
      sha256: expectedSha,
      siteEnv: {
        XPSCAPES_DESKTOP_URL: url,
        XPSCAPES_DESKTOP_SHA256: expectedSha,
      },
    })

    expect(result.jsonPath).toBe(outPath)
    expect(result.checksumPath).toBe(join(workDir, 'release-out', 'XP-SCAPES-Vault_0.1.0_aarch64.dmg.sha256'))
    expect(JSON.parse(readFileSync(outPath, 'utf8'))).toEqual(result.manifest)
    expect(readFileSync(result.checksumPath ?? '', 'utf8')).toBe(`${expectedSha}  XP-SCAPES-Vault_0.1.0_aarch64.dmg\n`)

    // Matches apps/site desktopRelease() strict HTTPS + SHA-256 requirements.
    expect(new URL(result.manifest.siteEnv.XPSCAPES_DESKTOP_URL).protocol).toBe('https:')
    expect(result.manifest.siteEnv.XPSCAPES_DESKTOP_SHA256).toMatch(/^[0-9a-f]{64}$/)

    // Rejects non-HTTPS, credentialed, and script URLs.
    for (const badUrl of [
      'http://downloads.example.org/vault.dmg',
      'javascript:alert(1)',
      'file:///tmp/vault.dmg',
      'https://user:pass@downloads.example.org/vault.dmg',
      'not-a-url',
    ]) {
      expect(() =>
        pkg.buildDesktopReleaseManifest({
          artifactPath,
          url: badUrl,
          target: 'aarch64-apple-darwin',
          version: '0.1.0',
        }),
      ).toThrow(/https:\/\/|Invalid release URL/)
    }

    // Rejects invalid version, invalid target triple, and empty artifact.
    expect(() =>
      pkg.buildDesktopReleaseManifest({
        artifactPath,
        url,
        target: 'invalid triple!',
        version: '0.1.0',
      }),
    ).toThrow(/Invalid Tauri target triple/)
    expect(() =>
      pkg.buildDesktopReleaseManifest({
        artifactPath,
        url,
        target: 'aarch64-apple-darwin',
        version: '0.1.0;bad',
      }),
    ).toThrow(/Invalid release semver/)

    const emptyMsi = join(workDir, 'empty.msi')
    writeFileSync(emptyMsi, Buffer.alloc(0))
    expect(() =>
      pkg.buildDesktopReleaseManifest({
        artifactPath: emptyMsi,
        url: 'https://downloads.example.org/empty.msi',
        target: 'x86_64-pc-windows-msvc',
        version: '0.1.0',
      }),
    ).toThrow(/empty/)
  })

  it('reports boolean presence only in parsePreflightEnv and never leaks signing secret values', () => {
    const canaries = {
      APPLE_SIGNING_IDENTITY: 'CANARY-SIGNING-ID-918273',
      APPLE_ID: 'canary-apple-id@example.invalid',
      APPLE_PASSWORD: 'CANARY-APP-SPECIFIC-PASSWORD',
      APPLE_TEAM_ID: 'CANARYTEAM1',
      TAURI_SIGNING_PRIVATE_KEY: 'CANARY-TAURI-PRIVATE-KEY-MATERIAL',
      WINDOWS_CERTIFICATE_THUMBPRINT: 'CANARYTHUMBPRINTDEADBEEF',
    }

    const report = pkg.parsePreflightEnv(canaries)
    expect(report.present.APPLE_SIGNING_IDENTITY).toBe(true)
    expect(report.present.APPLE_ID).toBe(true)
    expect(report.present.APPLE_TEAM_ID).toBe(true)
    expect(report.present.TAURI_SIGNING_PRIVATE_KEY).toBe(true)
    expect(report.present.APPLE_API_KEY).toBe(false)
    expect(report.summary).toEqual({
      macOSSigningReady: true,
      macOSNotarizationReady: true,
      windowsSigningReady: true,
      updaterSigningReady: true,
    })

    for (const val of Object.values(report.present)) {
      expect(typeof val).toBe('boolean')
    }
    const serialized = JSON.stringify(report)
    for (const secret of Object.values(canaries)) {
      expect(serialized).not.toContain(secret)
    }

    // Empty or whitespace-only env vars count as missing.
    const emptyReport = pkg.parsePreflightEnv({
      APPLE_SIGNING_IDENTITY: '   ',
      APPLE_ID: '',
      TAURI_SIGNING_PRIVATE_KEY: undefined,
    })
    expect(emptyReport.present.APPLE_SIGNING_IDENTITY).toBe(false)
    expect(emptyReport.present.APPLE_ID).toBe(false)
    expect(emptyReport.present.TAURI_SIGNING_PRIVATE_KEY).toBe(false)
    expect(emptyReport.summary.macOSSigningReady).toBe(false)
    expect(emptyReport.summary.updaterSigningReady).toBe(false)

    // Verify CLI --preflight output also never prints any secret canary values.
    const cliOut = execFileSync(process.execPath, [join(SCRIPTS_DIR, 'package-desktop.mjs'), '--preflight'], {
      env: { PATH: process.env.PATH, ...canaries },
      encoding: 'utf8',
    })
    expect(cliOut).toContain('APPLE_SIGNING_IDENTITY: present')
    expect(cliOut).toContain('TAURI_SIGNING_PRIVATE_KEY: present')
    for (const secret of Object.values(canaries)) {
      expect(cliOut).not.toContain(secret)
    }
  })

  it('maps target triples and verifies built daemon resource digests', () => {
    expect(pkg.detectTargetTriple('darwin', 'arm64')).toBe('aarch64-apple-darwin')
    expect(pkg.detectTargetTriple('darwin', 'x64')).toBe('x86_64-apple-darwin')
    expect(pkg.detectTargetTriple('linux', 'x64')).toBe('x86_64-unknown-linux-gnu')
    expect(pkg.detectTargetTriple('linux', 'arm64')).toBe('aarch64-unknown-linux-gnu')
    expect(pkg.detectTargetTriple('win32', 'x64')).toBe('x86_64-pc-windows-msvc')
    expect(pkg.detectTargetTriple('win32', 'arm64')).toBe('aarch64-pc-windows-msvc')
    expect(() => pkg.detectTargetTriple('freebsd' as NodeJS.Platform, 'x64')).toThrow(/Unsupported host platform/)

    // Unbuilt directory reports ok + not-built.
    const fakeTauriDir = join(workDir, 'fake-tauri')
    mkdirSync(fakeTauriDir, { recursive: true })
    expect(pkg.verifyDaemonResources(fakeTauriDir)).toEqual({ ok: true, status: 'not-built', errors: [] })

    // Built daemon with matching SHA-256 passes.
    const resourcesDir = join(fakeTauriDir, 'resources')
    mkdirSync(resourcesDir, { recursive: true })
    const daemonBytes = Buffer.from('#!/usr/bin/env node\nexport {}\n')
    const daemonSha = createHash('sha256').update(daemonBytes).digest('hex')
    writeFileSync(join(resourcesDir, 'vault-daemon.mjs'), daemonBytes)
    writeFileSync(
      join(resourcesDir, 'daemon-manifest.json'),
      JSON.stringify({
        version: '0.1.0',
        targetTriple: 'aarch64-apple-darwin',
        daemonSha256: daemonSha,
        nodeSha256: null,
        uiFiles: ['index.html'],
      }),
    )
    expect(pkg.verifyDaemonResources(fakeTauriDir)).toEqual({
      ok: true,
      status: 'verified',
      targetTriple: 'aarch64-apple-darwin',
      errors: [],
    })

    // Tampered daemon fails SHA-256 verification.
    writeFileSync(join(resourcesDir, 'vault-daemon.mjs'), Buffer.from('tampered'))
    const tampered = pkg.verifyDaemonResources(fakeTauriDir)
    expect(tampered.ok).toBe(false)
    expect(tampered.status).toBe('corrupt')
    expect(tampered.errors[0]).toContain('SHA-256 does not match')
  })
})
