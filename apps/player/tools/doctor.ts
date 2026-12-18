/**
 * XP Scapes host preflight doctor (`node apps/player/tools/doctor.ts [--json] [--strict]`).
 * Checks runtime versions, CVE tool floors (Git >= 2.56.1, OpenSSH >= 10.5, Git LFS >= 3.8.1),
 * native Node PQC algorithms, and optional Rust conformance tooling.
 */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { evaluateHost, REQUIRED_NODE_PQC, type HostProbe } from '@xpscapes/scape-core/doctor'

function runVersion(cmd: string, args: string[]): string | null {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return out.trim()
  } catch (err) {
    // OpenSSH prints `ssh -V` to stderr with exit 0 or non-zero on some systems
    const stderr = (err as { stderr?: string | Buffer })?.stderr
    if (stderr) return String(stderr).trim()
    return null
  }
}

function probeSshVersion(): string | null {
  try {
    const res = execFileSync('ssh', ['-V'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return res.trim() || null
  } catch (err) {
    const stderr = (err as { stderr?: string | Buffer })?.stderr
    return stderr ? String(stderr).trim() : null
  }
}

function probeSshKeyTypes(): string[] {
  const out = runVersion('ssh', ['-Q', 'key'])
  if (!out) return []
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function probeNodePqc(): string[] {
  const supported: string[] = []
  for (const alg of REQUIRED_NODE_PQC) {
    try {
      generateKeyPairSync(alg as never)
      supported.push(alg)
    } catch {
      // Algorithm unsupported on this runtime
    }
  }
  return supported
}

function probeSshFidoProvider(): boolean | undefined {
  if (process.platform !== 'darwin') return undefined
  const whichOut = runVersion('which', ['ssh-keygen'])
  if (!whichOut) return undefined
  try {
    const binPath = realpathSync(whichOut)
    if (binPath === '/usr/bin/ssh-keygen') {
      const otool = runVersion('otool', ['-L', '/usr/libexec/ssh-sk-helper']) ?? ''
      return /libfido2/i.test(otool)
    }
    const helper = resolve(dirname(binPath), '..', 'libexec', 'ssh-sk-helper')
    if (existsSync(helper)) {
      const otool = runVersion('otool', ['-L', helper]) ?? ''
      return /libfido2/i.test(otool)
    }
  } catch {
    return undefined
  }
  return undefined
}

function collectHostProbe(): HostProbe {
  return {
    node: process.version,
    git: runVersion('git', ['--version']),
    openssh: (() => {
      try {
        // ssh -V writes to stderr even with exit code 0; capture via combined check
        const out = execFileSync('sh', ['-c', 'ssh -V 2>&1'], { encoding: 'utf8' }).trim()
        return out || probeSshVersion()
      } catch {
        return probeSshVersion()
      }
    })(),
    gitLfs: runVersion('git-lfs', ['--version']),
    rustc: runVersion('rustc', ['--version']),
    nodePqcAlgorithms: probeNodePqc(),
    sshKeyTypes: probeSshKeyTypes(),
    sshFidoProvider: probeSshFidoProvider(),
  }
}

const args = new Set(process.argv.slice(2))
const report = evaluateHost(collectHostProbe())

if (args.has('--json')) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} else {
  const icon = { ok: 'PASS', warn: 'WARN', fail: 'FAIL' } as const
  for (const check of report.checks) {
    process.stdout.write(
      `[${icon[check.status]}] ${check.tool} (found: ${check.found ?? 'none'}, min: ${check.minimum}) — ${check.detail}\n`,
    )
  }
  process.stdout.write(
    `Summary: ${report.ok ? 'READY' : 'BLOCKED'} (${report.checks.length - report.warnings - report.failures} pass, ${report.warnings} warn, ${report.failures} fail)\n`,
  )
}

if (!report.ok || (args.has('--strict') && report.warnings > 0)) {
  process.exit(1)
}
