/**
 * Host tool-version and cryptographic readiness checks (`docs/master-plan.md` Section 5).
 * Pure, erasable TypeScript so Node can run `harness/tools/doctor.ts` directly and unit tests stay archive-safe.
 */

export type SemVer = readonly [major: number, minor: number, patch: number]

export type CheckSeverity = 'ok' | 'warn' | 'fail'

export interface DoctorCheck {
  readonly id: string
  readonly tool: string
  readonly status: CheckSeverity
  readonly found: string | null
  readonly minimum: string
  readonly detail: string
}

export interface HostProbe {
  readonly node: string | null
  readonly git: string | null
  readonly openssh: string | null
  readonly gitLfs: string | null
  readonly rustc: string | null
  readonly nodePqcAlgorithms: readonly string[]
  readonly sshKeyTypes: readonly string[]
  /** Optional probe proving the active `ssh-keygen` links `libfido2` (catches Apple `/usr/bin/ssh-keygen` on macOS). */
  readonly sshFidoProvider?: boolean
}

export const FLOORS = {
  node: [24, 0, 0] as SemVer,
  git: [2, 56, 1] as SemVer,
  openssh: [10, 5, 0] as SemVer,
  gitLfs: [3, 8, 1] as SemVer,
  rustc: [1, 80, 0] as SemVer,
} as const

export const REQUIRED_NODE_PQC = ['ml-kem-768', 'ml-kem-1024', 'ml-dsa-65', 'ml-dsa-87', 'slh-dsa-shake-192f'] as const
export const REQUIRED_SSH_KEYS = ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'] as const
export const HYBRID_SSH_KEY_TYPES = ['ssh-mldsa44-ed25519', 'ssh-mldsa44-ed25519@openssh.com'] as const

export function formatVer(v: SemVer): string {
  return `${v[0]}.${v[1]}.${v[2]}`
}

/** Extract the first `major.minor[.patch]` triple from CLI version output (handles `OpenSSH_10.5p1`, `v24.13.0`, etc.). */
export function parseVersion(raw: string | null | undefined): SemVer | null {
  if (!raw) return null
  const match = raw.match(/(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), match[3] ? Number(match[3]) : 0]
}

/** Returns -1 if a < b, 0 if equal, 1 if a > b. */
export function compareVersions(a: SemVer, b: SemVer): -1 | 0 | 1 {
  for (let i = 0; i < 3; i++) {
    if (a[i]! < b[i]!) return -1
    if (a[i]! > b[i]!) return 1
  }
  return 0
}

export function evaluateHost(probe: HostProbe): {
  ok: boolean
  warnings: number
  failures: number
  checks: DoctorCheck[]
} {
  const checks: DoctorCheck[] = []

  // 1. Node.js runtime (required >= 24.0.0 for strip-only TS + native OpenSSL 3.5+ PQC)
  const nodeVer = parseVersion(probe.node)
  if (!nodeVer) {
    checks.push({
      id: 'node',
      tool: 'Node.js',
      status: 'fail',
      found: probe.node,
      minimum: formatVer(FLOORS.node),
      detail: 'Node.js runtime not detected.',
    })
  } else if (compareVersions(nodeVer, FLOORS.node) < 0) {
    checks.push({
      id: 'node',
      tool: 'Node.js',
      status: 'fail',
      found: formatVer(nodeVer),
      minimum: formatVer(FLOORS.node),
      detail: 'Upgrade Node.js to >= 24.0.0 for strip-only TypeScript and native PQC.',
    })
  } else {
    checks.push({
      id: 'node',
      tool: 'Node.js',
      status: 'ok',
      found: formatVer(nodeVer),
      minimum: formatVer(FLOORS.node),
      detail: 'Runtime meets minimum floor.',
    })
  }

  // 2. Native Node PQC algorithms (ML-KEM-768/1024, ML-DSA-65/87, SLH-DSA-SHAKE-192f)
  const missingPqc = REQUIRED_NODE_PQC.filter((alg) => !probe.nodePqcAlgorithms.includes(alg))
  checks.push({
    id: 'node-pqc',
    tool: 'Node PQC (OpenSSL 3.5+)',
    status: missingPqc.length === 0 ? 'ok' : 'fail',
    found: `${REQUIRED_NODE_PQC.length - missingPqc.length}/${REQUIRED_NODE_PQC.length} algorithms`,
    minimum: REQUIRED_NODE_PQC.join(', '),
    detail:
      missingPqc.length === 0
        ? 'Hybrid PQ vault (ML-KEM-1024/768) and PQ signatures (ML-DSA/SLH-DSA) ready.'
        : `Missing native PQC algorithms: ${missingPqc.join(', ')}.`,
  })

  // 3. Git CVE floor (>= 2.56.1 per Master Plan Section 5)
  const gitVer = parseVersion(probe.git)
  if (!gitVer) {
    checks.push({
      id: 'git',
      tool: 'Git',
      status: 'warn',
      found: null,
      minimum: formatVer(FLOORS.git),
      detail: 'Git not installed (required for publishing/cloning; offline .scape reader still works).',
    })
  } else if (compareVersions(gitVer, FLOORS.git) < 0) {
    checks.push({
      id: 'git',
      tool: 'Git',
      status: 'warn',
      found: formatVer(gitVer),
      minimum: formatVer(FLOORS.git),
      detail: `Git ${formatVer(gitVer)} is below the ${formatVer(FLOORS.git)} security floor (upgrade before cloning untrusted remotes).`,
    })
  } else {
    checks.push({
      id: 'git',
      tool: 'Git',
      status: 'ok',
      found: formatVer(gitVer),
      minimum: formatVer(FLOORS.git),
      detail: 'Git meets security floor.',
    })
  }

  // 4. OpenSSH (>= 10.5 for FIDO2 sk-ssh-ed25519 + hybrid PQ ssh-mldsa44-ed25519, with libfido2 provider)
  const sshVer = parseVersion(probe.openssh)
  const hasSk = probe.sshKeyTypes.includes('sk-ssh-ed25519@openssh.com')
  const hasHybrid = HYBRID_SSH_KEY_TYPES.some((k) => probe.sshKeyTypes.includes(k))
  const missingSshKeys = [
    ...(hasSk ? [] : ['sk-ssh-ed25519@openssh.com']),
    ...(hasHybrid ? [] : ['ssh-mldsa44-ed25519']),
  ]
  if (!sshVer) {
    checks.push({
      id: 'openssh',
      tool: 'OpenSSH',
      status: 'warn',
      found: null,
      minimum: formatVer(FLOORS.openssh),
      detail: 'OpenSSH not installed (needed for FIDO2 hardware signing and signed Git pushes).',
    })
  } else if (compareVersions(sshVer, FLOORS.openssh) < 0 || missingSshKeys.length > 0) {
    checks.push({
      id: 'openssh',
      tool: 'OpenSSH',
      status: 'warn',
      found: formatVer(sshVer),
      minimum: formatVer(FLOORS.openssh),
      detail:
        missingSshKeys.length > 0
          ? `OpenSSH ${formatVer(sshVer)} missing key types: ${missingSshKeys.join(', ')}.`
          : `Upgrade OpenSSH to >= ${formatVer(FLOORS.openssh)} for FIDO2 hardware and hybrid PQ signing.`,
    })
  } else if (probe.sshFidoProvider === false) {
    checks.push({
      id: 'openssh',
      tool: 'OpenSSH',
      status: 'warn',
      found: formatVer(sshVer),
      minimum: formatVer(FLOORS.openssh),
      detail:
        'Active ssh-keygen lacks built-in libfido2 (common with macOS /usr/bin/ssh-keygen). Install Homebrew openssh and put /opt/homebrew/bin before /usr/bin in PATH.',
    })
  } else {
    checks.push({
      id: 'openssh',
      tool: 'OpenSSH',
      status: 'ok',
      found: formatVer(sshVer),
      minimum: formatVer(FLOORS.openssh),
      detail: 'Hardware FIDO2 (sk-ssh-ed25519 with libfido2) and hybrid PQ (ssh-mldsa44-ed25519) supported.',
    })
  }

  // 5. Git LFS (optional — warn only if installed below 3.8.1 CVE floor)
  const lfsVer = parseVersion(probe.gitLfs)
  if (!lfsVer) {
    checks.push({
      id: 'git-lfs',
      tool: 'Git LFS (optional)',
      status: 'ok',
      found: 'not installed',
      minimum: formatVer(FLOORS.gitLfs),
      detail: 'Not installed (optional; if enabled later, require >= 3.8.1).',
    })
  } else if (compareVersions(lfsVer, FLOORS.gitLfs) < 0) {
    checks.push({
      id: 'git-lfs',
      tool: 'Git LFS (optional)',
      status: 'warn',
      found: formatVer(lfsVer),
      minimum: formatVer(FLOORS.gitLfs),
      detail: `Installed Git LFS ${formatVer(lfsVer)} is below ${formatVer(FLOORS.gitLfs)} security floor.`,
    })
  } else {
    checks.push({
      id: 'git-lfs',
      tool: 'Git LFS (optional)',
      status: 'ok',
      found: formatVer(lfsVer),
      minimum: formatVer(FLOORS.gitLfs),
      detail: 'Git LFS meets security floor.',
    })
  }

  // 6. Rust compiler (optional — used for cross-language numeric & canonical conformance checks)
  const rustVer = parseVersion(probe.rustc)
  checks.push({
    id: 'rustc',
    tool: 'Rust (optional conformance)',
    status: rustVer && compareVersions(rustVer, FLOORS.rustc) >= 0 ? 'ok' : 'warn',
    found: rustVer ? formatVer(rustVer) : null,
    minimum: formatVer(FLOORS.rustc),
    detail:
      rustVer && compareVersions(rustVer, FLOORS.rustc) >= 0
        ? 'Native Rust conformance suite available.'
        : 'Install rustc >= 1.80.0 to run independent Rust-vs-TypeScript numeric conformance checks.',
  })

  const warnings = checks.filter((c) => c.status === 'warn').length
  const failures = checks.filter((c) => c.status === 'fail').length
  return { ok: failures === 0, warnings, failures, checks }
}
