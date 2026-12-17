import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REQUIRED_NODE_PQC, compareVersions, parseVersion } from '../../../deps.ts'
import { hostChecks, type ComputerProbe } from '../../doctor/_domain/checks.ts'
import { NODE, downloadIndex, isPlayerFile, packageJson } from './layout.ts'

const README = join(import.meta.dirname, '..', '..', '..', '..', 'README.md')

/** A computer with a Node that cannot check a post-quantum signature. */
const OLD_NODE: ComputerProbe = {
  node: 'v24.0.0',
  git: 'git version 2.56.1',
  openssh: 'OpenSSH_10.6p1',
  gitLfs: null,
  rustc: 'rustc 1.93.1',
  nodePqcAlgorithms: [...REQUIRED_NODE_PQC],
  sshKeyTypes: ['sk-ssh-ed25519@openssh.com'],
  sshFidoProvider: true,
  sshKeygen: { value: { path: '/opt/openssh/bin/ssh-keygen', version: 'OpenSSH_10.6p1' } },
  ssh: '/opt/openssh/bin/ssh',
  mlDsa: false,
}

describe('the Node that the download needs', () => {
  it('is at least the Node that checks a post-quantum signature, in each place that states it', () => {
    const minimum = hostChecks(OLD_NODE).find((check) => check.id === 'ml-dsa')?.minimum
    expect(minimum).toBeDefined()
    const stated = parseVersion(NODE)
    expect(stated).not.toBeNull()
    expect(compareVersions(stated!, parseVersion(minimum)!)).toBeGreaterThanOrEqual(0)
    expect(NODE).toBe('>=24.7')
    expect(packageJson('1.0.0').engines.node).toBe(NODE)
    expect(downloadIndex('1.0.0', '0'.repeat(64), 1).node).toBe(NODE)
    expect(readFileSync(README, 'utf8')).toContain('- Node 24.7 or later.')
  })
})

describe('isPlayerFile', () => {
  it('accepts the three pages and the built assets', () => {
    for (const path of [
      'index.html',
      'output.html',
      'remote.html',
      'assets/index-B1x_9-aZ.js',
      'assets/style-0a.css',
      'assets/module.wasm',
      'assets/shader.wgsl',
      'assets/logo.svg',
      'assets/picture.png',
      'assets/font.woff2',
    ])
      expect(isPlayerFile(path), path).toBe(true)
  })

  it('refuses every other path, a hidden name and a file in a subfolder', () => {
    for (const path of [
      '.secret',
      'notes.txt',
      'linked',
      'linkdir/inner.txt',
      'screens/one/index.html',
      'assets/.hidden.js',
      'assets/a.map',
      'assets/sub/a.js',
      'assets/a b.js',
      'assets/../index.html',
      '.private/token',
      'INDEX.HTML',
      'index.html.bak',
      '',
    ])
      expect(isPlayerFile(path), path).toBe(false)
  })
})
