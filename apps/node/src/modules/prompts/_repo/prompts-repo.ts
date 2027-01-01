import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { ensureDir, safeJoin } from '../../../lib/atomic-fs.ts'
import { HttpError } from '../../../lib/http.ts'
import { PROMPT_ID_RE, type PromptRecord, type SignedPromptStatement } from '../_domain/prompt.ts'

const STMT_ID_RE = /^stmt1:[0-9a-f]{64}$/

export type StoredPrompt = {
  readonly id: string
  readonly prompt: string
  readonly record: PromptRecord
  readonly statement: SignedPromptStatement
  readonly savedAt: string
}

const FILE_RE = /^[a-f0-9]{64}\.json$/
export const MAX_STORED_PROMPTS = 10_000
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

function writeJsonAtomicStrict(filePath: string, value: unknown): void {
  const dir = dirname(filePath)
  ensureDir(dir, 0o700)
  const payload = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
  const tempPath = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  let fd: number | undefined
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    writeFileSync(fd, payload)
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tempPath, filePath)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error during cleanup
      }
    }
    rmSync(tempPath, { force: true })
    throw error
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
      const expectedPromptId = 'prompt1:' + file.slice(0, -5)
      const stored = readRegularJsonBounded<StoredPrompt>(fullPath, MAX_STORED_PROMPT_FILE_BYTES)
      if (
        !stored ||
        typeof stored.id !== 'string' ||
        !STMT_ID_RE.test(stored.id) ||
        stored.prompt !== expectedPromptId ||
        stored.record?.visibility !== 'venue'
      ) {
        continue
      }
      this.cache.set(expectedPromptId, stored)
      loaded += 1
    }
  }

  get(promptId: string): StoredPrompt | null {
    this.promptPath(promptId)
    return this.cache.get(promptId) ?? null
  }

  save(stored: StoredPrompt): void {
    const promptId = stored.prompt
    const file = this.promptPath(promptId)
    if (!this.cache.has(promptId) && this.cache.size >= MAX_STORED_PROMPTS) {
      throw new HttpError(503, 'Node storage limit reached.')
    }
    if (existsSync(file)) {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new HttpError(500, 'Refusing to overwrite symlink or non-regular prompt file.')
      }
    }
    writeJsonAtomicStrict(file, stored)
    this.cache.set(promptId, stored)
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
