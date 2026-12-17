import { spawnSync, spawn } from 'node:child_process'
import { git } from './review.mjs'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

const image = 'xpscapes-check:node24'
const root = join(import.meta.dirname, '../..')
const files = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.oxfmtrc.json',
  '.oxlintrc.json',
  'vitest.config.ts',
  'apps/player',
  'apps/node/package.json',
  'apps/vault/package.json',
  'apps/site/package.json',
  'packages',
  'tooling',
  'public',
  'content',
  'scape.pal',
  // Backward compatibility for reviewing older Scape branches that still use harness/
  'harness',
  'scripts',
  'plugins',
  'site/package.json',
]
const checks = [
  'set -eu',
  'tar -xf -',
  'pnpm install --offline --ignore-scripts --frozen-lockfile --store-dir /cache/store',
  'if [ "$#" -gt 0 ]; then exec "$@"; fi',
  'if [ -d apps/player ]; then pnpm format:check && pnpm typecheck && pnpm lint && pnpm test && pnpm build; else cd harness && pnpm format:check && pnpm typecheck && pnpm lint && pnpm test && pnpm build; fi',
].join('\n')

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(command + ' failed with ' + (result.signal ?? result.status))
}

export function prepare() {
  const dir = mkdtempSync(join(tmpdir(), 'xpscapes-image-'))
  try {
    copyFileSync(join(root, 'tooling/workspace/sandbox.Dockerfile'), join(dir, 'Dockerfile'))
    copyFileSync(join(root, 'pnpm-lock.yaml'), join(dir, 'pnpm-lock.yaml'))
    run('docker', ['build', '-t', image, dir])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function dockerArgs(name, timeout, command = []) {
  return [
    'run',
    '--pull=never',
    '--name',
    name,
    '--rm',
    '-i',
    '--user',
    'node',
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '3g',
    '--cpus',
    '2',
    '--pids-limit',
    '256',
    '--tmpfs',
    '/work:rw,exec,nosuid,nodev,size=1600m,uid=1000,gid=1000',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=384m',
    '--tmpfs',
    '/cache/store/v10/projects:rw,nosuid,nodev,size=10m,uid=1000,gid=1000',
    '-e',
    'HOME=/tmp',
    '-e',
    'npm_config_shamefully_hoist=true',
    image,
    'timeout',
    '-k',
    '5',
    String(timeout),
    'sh',
    '-c',
    checks,
    'scapes',
    ...command,
  ]
}

function finished(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) =>
      code === 0 ? resolve() : reject(Error(child.spawnfile + ' stopped (' + (signal ?? code) + ')')),
    )
  })
}

// The provider takes a single committed tree. Git and Board credentials stay with the host.
export const docker = {
  async run({ name, revision, timeout, command }) {
    const names = git('ls-tree', '--name-only', revision, '--', ...files)
      .split('\n')
      .filter((n) => files.includes(n))
    if (!names.includes('apps/player') && !names.includes('harness')) throw Error('The commit has no player/harness.')
    const input = spawn('git', ['archive', '--format=tar', revision, '--', ...names], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const guest = spawn('docker', dockerArgs(name, timeout, command), { stdio: ['pipe', 'inherit', 'inherit'] })
    const stop = () => {
      input.kill()
      spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 10000 })
      guest.kill()
    }
    const timer = setTimeout(stop, (timeout + 30) * 1000)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    try {
      await Promise.all([finished(input), finished(guest), pipeline(input.stdout, guest.stdin)])
    } catch (error) {
      stop()
      throw error
    } finally {
      clearTimeout(timer)
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  },
}

export async function sandbox(revision, command = [], provider = docker) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw Error('Pin a Git commit before starting the sandbox.')
  const name = 'scapes-' + revision.slice(0, 8) + '-' + randomUUID().slice(0, 8)
  process.stdout.write(name + ' · ' + revision + '\n')
  await provider.run({ name, revision, command, timeout: 600 })
}
