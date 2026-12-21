import { describe, expect, it } from 'vitest'
import {
  compareVersions,
  evaluateHost,
  parseVersion,
  REQUIRED_NODE_PQC,
  REQUIRED_SSH_KEYS,
  type HostProbe,
} from './doctor.ts'

describe('host preflight doctor', () => {
  it('parses and compares tool version strings cleanly', () => {
    expect(parseVersion('v24.13.0')).toEqual([24, 13, 0])
    expect(parseVersion('git version 2.54.0')).toEqual([2, 54, 0])
    expect(parseVersion('OpenSSH_10.5p1, LibreSSL 3.3.6')).toEqual([10, 5, 0])
    expect(parseVersion('git-lfs/3.8.1 (GitHub; darwin arm64)')).toEqual([3, 8, 1])
    expect(parseVersion('rustc 1.93.1 (01f6ddf75 2026-02-11)')).toEqual([1, 93, 1])
    expect(parseVersion(null)).toBeNull()

    expect(compareVersions([2, 54, 0], [2, 56, 1])).toBe(-1)
    expect(compareVersions([2, 56, 1], [2, 56, 1])).toBe(0)
    expect(compareVersions([10, 5, 0], [9, 9, 9])).toBe(1)
  })

  it('passes cleanly when all tools meet security floors and PQC/SSH suites are present', () => {
    const clean: HostProbe = {
      node: 'v24.13.0',
      git: 'git version 2.56.1',
      openssh: 'OpenSSH_10.6p2',
      gitLfs: null,
      rustc: 'rustc 1.93.1',
      nodePqcAlgorithms: [...REQUIRED_NODE_PQC],
      sshKeyTypes: [...REQUIRED_SSH_KEYS],
    }
    const res = evaluateHost(clean)
    expect(res.ok).toBe(true)
    expect(res.warnings).toBe(0)
    expect(res.failures).toBe(0)
    expect(REQUIRED_NODE_PQC).toContain('slh-dsa-shake-192s')
    expect(REQUIRED_NODE_PQC).not.toContain('slh-dsa-shake-192f')
  })

  it('flags Git 2.54.0 below the 2.56.1 CVE floor as warning, and blocks missing Node PQC', () => {
    const probe: HostProbe = {
      node: 'v24.13.0',
      git: 'git version 2.54.0',
      openssh: 'OpenSSH_10.6p2',
      gitLfs: 'git-lfs/3.5.0',
      rustc: null,
      nodePqcAlgorithms: ['ml-dsa-65'],
      sshKeyTypes: ['sk-ssh-ed25519@openssh.com'],
    }
    const res = evaluateHost(probe)
    expect(res.ok).toBe(false)
    expect(res.failures).toBe(1)
    expect(res.checks.find((c) => c.id === 'git')?.status).toBe('warn')
    expect(res.checks.find((c) => c.id === 'git-lfs')?.status).toBe('warn')
    expect(res.checks.find((c) => c.id === 'openssh')?.status).toBe('warn')
    expect(res.checks.find((c) => c.id === 'node-pqc')?.status).toBe('fail')

    // Missing libfido2 provider on macOS /usr/bin/ssh-keygen triggers warning even when key types are listed
    const noFido = evaluateHost({
      node: 'v24.13.0',
      git: 'git version 2.56.1',
      openssh: 'OpenSSH_10.6p2',
      gitLfs: null,
      rustc: 'rustc 1.93.1',
      nodePqcAlgorithms: [...REQUIRED_NODE_PQC],
      sshKeyTypes: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'],
      sshFidoProvider: false,
    })
    expect(noFido.checks.find((c) => c.id === 'openssh')?.status).toBe('warn')
    expect(noFido.checks.find((c) => c.id === 'openssh')?.detail).toMatch(/libfido2/)
  })
})
