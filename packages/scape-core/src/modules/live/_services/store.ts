import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
  type Stats,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, extname, join } from 'node:path'
import { EXTENSION, FILE_TYPES, NAME, contentPath } from '../../scape/_services/content.ts'
import {
  LABEL,
  MAX_LINE,
  SESSION_NAMES,
  formatRecord,
  isRecordText,
  isSessionName,
  parseRecord,
  summary,
  type EditRecord,
  type SessionName,
  type Writer,
} from '../_domain/history.ts'

export type Live = {
  /** The session words that have a valid file. Never throws. */
  session(): Record<string, string>
  /** Sets or (value null) clears a session word. `changed` is false when the file already says so. */
  setSession(name: SessionName, value: string | null): { changed: boolean }

  /** PUT: writes the entry. `create`: refuse when the file exists. */
  writeEntry(
    name: string,
    text: string,
    writer: Writer,
    options?: { create?: boolean },
  ): { status: 'written' | 'exists' | 'media'; text?: string }
  /** PATCH: writes `after` only when the entry is `before` now and each `expected` entry has its text now. `current` is the text of the entry now on a conflict (null: no file). */
  editEntry(
    name: string,
    before: string,
    after: string,
    expected: Readonly<Record<string, string>>,
    writer: Writer,
  ): { status: 'written'; text: string } | { status: 'conflict'; current: string | null }
  removeEntry(name: string, writer: Writer): { removed: boolean }

  /** A watcher saw this text of an entry (null: the file is gone). `previous` is the text that the caller knew before, when it knew one. Appends a `file` record unless the last record of the name already has this text. Never throws: a fault gives undefined. */
  observeEntry(name: string, previous?: string | null): EditRecord | undefined
  /** A watcher saw a media file change. Never throws. */
  observeMedia(name: string, size: number | null): EditRecord | undefined

  /** Records in ascending order, with no `text` and no `base`: the last `limit` (default 50, at most 500) with `n < before`. Never throws. */
  history(options?: { limit?: number; before?: number }): { records: EditRecord[]; more: boolean }
  /** The full records with `n > after`, in ascending order, for a reader of the whole log (the sign step). Never throws. */
  records(after?: number): EditRecord[]
  /** The text with this hash, or undefined. The hash of the text is checked. Never throws. */
  text(hash: string): string | undefined
  /** Takes back record `n` with a new edit. */
  undo(
    n: number,
    writer: Writer,
  ):
    | { status: 'done'; record: EditRecord; text: string | null }
    | { status: 'no-record' | 'not-an-edit' | 'changed' | 'no-text' }
  /** After a release is signed: a mark in the log. */
  markRelease(id: string, manifest: string, writer: Writer): EditRecord
}

/** The name of the live folder: `.scape-live`. */
export const LIVE_FOLDER = '.scape-live'

const NOT_PLAIN = 'the live folder is not a plain folder'
/** A writer waits this long for the lock, then gives up with `busy`. */
const LOCK_WAIT = 5000
/** A lock folder older than this is stale, also when its owner process still runs. */
const LOCK_STALE = 10_000
/**
 * A record can have a number of at most the number before it plus this. The store gives each record the next
 * number. The room is for a log from which a person removed lines by hand: its later records stay. A line that
 * a program wrote by hand with a very large number is not a record, so it cannot use up the numbers.
 */
const NUMBER_ROOM = 2 ** 20
/** A watcher waits this long for the lock. A change that it could not record gets a catch-up record later. */
const WATCH_WAIT = 300
/** A file of an entry that is longer than this is a text that the store cannot hold. */
const MAX_FILE = 1024 * 1024
const MAX_SESSION = 1024
const CHUNK = 1024 * 1024
const HASH = /^sha256:[0-9a-f]{64}$/
const RELEASE_ID = /^stmt1:[0-9a-f]{64}$/
// O_NONBLOCK: an open of a FIFO returns at once, and the fstat check then refuses it.
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const APPEND = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW

type Place = { start: number; length: number }
/** The file of an entry now. `hash` is null when there is no file or the store cannot hold its text. */
type Disk = { exists: boolean; raw: string; text: string | null; hash: string | null }
type Fields = Omit<EditRecord, 'v' | 'n' | 'time'>

const sleeper = new Int32Array(new SharedArrayBuffer(4))
const utf8 = new TextDecoder('utf-8', { fatal: true })

function pause() {
  Atomics.wait(sleeper, 0, 0, 2 + Math.floor(Math.random() * 4))
}

function code(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function digest(text: string) {
  return 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Opens with O_NOFOLLOW. A link gives ELOOP, which is the error of a folder that is not plain. */
function openPlain(path: string, flags: number, mode?: number) {
  let fd: number
  try {
    fd = openSync(path, flags, mode)
  } catch (error) {
    if (code(error) === 'ELOOP') throw new Error(NOT_PLAIN, { cause: error })
    throw error
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd)
    throw new Error(NOT_PLAIN)
  }
  return fd
}

function checkName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('bad name')
}

function checkText(text: unknown) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!isRecordText(trimmed)) throw new Error('bad text')
  return trimmed
}

function checkWriter(writer: Writer) {
  if (!writer || typeof writer !== 'object' || !['live', 'tool', 'file'].includes(writer.via))
    throw new Error('bad writer')
  if (writer.by !== null && (typeof writer.by !== 'string' || !LABEL.test(writer.by))) throw new Error('bad label')
}

/** The file of an entry. A thing that is not a plain file (a FIFO, a folder, a link) is a bad path. */
function readDisk(path: string): Disk {
  let fd: number
  try {
    fd = openSync(path, READ)
  } catch (error) {
    if (code(error) === 'ENOENT') return { exists: false, raw: '', text: null, hash: null }
    if (code(error) === 'ELOOP') throw new Error('bad path', { cause: error })
    throw error
  }
  let bytes: Buffer
  try {
    if (!fstatSync(fd).isFile()) throw new Error('bad path')
    bytes = readFileSync(fd)
  } finally {
    closeSync(fd)
  }
  const raw = bytes.toString('utf8')
  if (bytes.length > MAX_FILE) return { exists: true, raw, text: null, hash: null }
  try {
    utf8.decode(bytes)
  } catch {
    return { exists: true, raw, text: null, hash: null }
  }
  const text = raw.trim()
  return isRecordText(text)
    ? { exists: true, raw, text, hash: digest(text) }
    : { exists: true, raw, text: null, hash: null }
}

/** undefined when nothing is at the path. A link to a folder is not a folder. */
function isFolder(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  return info ? info.isDirectory() : undefined
}

function makeDir(path: string) {
  try {
    mkdirSync(path)
  } catch (error) {
    if (code(error) !== 'EEXIST') throw error
  }
  if (!lstatSync(path).isDirectory()) throw new Error(NOT_PLAIN)
}

/** A media file with the same folder and base name, with any letter case of the extension. */
function hasMedia(path: string) {
  const base = basename(path, EXTENSION)
  let items: string[]
  try {
    items = readdirSync(dirname(path))
  } catch {
    return false
  }
  return items.some((item) => {
    const extension = extname(item)
    return (
      extension !== '' &&
      item.slice(0, -extension.length) === base &&
      Object.hasOwn(FILE_TYPES, extension.toLowerCase())
    )
  })
}

/** The bytes of a PUT of the player: the trimmed text and one line break. */
function writeFile(path: string, text: string, create = false) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text + '\n', { flag: create ? 'wx' : 'w' })
}

/** `live`: the path of `.scape-live`. `content`: the path of the content folder. Makes no folder until the first write. */
export function openLive(paths: { live: string; content: string; now?: () => Date }): Live {
  const { live, content } = paths
  const now = paths.now ?? (() => new Date())
  const log = join(live, 'history.ndjson')
  const lockPath = join(live, 'lock')
  const breakPath = join(live, 'lock.break')
  const sessionDir = join(live, 'session')
  const lookDir = join(sessionDir, 'look')

  // A cache of the log. `sync` brings it up to date with the bytes on disk.
  let logId = ''
  let offset = 0
  let tail = false
  /** The `n` of a valid record in the bytes after the last line break: the next append closes that line. */
  let pending = 0
  let maxN = 0
  /** The last line that `index` took. `sync` reads it again to see a log that was written again in place. */
  let lastPlace: (Place & { n: number }) | undefined
  const order: number[] = []
  const places = new Map<number, Place>()
  const lastAfter = new Map<string, string | null>()
  const texts = new Map<string, Place>()

  function reset() {
    logId = ''
    offset = 0
    tail = false
    pending = 0
    maxN = 0
    lastPlace = undefined
    order.length = 0
    places.clear()
    lastAfter.clear()
    texts.clear()
  }

  function isPlain() {
    try {
      const top = lstatSync(live, { throwIfNoEntry: false })
      if (!top) return true
      if (!top.isDirectory()) return false
      const session = isFolder(sessionDir)
      if (session === false || (session && isFolder(lookDir) === false)) return false
      const history = lstatSync(log, { throwIfNoEntry: false })
      if (history && !history.isFile()) return false
      return isFolder(lockPath) !== false
    } catch {
      return false
    }
  }
  function assertPlain() {
    if (!isPlain()) throw new Error(NOT_PLAIN)
  }

  function makeFolder() {
    assertPlain()
    makeDir(live)
    try {
      writeFileSync(join(live, '.gitignore'), '*\n', { flag: 'wx' })
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error
    }
  }

  function ownerAlive(): boolean {
    let fd: number
    try {
      fd = openSync(join(lockPath, 'owner'), READ)
    } catch {
      // The owner writes its file just after it makes the folder. The age decides.
      return true
    }
    try {
      const buffer = Buffer.alloc(32)
      const count = readSync(fd, buffer, 0, buffer.length, 0)
      const text = buffer.subarray(0, count).toString('utf8').trim()
      if (!/^\d{1,10}$/.test(text)) return true
      const pid = Number(text)
      if (pid < 1) return true
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return code(error) !== 'ESRCH'
      }
    } finally {
      closeSync(fd)
    }
  }

  /**
   * Renames the lock folder `info` aside and removes it. The folder `lock.break` lets one process at a time
   * check and rename: without it, a breaker that checked an old lock could rename the new lock of another
   * breaker. Gives false when another process has `lock.break` now.
   */
  function putAside(info: Stats): boolean {
    try {
      mkdirSync(breakPath)
    } catch (error) {
      if (code(error) !== 'EEXIST') return true
      // A process that stopped between its mkdir and its rm left the folder.
      const other = lstatSync(breakPath, { throwIfNoEntry: false })
      if (other?.isDirectory() && Date.now() - other.mtimeMs > LOCK_STALE)
        rmSync(breakPath, { recursive: true, force: true })
      return false
    }
    let aside: string | undefined = join(live, `lock.old.${process.pid}.${randomBytes(6).toString('hex')}`)
    try {
      const again = lstatSync(lockPath, { throwIfNoEntry: false })
      if (!again || again.ino !== info.ino || again.dev !== info.dev) aside = undefined
      else renameSync(lockPath, aside)
    } catch {
      aside = undefined
    } finally {
      rmSync(breakPath, { recursive: true, force: true })
    }
    if (aside) rmSync(aside, { recursive: true, force: true })
    return true
  }

  function withLock<T>(work: () => T, wait = LOCK_WAIT): T {
    makeFolder()
    const start = Date.now()
    for (;;) {
      try {
        mkdirSync(lockPath)
        break
      } catch (error) {
        if (code(error) !== 'EEXIST') throw error
      }
      const info = lstatSync(lockPath, { throwIfNoEntry: false })
      if (info && !info.isDirectory()) throw new Error(NOT_PLAIN)
      if (info && (Date.now() - info.mtimeMs > LOCK_STALE || !ownerAlive()) && putAside(info)) continue
      if (Date.now() - start > wait) throw new Error('busy')
      pause()
    }
    const held = lstatSync(lockPath)
    try {
      writeFileSync(join(lockPath, 'owner'), process.pid + '\n', { flag: 'wx' })
      return work()
    } finally {
      // Another process can break a lock that we held too long. Remove only our own folder.
      const until = Date.now() + LOCK_WAIT
      while (!putAside(held) && Date.now() < until) pause()
    }
  }

  function index(start: number, bytes: Buffer) {
    if (bytes.length > MAX_LINE) return
    let line: string
    try {
      line = utf8.decode(bytes)
    } catch {
      return
    }
    const record = parseRecord(line)
    // A line with an `n` that is not larger than all before it is a copy or a hand edit: skip it. So is a line
    // with an `n` far above the number before it: see NUMBER_ROOM.
    if (!record || record.n <= maxN || record.n > maxN + NUMBER_ROOM) return
    const place = { start, length: bytes.length }
    maxN = record.n
    lastPlace = { ...place, n: record.n }
    order.push(record.n)
    places.set(record.n, place)
    if (record.kind !== 'entry') return
    lastAfter.set(record.name, record.after)
    if (record.text !== undefined && !texts.has(record.after!) && digest(record.text) === record.after)
      texts.set(record.after!, place)
    if (record.base !== undefined && !texts.has(record.before!) && digest(record.base) === record.before)
      texts.set(record.before!, place)
  }

  /** Reads the complete lines that were appended since the last read. Throws when the log is not a plain file. */
  function sync() {
    let fd: number
    try {
      fd = openPlain(log, READ)
    } catch (error) {
      if (code(error) === 'ENOENT') {
        reset()
        return
      }
      throw error
    }
    try {
      const info = fstatSync(fd)
      const id = `${info.dev}:${info.ino}`
      if (id !== logId || info.size < offset || !sameLine(fd)) {
        reset()
        logId = id
      }
      const chunk = Buffer.alloc(Math.min(CHUNK, Math.max(1, info.size - offset)))
      let position = offset
      let lineStart = offset
      let pieces: Buffer[] = []
      let pieceLength = 0
      let skipping = false
      while (position < info.size) {
        const count = readSync(fd, chunk, 0, Math.min(chunk.length, info.size - position), position)
        if (count === 0) break
        let from = 0
        for (;;) {
          const end = chunk.subarray(0, count).indexOf(10, from)
          if (end === -1) {
            if (!skipping) {
              pieces.push(Buffer.from(chunk.subarray(from, count)))
              pieceLength += count - from
              if (pieceLength > MAX_LINE) {
                skipping = true
                pieces = []
              }
            }
            break
          }
          if (!skipping) index(lineStart, Buffer.concat([...pieces, chunk.subarray(from, end)]))
          lineStart = position + end + 1
          pieces = []
          pieceLength = 0
          skipping = false
          from = end + 1
        }
        position += count
      }
      offset = lineStart
      tail = position > lineStart
      pending = 0
      if (tail && !skipping) {
        try {
          pending = parseRecord(utf8.decode(Buffer.concat(pieces)))?.n ?? 0
        } catch {
          pending = 0
        }
        // The same rule as for a whole line.
        if (pending > maxN + NUMBER_ROOM) pending = 0
      }
    } finally {
      closeSync(fd)
    }
  }

  /** False when the last line that `index` took is no longer at its place: the file was written again. */
  function sameLine(fd: number) {
    if (!lastPlace) return true
    const buffer = Buffer.alloc(lastPlace.length)
    if (readSync(fd, buffer, 0, lastPlace.length, lastPlace.start) !== lastPlace.length) return false
    return parseRecord(buffer.toString('utf8'))?.n === lastPlace.n
  }

  /** The records `n` from their places. A place that now holds another record gives undefined. */
  function readAt(wanted: number[]): (EditRecord | undefined)[] {
    if (!wanted.length) return []
    const fd = openPlain(log, READ)
    try {
      const info = fstatSync(fd)
      if (`${info.dev}:${info.ino}` !== logId) return wanted.map(() => undefined)
      return wanted.map((n) => {
        const place = places.get(n)
        if (!place) return undefined
        const buffer = Buffer.alloc(place.length)
        if (readSync(fd, buffer, 0, place.length, place.start) !== place.length) return undefined
        const record = parseRecord(buffer.toString('utf8'))
        return record?.n === n ? record : undefined
      })
    } finally {
      closeSync(fd)
    }
  }

  function textOf(hash: string): string | undefined {
    const place = texts.get(hash)
    if (!place) return undefined
    const fd = openPlain(log, READ)
    let record: EditRecord | undefined
    try {
      const buffer = Buffer.alloc(place.length)
      if (readSync(fd, buffer, 0, place.length, place.start) === place.length)
        record = parseRecord(buffer.toString('utf8'))
    } finally {
      closeSync(fd)
    }
    if (!record) return undefined
    const value = record.after === hash ? record.text : record.before === hash ? record.base : undefined
    return value !== undefined && digest(value) === hash ? value : undefined
  }

  /** One `writeSync` of one line. Call inside the lock, after `sync`. */
  function append(fields: Fields): EditRecord {
    const line = formatRecord({ v: 1, n: Math.max(maxN, pending) + 1, time: now().toISOString(), ...fields })
    // A writer that stopped in the middle of a line left bytes with no line break. Close that line first.
    const bytes = Buffer.from((tail ? '\n' : '') + line + '\n', 'utf8')
    const fd = openPlain(log, APPEND, 0o644)
    try {
      if (writeSync(fd, bytes) !== bytes.length) throw new Error('could not write the history')
    } finally {
      closeSync(fd)
    }
    sync()
    return parseRecord(line)!
  }

  function pathOf(name: unknown) {
    checkName(name)
    const path = contentPath(content, name + EXTENSION)
    if (!path) throw new Error('bad path')
    return path
  }

  /** Records first, the file second: a watcher that sees the file then finds its record. */
  function commit(
    name: string,
    path: string,
    disk: Disk,
    after: string | null,
    writer: Writer,
    undoes: number | undefined,
    write: () => void,
  ): EditRecord | undefined {
    // The file holds a text that no record can hold (not UTF-8, or too long). A write over it or a removal
    // would lose that text, and the record would say that there was no file. So the store does neither: a
    // person or a program changes such a file itself.
    if (disk.exists && disk.hash === null) throw new Error('cannot hold')
    const before = disk.hash
    if (lastAfter.has(name) && lastAfter.get(name) !== before) {
      append({
        kind: 'entry',
        name,
        before: lastAfter.get(name)!,
        after: before,
        via: 'file',
        by: null,
        text: disk.text ?? undefined,
      })
    }
    const afterHash = after === null ? null : digest(after)
    let record: EditRecord | undefined
    if (afterHash !== before) {
      record = append({
        kind: 'entry',
        name,
        before,
        after: afterHash,
        via: writer.via,
        by: writer.by,
        undoes,
        text: after ?? undefined,
        base: before !== null && !texts.has(before) ? disk.text! : undefined,
      })
    }
    try {
      write()
    } catch (error) {
      // The record says a write that did not happen. A catch-up record makes the last record the disk again.
      let found: Disk | undefined
      try {
        found = readDisk(path)
      } catch {
        found = undefined
      }
      if (found && lastAfter.has(name) && lastAfter.get(name) !== found.hash)
        append({
          kind: 'entry',
          name,
          before: lastAfter.get(name)!,
          after: found.hash,
          via: 'file',
          by: null,
          text: found.text ?? undefined,
        })
      throw error
    }
    return record
  }

  function readSession(name: SessionName): string | undefined {
    let fd: number
    try {
      fd = openSync(join(sessionDir, name + EXTENSION), READ)
    } catch {
      return undefined
    }
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.size > MAX_SESSION) return undefined
      const buffer = Buffer.alloc(info.size)
      const count = readSync(fd, buffer, 0, info.size, 0)
      const value = utf8.decode(buffer.subarray(0, count)).trim()
      return NAME.test(value) ? value : undefined
    } catch {
      return undefined
    } finally {
      closeSync(fd)
    }
  }

  return {
    session() {
      const words: Record<string, string> = {}
      try {
        if (!isPlain()) return words
        for (const name of SESSION_NAMES) {
          const value = readSession(name)
          if (value !== undefined) words[name] = value
        }
      } catch {
        return {}
      }
      return words
    },

    setSession(name, value) {
      if (!isSessionName(name)) throw new Error('bad name')
      if (value !== null && (typeof value !== 'string' || !NAME.test(value))) throw new Error('bad name')
      return withLock(() => {
        const current = readSession(name) ?? null
        const path = join(sessionDir, name + EXTENSION)
        if (value === null) {
          if (isPlain() && lstatSync(path, { throwIfNoEntry: false })) rmSync(path, { force: true })
          return { changed: current !== null }
        }
        if (current === value) return { changed: false }
        makeDir(sessionDir)
        if (name.startsWith('look/')) makeDir(lookDir)
        // A rename replaces a file that is not plain (a link) and never writes through it.
        const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}`)
        writeFileSync(temp, value + '\n', { flag: 'wx', mode: 0o644 })
        try {
          renameSync(temp, path)
        } catch (error) {
          rmSync(temp, { force: true })
          throw error
        }
        return { changed: true }
      })
    },

    writeEntry(name, text, writer, options) {
      const path = pathOf(name)
      const after = checkText(text)
      checkWriter(writer)
      const create = options?.create === true
      return withLock(() => {
        sync()
        if (hasMedia(path)) return { status: 'media' as const }
        const disk = readDisk(path)
        if (create && disk.exists) return { status: 'exists' as const }
        try {
          commit(name, path, disk, after, writer, undefined, () => writeFile(path, after, create))
        } catch (error) {
          // A program that does not take the lock made the file between the read and the write.
          if (code(error) === 'EEXIST') return { status: 'exists' as const }
          throw error
        }
        return { status: 'written' as const, text: after }
      })
    },

    editEntry(name, before, after, expected, writer) {
      const path = pathOf(name)
      const text = checkText(after)
      // A checked edit never empties an entry. A plain write can, as it always could.
      if (!text) throw new Error('bad text')
      if (typeof before !== 'string') throw new Error('bad text')
      if (!expected || typeof expected !== 'object') throw new Error('bad text')
      const others = Object.entries(expected)
      for (const [key, value] of others) {
        checkName(key)
        if (typeof value !== 'string') throw new Error('bad text')
      }
      checkWriter(writer)
      return withLock(() => {
        sync()
        const disk = readDisk(path)
        if (!disk.exists) return { status: 'conflict' as const, current: null }
        const current = disk.raw.trim()
        if (current !== before) return { status: 'conflict' as const, current }
        for (const [key, value] of others) {
          const other = contentPath(content, key + EXTENSION)
          let found: Disk | undefined
          try {
            found = other ? readDisk(other) : undefined
          } catch {
            found = undefined
          }
          if (!found?.exists || found.raw.trim() !== value) return { status: 'conflict' as const, current }
        }
        const raw = disk.raw
        commit(name, path, disk, text, writer, undefined, () =>
          writeFileSync(
            path,
            raw.slice(0, raw.length - raw.trimStart().length) + text + raw.slice(raw.trimEnd().length),
          ),
        )
        return { status: 'written' as const, text }
      })
    },

    removeEntry(name, writer) {
      const path = pathOf(name)
      checkWriter(writer)
      return withLock(() => {
        sync()
        const disk = readDisk(path)
        commit(name, path, disk, null, writer, undefined, () => rmSync(path, { force: true }))
        return { removed: disk.exists }
      })
    },

    observeEntry(name, previous) {
      try {
        if (typeof name !== 'string' || !NAME.test(name)) return undefined
        const old = typeof previous === 'string' && isRecordText(previous.trim()) ? previous.trim() : undefined
        return withLock(() => {
          sync()
          // The disk decides, not a text that the caller read before the lock. Another writer can have written
          // in between: its record is in the log already, and the text of the caller is then an older one.
          const disk = readDisk(pathOf(name))
          // A text that the store cannot hold gives no record.
          if (disk.exists && disk.text === null) return undefined
          const after = disk.hash
          const known = lastAfter.has(name)
          if (known && lastAfter.get(name) === after) return undefined
          const before = known ? lastAfter.get(name)! : old !== undefined ? digest(old) : null
          if (before === after) return undefined
          return append({
            kind: 'entry',
            name,
            before,
            after,
            via: 'file',
            by: null,
            text: disk.text ?? undefined,
            base:
              before !== null && !texts.has(before) && old !== undefined && digest(old) === before ? old : undefined,
          })
        }, WATCH_WAIT)
      } catch {
        return undefined
      }
    },

    observeMedia(name, size) {
      try {
        if (!NAME.test(name)) return undefined
        if (size !== null && (!Number.isSafeInteger(size) || size < 0)) return undefined
        return withLock(() => {
          sync()
          return append({ kind: 'media', name, before: null, after: null, via: 'file', by: null, size })
        })
      } catch {
        return undefined
      }
    },

    history(options = {}) {
      try {
        if (!isPlain()) return { records: [], more: false }
        sync()
        const { limit, before } = options
        const count = Number.isSafeInteger(limit) && limit! >= 1 ? Math.min(limit!, 500) : 50
        const below = Number.isSafeInteger(before) && before! >= 1 ? before! : Infinity
        let end = order.length
        while (end > 0 && order[end - 1]! >= below) end--
        const start = Math.max(0, end - count)
        const records = readAt(order.slice(start, end))
          .filter((record) => record !== undefined)
          .map(summary)
        return { records, more: start > 0 }
      } catch {
        return { records: [], more: false }
      }
    },

    records(after = 0) {
      try {
        if (!isPlain()) return []
        sync()
        return readAt(order.filter((n) => n > after)).filter((record) => record !== undefined)
      } catch {
        return []
      }
    },

    text(hash) {
      try {
        if (typeof hash !== 'string' || !HASH.test(hash) || !isPlain()) return undefined
        sync()
        return textOf(hash)
      } catch {
        return undefined
      }
    },

    undo(n, writer) {
      checkWriter(writer)
      return withLock(() => {
        sync()
        const [target] = Number.isSafeInteger(n) ? readAt([n]) : []
        if (!target) return { status: 'no-record' as const }
        if (target.kind !== 'entry') return { status: 'not-an-edit' as const }
        const path = pathOf(target.name)
        const disk = readDisk(path)
        const same = target.after === null ? !disk.exists : disk.hash === target.after
        if (!same) return { status: 'changed' as const }
        let text: string | null = null
        if (target.before !== null) {
          const found = textOf(target.before)
          if (found === undefined) return { status: 'no-text' as const }
          // A media file took the name after the record: the entry cannot come back.
          if (hasMedia(path)) return { status: 'changed' as const }
          text = found
        }
        const record = commit(target.name, path, disk, text, writer, n, () =>
          text === null ? rmSync(path, { force: true }) : writeFile(path, text),
        )
        return { status: 'done' as const, record: summary(record!), text }
      })
    },

    markRelease(id, manifest, writer) {
      if (typeof id !== 'string' || !RELEASE_ID.test(id)) throw new Error('bad release')
      if (typeof manifest !== 'string' || !HASH.test(manifest)) throw new Error('bad manifest')
      checkWriter(writer)
      return withLock(() => {
        sync()
        return append({
          kind: 'release',
          name: id,
          before: null,
          after: null,
          via: writer.via,
          by: writer.by,
          manifest,
        })
      })
    },
  }
}
