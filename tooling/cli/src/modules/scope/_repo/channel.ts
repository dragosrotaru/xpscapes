import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { MAX_PROOF, recordId, verifyLog, type LogState, type RootBootstrap, type Signed } from '../../../deps.ts'
import { logFromJson, logToJson } from '../../identity/_schemas/keylog.ts'
import {
  MAX_OWNERS_FILE,
  ownersFileFromJson,
  ownersFileToJson,
  type OwnersFile,
} from '../../owners/_schemas/owners-file.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { jsonText, parseJson, readText, writeWhole } from '../../shared/_services/files.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import { parseRootJson, rootToJsonObject, type ParsedRootFile } from '../_schemas/files.ts'

/**
 * The `root-acts` Git repository channel between root owners (`owners approve`) and head signers
 * (`scope head`).
 *
 * Layout inside the repository:
 * - `root.json` (optional canonical `RootBootstrap` JSON)
 * - `records/<stmt-hex>.json` (`{ record, logs }` in exact owners-file JSON form)
 * - `logs/<person-hex>.json` (verified key log entries JSON array)
 *
 * `readChannel` reads both a bare Git repository (the normal layout on a head signer box) and a
 * working-tree Git repository. If the channel does not exist or cannot be read as a valid Git
 * repository, `readChannel` refuses with the exact channel-unreadable text so `scope head` never
 * signs from node copies alone.
 */

const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAX_CHANNEL_FILES = 1024

export type ChannelSnapshot = {
  path: string
  root?: ParsedRootFile
  records: Uint8Array[]
  logs: { log: Signed[]; state: LogState }[]
}

/** Resolves the configured `root-acts` channel path, or undefined when none is configured/present. */
export function resolveChannelPath(env: Env, explicit?: string): string | undefined {
  if (explicit !== undefined) return resolve(env.cwd, explicit)
  const fromVar = env.vars.XPSCAPES_ROOT_ACTS
  if (fromVar) return resolve(env.cwd, fromVar)
  const defaultPath = join(env.home, 'root-acts')
  return existsSync(defaultPath) ? defaultPath : undefined
}

function gitEnv(env: Env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env.vars)) if (value !== undefined) out[key] = value
  return out
}

function runChannelGit(env: Env, cwd: string, args: readonly string[]): Buffer {
  return execFileSync('git', [...args], {
    cwd,
    env: gitEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 << 20,
  })
}

/** Returns `'bare'`, `'worktree'`, or `undefined` when `path` is not a readable Git repository. */
function detectGitRepo(env: Env, path: string): 'bare' | 'worktree' | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isDirectory()) return undefined
  try {
    const out = EXACT_UTF8.decode(runChannelGit(env, path, ['rev-parse', '--is-bare-repository'])).trim()
    if (out === 'true') return 'bare'
    if (out === 'false') return 'worktree'
    return undefined
  } catch {
    return undefined
  }
}

async function addLogCopy(logs: Map<string, { log: Signed[]; state: LogState }>, entries: Signed[]): Promise<void> {
  const res = await verifyLog(entries)
  if (res.status !== 'valid') return
  const existing = logs.get(res.state.person)
  if (!existing || res.state.entries.length > existing.state.entries.length) {
    logs.set(res.state.person, { log: entries, state: res.state })
  }
}

/**
 * Reads every record, key log, and optional `root.json` from the `root-acts` Git repository channel.
 * Throws `SCOPE_REFUSE.channelUnreadable()` whenever the channel is absent, not a Git repository, or unreadable.
 */
export async function readChannel(env: Env, channelPath: string | undefined): Promise<ChannelSnapshot> {
  if (!channelPath) throw new Failure(SCOPE_REFUSE.channelUnreadable())
  const kind = detectGitRepo(env, channelPath)
  if (kind === undefined) throw new Failure(SCOPE_REFUSE.channelUnreadable())

  const recordsById = new Map<string, Uint8Array>()
  const logsByPerson = new Map<string, { log: Signed[]; state: LogState }>()
  let root: ParsedRootFile | undefined

  const ingestFile = async (relPath: string, content: string) => {
    if (relPath === 'root.json') {
      try {
        root = await parseRootJson(content, relPath)
      } catch {
        // Ignore non-bootstrap root.json if damaged; caller checks root separately.
      }
      return
    }
    if (relPath.startsWith('records/') && relPath.endsWith('.json')) {
      try {
        const parsed = ownersFileFromJson(parseJson(content, relPath))
        const id = await recordId('stmt1', parsed.record)
        recordsById.set(id, parsed.record)
        for (const log of parsed.logs) await addLogCopy(logsByPerson, log)
      } catch {
        // Junk record in channel is ignored during read; walk enforces rules.
      }
      return
    }
    if (relPath.startsWith('logs/') && relPath.endsWith('.json')) {
      try {
        const entries = logFromJson(parseJson(content, relPath))
        await addLogCopy(logsByPerson, entries)
      } catch {
        // Ignore malformed log file.
      }
    }
  }

  if (kind === 'bare') {
    let hasHead = false
    try {
      runChannelGit(env, channelPath, ['rev-parse', '--verify', 'HEAD'])
      hasHead = true
    } catch {
      // An empty newly initialized bare repo has no HEAD commit yet.
      try {
        runChannelGit(env, channelPath, ['fsck', '--connectivity-only'])
      } catch {
        throw new Failure(SCOPE_REFUSE.channelUnreadable())
      }
    }
    if (hasHead) {
      let names: string[]
      try {
        const rawList = EXACT_UTF8.decode(runChannelGit(env, channelPath, ['ls-tree', '-r', '--name-only', 'HEAD']))
        names = rawList
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, MAX_CHANNEL_FILES)
      } catch {
        throw new Failure(SCOPE_REFUSE.channelUnreadable())
      }
      for (const relPath of names) {
        if (
          relPath !== 'root.json' &&
          !(relPath.startsWith('records/') && relPath.endsWith('.json')) &&
          !(relPath.startsWith('logs/') && relPath.endsWith('.json'))
        )
          continue
        let bytes: Buffer
        try {
          bytes = runChannelGit(env, channelPath, ['show', `HEAD:${relPath}`])
        } catch {
          throw new Failure(SCOPE_REFUSE.channelUnreadable())
        }
        if (bytes.byteLength > MAX_PROOF) continue
        let content: string
        try {
          content = EXACT_UTF8.decode(bytes)
        } catch {
          continue
        }
        await ingestFile(relPath, content)
      }
    }
  } else {
    // Worktree repository: read root.json, records/*.json, and logs/*.json directly.
    const rootPath = join(channelPath, 'root.json')
    if (existsSync(rootPath)) {
      await ingestFile('root.json', readText(rootPath, MAX_PROOF, 'channel root file'))
    }
    for (const sub of ['records', 'logs'] as const) {
      const dir = join(channelPath, sub)
      if (!existsSync(dir)) continue
      const dirStat = lstatSync(dir, { throwIfNoEntry: false })
      if (!dirStat?.isDirectory()) throw new Failure(SCOPE_REFUSE.channelUnreadable())
      for (const file of readdirSync(dir).toSorted().slice(0, MAX_CHANNEL_FILES)) {
        if (!file.endsWith('.json')) continue
        const full = join(dir, file)
        const stat = lstatSync(full, { throwIfNoEntry: false })
        if (!stat?.isFile() || stat.size > MAX_OWNERS_FILE) continue
        await ingestFile(`${sub}/${file}`, readText(full, MAX_OWNERS_FILE, 'channel file'))
      }
    }
  }

  return {
    path: channelPath,
    ...(root ? { root } : {}),
    records: [...recordsById.values()],
    logs: [...logsByPerson.values()],
  }
}

/**
 * Publishes approved records and the owner's newest key log into the `root-acts` Git repository channel
 * (`git add`, `git commit`, and `git push origin HEAD` when an `origin` remote is configured).
 */
export async function publishToChannel(
  env: Env,
  channelPath: string,
  items: {
    root?: RootBootstrap
    records: readonly OwnersFile[]
    ownerLog: { person: string; log: readonly Signed[] }
  },
): Promise<{ committed: boolean; pushed: boolean }> {
  const kind = detectGitRepo(env, channelPath)
  if (kind !== 'worktree') {
    throw new Failure(`The root-acts channel at ${channelPath} must be a Git repository with a working tree.`)
  }
  const recordsDir = join(channelPath, 'records')
  const logsDir = join(channelPath, 'logs')
  mkdirSync(recordsDir, { recursive: true })
  mkdirSync(logsDir, { recursive: true })

  if (items.root && !existsSync(join(channelPath, 'root.json'))) {
    writeWhole(join(channelPath, 'root.json'), jsonText(rootToJsonObject(items.root)), 0o644)
  }
  for (const file of items.records) {
    const id = await recordId('stmt1', file.record)
    const hex = id.slice('stmt1:'.length)
    writeWhole(join(recordsDir, `${hex}.json`), jsonText(ownersFileToJson(file)), 0o644)
  }
  const personHex = items.ownerLog.person.slice('keylog1:'.length)
  writeWhole(join(logsDir, `${personHex}.json`), jsonText(logToJson(items.ownerLog.log)), 0o644)

  runChannelGit(env, channelPath, ['add', '-A'])
  const status = EXACT_UTF8.decode(runChannelGit(env, channelPath, ['status', '--porcelain'])).trim()
  let committed = false
  if (status.length > 0) {
    runChannelGit(env, channelPath, ['commit', '-q', '-m', `Approve ${items.records.length} root act(s)`])
    committed = true
  }
  let pushed = false
  try {
    const remotes = EXACT_UTF8.decode(runChannelGit(env, channelPath, ['remote'])).trim()
    if (remotes.split('\n').includes('origin')) {
      runChannelGit(env, channelPath, ['push', '-q', 'origin', 'HEAD'])
      pushed = true
    }
  } catch (error) {
    throw new Failure(
      `Committed to the root-acts channel, but pushing to origin failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { committed, pushed }
}
