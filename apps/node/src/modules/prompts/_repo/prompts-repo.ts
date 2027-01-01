import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { ensureDir, safeJoin, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { PROMPT_ID_RE, type PromptRecord, type SignedPromptStatement } from '../_domain/prompt.ts'

export type StoredPrompt = {
  readonly id: string
  readonly statementId: string
  readonly record: PromptRecord
  readonly statement: SignedPromptStatement
  readonly savedAt: string
}

const FILE_RE = /^[a-f0-9]{64}\.json$/
const MAX_STORED_PROMPTS = 10_000
const MAX_STORED_PROMPT_FILE_BYTES = 256 * 1024

function readRegularJsonBounded<T>(filePath: string, maxBytes: number): T | null {
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ELOOP') return null
    throw error
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > maxBytes) return null
    const raw = readFileSync(fd, 'utf8')
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

export class PromptsRepo {
  readonly dir: string
  private readonly cache = new Map<string, StoredPrompt>()

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'prompts')
    ensureDir(this.dir, 0o700)
    this.reload()
  }

  private promptPath(promptId: string): string {
    if (!PROMPT_ID_RE.test(promptId)) {
      throw new HttpError(400, 'Prompt ID must be formatted as prompt1:<64 hex>.')
    }
    const hex = promptId.slice('prompt1:'.length)
    return safeJoin(this.dir, `${hex}.json`)
  }

  /** Bounded, symlink-safe reload from `dataDir/prompts/` on startup. */
  reload(): void {
    this.cache.clear()
    const dirStat = lstatSync(this.dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Prompts storage directory ${this.dir} must be a real directory.`)
    }
    const files = readdirSync(this.dir).toSorted()
    let loaded = 0
    for (const file of files) {
      if (loaded >= MAX_STORED_PROMPTS) break
      if (!FILE_RE.test(file)) continue
      const fullPath = safeJoin(this.dir, file)
      let st
      try {
        st = lstatSync(fullPath)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STORED_PROMPT_FILE_BYTES) continue
      const expectedId = 'prompt1:' + file.slice(0, -5)
      const stored = readRegularJsonBounded<StoredPrompt>(fullPath, MAX_STORED_PROMPT_FILE_BYTES)
      if (!stored || stored.id !== expectedId || stored.record?.visibility !== 'venue') {
        continue
      }
      this.cache.set(expectedId, stored)
      loaded += 1
    }
  }

  get(promptId: string): StoredPrompt | null {
    const file = this.promptPath(promptId)
    const cached = this.cache.get(promptId)
    if (cached) return cached
    const onDisk = readRegularJsonBounded<StoredPrompt>(file, MAX_STORED_PROMPT_FILE_BYTES)
    if (onDisk?.id === promptId && onDisk.record?.visibility === 'venue') {
      this.cache.set(promptId, onDisk)
      return onDisk
    }
    return null
  }

  save(stored: StoredPrompt): void {
    const file = this.promptPath(stored.id)
    if (existsSync(file)) {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new HttpError(500, 'Refusing to overwrite symlink or non-regular prompt file.')
      }
    }
    writeJsonAtomic(file, stored, 0o600)
    this.cache.set(stored.id, stored)
  }

  delete(promptId: string): boolean {
    const file = this.promptPath(promptId)
    const hadCache = this.cache.delete(promptId)
    if (!existsSync(file)) return hadCache
    rmSync(file, { force: true })
    return true
  }

  list(): StoredPrompt[] {
    return [...this.cache.values()]
  }
}
