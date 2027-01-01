import { randomBytes } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { nodeOrigin } from '@xpscapes/protocol/node/address'
import { isOpenSpdxLicense, type PackageManifest } from '@xpscapes/protocol/pkg'
import { collectAttributions } from '@xpscapes/scape-core/ecosystem/attribution'
import { readLockfileFromDir, readPackageManifestFile } from '@xpscapes/scape-core/ecosystem/project'
import { ensurePrivateDir } from '../../../lib/config-store.ts'
import { DesktopHttpError } from '../../../lib/security.ts'
import type { ActiveNodeTarget } from '../../local-node/_domain/node-mode.ts'
import type { LocalNodeController } from '../../local-node/_services/local-node-controller.ts'
import {
  LOCAL_PROMPT_ID_RE,
  MAX_LOCAL_PROMPTS,
  MAX_LOCAL_PROMPTS_BYTES,
  defaultRuntimeForKind,
  mergeDesktopLibraryPackages,
  sanitizeRemotePackage,
  sanitizeRemotePrompt,
  validateDesktopPromptInput,
  validateTryHandoffInput,
  venuesToDesktopLibraryPackages,
  venuesToDesktopPrompts,
  type DesktopLibraryPackage,
  type DesktopLibrarySnapshot,
  type DesktopPromptEntry,
  type DesktopPromptTryHandoff,
  type DesktopPromptsSnapshot,
} from '../_domain/ecosystem.ts'

const MAX_REMOTE_JSON_BYTES = 2 * 1024 * 1024
const REMOTE_TIMEOUT_MS = 3500
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const rawLength = res.headers.get('content-length')
  if (rawLength !== null) {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined)
      return null
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    return buf.byteLength <= maxBytes ? buf : null
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/**
 * Fetches JSON strictly from a validated `nodeOrigin` with `redirect: 'error'` and 2 MiB ceiling.
 * Returns `{ status: 'ok', data }` on 2xx, `{ status: 'not-found' }` on 404/501, or `{ status: 'unreachable' }` otherwise.
 */
async function fetchNodeJsonStrict(
  rawOrigin: string,
  path: string,
): Promise<
  | { readonly status: 'ok'; readonly data: Record<string, unknown> }
  | { readonly status: 'not-found' }
  | { readonly status: 'unreachable' }
> {
  let origin: string
  try {
    origin = nodeOrigin(rawOrigin)
  } catch {
    return { status: 'unreachable' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS)
  try {
    const res = await fetch(`${origin}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    })
    if (res.status === 404 || res.status === 501) {
      await res.body?.cancel().catch(() => undefined)
      return { status: 'not-found' }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return { status: 'unreachable' }
    }
    const bytes = await readBoundedBytes(res, MAX_REMOTE_JSON_BYTES)
    if (!bytes) return { status: 'unreachable' }
    const parsed = JSON.parse(UTF8_DECODER.decode(bytes)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'unreachable' }
    }
    return { status: 'ok', data: parsed as Record<string, unknown> }
  } catch {
    return { status: 'unreachable' }
  } finally {
    clearTimeout(timer)
  }
}

async function readPrivatePromptFile(filePath: string): Promise<DesktopPromptEntry[]> {
  let dirStat
  try {
    dirStat = await lstat(dirname(filePath))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new DesktopHttpError(500, 'Refusing symbolic link or non-directory at desktop prompts directory.')
  }

  let st
  try {
    st = await lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DesktopHttpError(500, 'Refusing symbolic link or non-regular file at desktop prompts store.')
  }
  if (st.size > MAX_LOCAL_PROMPTS_BYTES) {
    throw new DesktopHttpError(500, 'Local prompts store exceeds maximum byte limit.')
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const fdStat = await handle.stat()
    if (!fdStat.isFile() || fdStat.size > MAX_LOCAL_PROMPTS_BYTES) {
      throw new DesktopHttpError(500, 'Invalid local prompts store file.')
    }
    const raw = await handle.readFile()
    if (raw.byteLength > MAX_LOCAL_PROMPTS_BYTES) {
      throw new DesktopHttpError(500, 'Local prompts store exceeds maximum byte limit.')
    }
    const parsed = JSON.parse(UTF8_DECODER.decode(raw)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const list = Array.isArray((parsed as Record<string, unknown>).prompts)
      ? ((parsed as Record<string, unknown>).prompts as unknown[])
      : []
    const out: DesktopPromptEntry[] = []
    for (const item of list.slice(0, MAX_LOCAL_PROMPTS)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const obj = item as Record<string, unknown>
      if (typeof obj.id !== 'string' || !LOCAL_PROMPT_ID_RE.test(obj.id)) continue
      try {
        const valid = validateDesktopPromptInput(obj)
        out.push({
          id: obj.id,
          title: valid.title,
          text: valid.text,
          tags: valid.tags,
          skills: valid.skills,
          packages: valid.packages,
          visibility: valid.visibility,
          authorLabel: 'You (Local Notebook)',
          authorId: null,
          channelTitle: null,
          attachment: null,
          createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
          source: 'local',
        })
      } catch {
        // Skip malformed legacy entries gracefully
      }
    }
    return out
  } catch (error) {
    if (error instanceof DesktopHttpError) throw error
    return []
  } finally {
    await handle.close()
  }
}

async function writePrivatePromptFileAtomic(filePath: string, prompts: readonly DesktopPromptEntry[]): Promise<void> {
  const dir = dirname(filePath)
  ensurePrivateDir(dir)
  try {
    const existing = await lstat(filePath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new DesktopHttpError(500, 'Refusing to overwrite symlink or non-regular file at prompts store.')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const payload = Buffer.from(JSON.stringify({ version: 1, prompts }, null, 2) + '\n', 'utf8')
  if (payload.byteLength > MAX_LOCAL_PROMPTS_BYTES) {
    throw new DesktopHttpError(400, 'Local prompt notebook exceeds storage limit.')
  }

  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  let handle
  try {
    handle = await open(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    await handle.writeFile(payload)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tmpPath, filePath)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

export type EcosystemServiceOptions = {
  readonly desktopDir: string
  readonly localNode: LocalNodeController
  readonly resolveActiveFolder: () => string | null
}

/**
 * Coordinates the Desktop Library (local lockfile/manifest attribution roll-up + subscribed Venue
 * channels & node `/api/v1/packages`), the Private Local Prompt Notebook (`0600` atomic store +
 * channel prompts), and the 1-click Studio "Try from scratch" handoff banner.
 */
export class EcosystemService {
  readonly promptsPath: string
  private readonly localNode: LocalNodeController
  private readonly resolveActiveFolder: () => string | null
  private activeTry: DesktopPromptTryHandoff | null = null
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: EcosystemServiceOptions) {
    this.promptsPath = join(options.desktopDir, 'prompts.json')
    this.localNode = options.localNode
    this.resolveActiveFolder = options.resolveActiveFolder
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  getActiveTryPrompt(): DesktopPromptTryHandoff | null {
    return this.activeTry
  }

  stageTryPrompt(body: Record<string, unknown>): DesktopPromptTryHandoff {
    let handoff: DesktopPromptTryHandoff
    try {
      handoff = validateTryHandoffInput(body)
    } catch (error) {
      throw new DesktopHttpError(400, error instanceof Error ? error.message : 'Invalid prompt handoff payload.')
    }
    this.activeTry = handoff
    return handoff
  }

  clearTryPrompt(): void {
    this.activeTry = null
  }

  async fetchLibrary(target: ActiveNodeTarget): Promise<DesktopLibrarySnapshot> {
    const fetchedAt = new Date().toISOString()
    const activeFolderPath = this.resolveActiveFolder()

    // 1. Scan active Studio folder for local xpscapes.lock.json and xpscapes.pkg.json safely (`O_NOFOLLOW`).
    let lockfile = null
    let localManifest: PackageManifest | null = null
    if (activeFolderPath && existsSync(activeFolderPath)) {
      try {
        lockfile = await readLockfileFromDir(activeFolderPath)
      } catch {
        lockfile = null
      }
      try {
        localManifest = await readPackageManifestFile(activeFolderPath)
      } catch {
        localManifest = null
      }
    }

    const attributions = collectAttributions(
      localManifest
        ? {
            title: localManifest.title,
            license: localManifest.license,
            attribution: localManifest.attribution,
            references: localManifest.references,
          }
        : null,
      lockfile,
      localManifest ? [localManifest] : undefined,
    )

    const installed: DesktopLibraryPackage[] = (lockfile?.packages ?? []).map((entry) => ({
      id: `installed:${entry.ref}`,
      name: entry.name,
      kind: entry.kind,
      version: entry.version,
      title: entry.name,
      description: entry.channel ? `Locked from @${entry.channel}` : 'Cryptographically locked in xpscapes.lock.json',
      runtime: defaultRuntimeForKind(entry.kind),
      license: entry.license,
      isOpenLicense: isOpenSpdxLicense(entry.license),
      attribution: entry.attribution,
      authorId: entry.author,
      tags: entry.channel ? [entry.channel] : [],
      capabilities: [],
      references: [],
      venueId: entry.venue ?? null,
      venueTitle: entry.channel ? `@${entry.channel}` : null,
      pkgId: null,
      releaseId: entry.release,
      tree: entry.tree,
      manifestDigest: entry.manifest,
      installRef: entry.ref,
      installCommand: `xpscapes pkg add ${entry.ref}`,
      installed: true,
      source: 'installed',
    }))

    const installedRefs = new Set<string>()
    for (const item of installed) {
      installedRefs.add(item.installRef)
      installedRefs.add(item.name)
    }

    // 2. Query active node for hydrated Venue items AND /api/v1/packages (graceful 404 fallback).
    const explore = await this.localNode.fetchExplore(target)
    const venuePackages = venuesToDesktopLibraryPackages(explore.venues)

    let nodePackages: DesktopLibraryPackage[] = []
    let activeOrigin = explore.activeNodeUrl
    let reachable = explore.reachable

    const originsToProbe = activeOrigin
      ? [activeOrigin]
      : [target.primaryUrl, ...target.fallbackUrls].filter((u): u is string => typeof u === 'string' && u.length > 0)

    if (!(target.mode === 'local' && !this.localNode.isRunning())) {
      for (const candidate of originsToProbe) {
        const res = await fetchNodeJsonStrict(candidate, '/api/v1/packages')
        if (res.status === 'ok') {
          reachable = true
          activeOrigin = candidate
          const rawList = Array.isArray(res.data.packages)
            ? res.data.packages
            : Array.isArray(res.data.items)
              ? res.data.items
              : []
          nodePackages = rawList
            .map((entry) => sanitizeRemotePackage(entry))
            .filter((item): item is DesktopLibraryPackage => item !== null)
          break
        }
        if (res.status === 'not-found') {
          // Node is reachable (or already answered explore) and simply does not yet expose /api/v1/packages.
          break
        }
      }
    }

    const available = mergeDesktopLibraryPackages(venuePackages, nodePackages, installedRefs)
    const venues = explore.venues.map((v) => ({
      id: v.venue ?? v.id,
      title: v.title,
      count: v.items.filter((i) => i.kind !== 'scape').length,
    }))

    return {
      reachable,
      mode: target.mode,
      label: target.label,
      activeNodeUrl: activeOrigin,
      activeFolderPath,
      localManifest,
      installed,
      available,
      attributions,
      venues,
      fetchedAt,
      ...(explore.note ? { note: explore.note } : {}),
    }
  }

  async fetchPrompts(target: ActiveNodeTarget): Promise<DesktopPromptsSnapshot> {
    const fetchedAt = new Date().toISOString()
    const local = await readPrivatePromptFile(this.promptsPath)

    const explore = await this.localNode.fetchExplore(target)
    const venuePrompts = venuesToDesktopPrompts(explore.venues)

    let nodePrompts: DesktopPromptEntry[] = []
    let activeOrigin = explore.activeNodeUrl
    let reachable = explore.reachable

    const originsToProbe = activeOrigin
      ? [activeOrigin]
      : [target.primaryUrl, ...target.fallbackUrls].filter((u): u is string => typeof u === 'string' && u.length > 0)

    if (!(target.mode === 'local' && !this.localNode.isRunning())) {
      for (const candidate of originsToProbe) {
        const res = await fetchNodeJsonStrict(candidate, '/api/v1/prompts')
        if (res.status === 'ok') {
          reachable = true
          activeOrigin = candidate
          const rawList = Array.isArray(res.data.prompts)
            ? res.data.prompts
            : Array.isArray(res.data.items)
              ? res.data.items
              : []
          nodePrompts = rawList
            .map((entry) => sanitizeRemotePrompt(entry))
            .filter((item): item is DesktopPromptEntry => item !== null)
          break
        }
        if (res.status === 'not-found') {
          break
        }
      }
    }

    const seen = new Set<string>()
    const channel: DesktopPromptEntry[] = []
    for (const item of [...venuePrompts, ...nodePrompts]) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      channel.push(item)
    }

    return {
      reachable,
      mode: target.mode,
      label: target.label,
      activeNodeUrl: activeOrigin,
      local,
      channel,
      activeTry: this.activeTry,
      fetchedAt,
      ...(explore.note ? { note: explore.note } : {}),
    }
  }

  async createLocalPrompt(body: Record<string, unknown>): Promise<DesktopPromptEntry> {
    let valid
    try {
      valid = validateDesktopPromptInput(body)
    } catch (error) {
      throw new DesktopHttpError(400, error instanceof Error ? error.message : 'Invalid prompt input.')
    }

    return this.enqueueWrite(async () => {
      const existing = await readPrivatePromptFile(this.promptsPath)
      if (existing.length >= MAX_LOCAL_PROMPTS) {
        throw new DesktopHttpError(400, `Local prompt notebook is full (maximum ${MAX_LOCAL_PROMPTS} entries).`)
      }
      const entry: DesktopPromptEntry = {
        id: `local-${randomBytes(8).toString('hex')}`,
        title: valid.title,
        text: valid.text,
        tags: valid.tags,
        skills: valid.skills,
        packages: valid.packages,
        visibility: valid.visibility,
        authorLabel: 'You (Local Notebook)',
        authorId: null,
        channelTitle: null,
        attachment: null,
        createdAt: new Date().toISOString(),
        source: 'local',
      }
      await writePrivatePromptFileAtomic(this.promptsPath, [entry, ...existing])
      return entry
    })
  }

  async deleteLocalPrompt(id: string): Promise<boolean> {
    if (!LOCAL_PROMPT_ID_RE.test(id)) {
      throw new DesktopHttpError(400, 'Invalid prompt identifier.')
    }
    return this.enqueueWrite(async () => {
      const existing = await readPrivatePromptFile(this.promptsPath)
      const next = existing.filter((item) => item.id !== id)
      if (next.length === existing.length) return false
      await writePrivatePromptFileAtomic(this.promptsPath, next)
      return true
    })
  }
}
