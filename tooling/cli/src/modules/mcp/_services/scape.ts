import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import {
  EXTENSION,
  LIVE_FOLDER,
  contentPath,
  inspect,
  openLive,
  readContent,
  readScape,
  type Live,
  type Writer,
} from '../../../deps.ts'
import { reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { Refusal, type Call } from '../_domain/tools.ts'

/** The largest entry file that the tools read: the same limit as the store. */
const MAX_FILE = 1024 * 1024
// O_NONBLOCK: an open of a FIFO returns at once, and the fstat check then refuses it.
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const utf8 = new TextDecoder('utf-8', { fatal: true })

/** The errors of the file system that a tool reports as a refusal, with the reason for the caller. */
const FILE_ERRORS: Readonly<Record<string, string>> = {
  EACCES: 'there is no permission for a file of the Scape',
  EPERM: 'the system does not permit the change',
  EROFS: 'the folder of the Scape cannot be written',
  ENOSPC: 'the disk is full',
  ENOTDIR: 'a part of the path is a file, not a folder',
  EISDIR: 'a folder has the name of the file',
}

/** The refusal for an error of the store or of the file system. Another error stays as it is. */
function refusal(error: unknown, name?: string): unknown {
  if (error instanceof Refusal) return error
  const message = error instanceof Error ? error.message : ''
  const subject = name === undefined ? 'the entry' : name
  if (message === 'busy') return new Refusal('Another program is writing to this Scape now. Try again in a moment.')
  if (message === 'the live folder is not a plain folder')
    return new Refusal(`${LIVE_FOLDER} in this Scape is not a plain folder, so no edit can be recorded. Check it.`)
  if (message === 'bad path')
    return new Refusal(`The file of ${subject} is not a plain file in content/, or its path goes through a link.`)
  if (message === 'bad name') return new Refusal('Give the name of an entry: lower case words with / between them.')
  if (message === 'bad text')
    return new Refusal('Give a text that is not empty, has at most 65536 characters and is valid Unicode.')
  if (message === 'cannot hold')
    return new Refusal(
      `The file of ${subject} is not UTF-8 text or is too long, so the history cannot keep it. ` +
        'Nothing was changed. Change or remove the file itself.',
    )
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === 'string' && Object.hasOwn(FILE_ERRORS, code))
    return new Refusal(`The change was not made: ${FILE_ERRORS[code]}.`)
  return error
}

function attempt<T>(action: () => T, name?: string): T {
  try {
    return action()
  } catch (error) {
    throw refusal(error, name)
  }
}

/** The text of one entry file, or undefined when there is no file. */
function readEntry(content: string, name: string): string | undefined {
  const path = contentPath(content, name + EXTENSION)
  if (path === undefined) throw new Refusal(`The path of ${name} goes through a link.`)
  let fd: number
  try {
    fd = openSync(path, READ)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    if (code === 'ELOOP') throw new Refusal(`The file of ${name} is a link.`)
    throw refusal(error, name)
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Refusal(`The file of ${name} is not a plain file.`)
    if (info.size > MAX_FILE) throw new Refusal(`The file of ${name} is larger than 1 MiB.`)
    const bytes = Buffer.alloc(info.size)
    let length = 0
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null)
      if (read === 0) break
      length += read
    }
    try {
      return utf8.decode(bytes.subarray(0, length)).trim()
    } catch {
      throw new Refusal(`The file of ${name} is not UTF-8 text.`)
    }
  } finally {
    closeSync(fd)
  }
}

export type ScapeTools = {
  /** Runs one checked call. Throws a `Refusal` for a reason that the caller can act on. */
  call: (call: Call, writer: Writer) => unknown
  live: Live
}

/** The tool actions on one Scape folder. The player can run on the same folder: both use the lock of the store. */
export function scapeTools(root: string, now?: () => Date): ScapeTools {
  const content = join(root, 'content')
  const live = openLive({ live: join(root, LIVE_FOLDER), content, now })

  function header() {
    try {
      return readScape(root)
    } catch (error) {
      throw new Refusal(`scape.pal cannot be read: ${plain(reason(error))}`)
    }
  }

  function folder() {
    try {
      return readContent(content)
    } catch (error) {
      throw new Refusal(`content/ cannot be read: ${plain(reason(error))}`)
    }
  }

  /** The fault of one entry in the texts of the folder now, or null. */
  function faultOf(name: string): string | null {
    try {
      const { texts, assets } = readContent(content)
      let language: 1 | 2 = 1
      try {
        language = readScape(root).language
      } catch {
        // The fault of scape.pal is not the fault of the entry. The first language reads it.
      }
      return inspect(texts, {}, assets, language).entries[name]?.fault ?? null
    } catch {
      return null
    }
  }

  function run(call: Call, writer: Writer): unknown {
    switch (call.tool) {
      case 'scape_read': {
        const { title, language } = header()
        const { texts, assets } = folder()
        const entries: Record<string, string> = {}
        const faults: Record<string, string> = {}
        for (const name of Object.keys(texts).toSorted()) entries[name] = texts[name]!.trim()
        const inventory = inspect(texts, {}, assets, language)
        for (const name of Object.keys(entries)) {
          const fault = inventory.entries[name]?.fault
          if (fault !== undefined) faults[name] = fault
        }
        return { title, language, entries, media: assets.toSorted(), session: live.session(), faults }
      }
      case 'scape_entry_read': {
        const text = readEntry(content, call.name)
        if (text === undefined) throw new Refusal(`The Scape has no entry ${call.name}.`)
        return { name: call.name, text }
      }
      case 'scape_entry_write': {
        const { name } = call
        const done = attempt(() => live.writeEntry(name, call.text, writer, { create: call.create }), name)
        if (done.status === 'exists')
          throw new Refusal(`The entry ${name} exists already. Use scape_entry_edit, or write without create.`)
        if (done.status === 'media') throw new Refusal(`A media file uses the name ${name}. Choose another name.`)
        return { name, status: 'written', fault: faultOf(name) }
      }
      case 'scape_entry_edit': {
        const { name } = call
        const done = attempt(() => live.editEntry(name, call.before, call.after, call.expected, writer), name)
        if (done.status === 'conflict') {
          if (done.current === null) throw new Refusal(`The entry ${name} has no file now. Nothing was changed.`)
          if (done.current === call.before)
            throw new Refusal(`An entry of expected does not have that text now. Nothing was changed.`)
          throw new Refusal(
            `The entry ${name} changed, so nothing was changed; its text now is ${JSON.stringify(done.current)}`,
          )
        }
        return { name, status: 'written', fault: faultOf(name) }
      }
      case 'scape_entry_delete': {
        const { name } = call
        const done = attempt(() => live.removeEntry(name, writer), name)
        return { name, removed: done.removed }
      }
      case 'scape_session_set': {
        const { name, value } = call
        const done = attempt(() => live.setSession(name, value))
        return { name, value, changed: done.changed }
      }
      case 'scape_history':
        return live.history({ limit: call.limit, before: call.before })
      case 'scape_history_text': {
        const text = live.text(call.hash)
        if (text === undefined) throw new Refusal('The history of this Scape holds no text with that hash.')
        return { hash: call.hash, text }
      }
      case 'scape_undo': {
        const done = attempt(() => live.undo(call.record, writer))
        switch (done.status) {
          case 'done':
            return { status: 'done', record: done.record, text: done.text }
          case 'no-record':
            throw new Refusal(`The history has no record ${call.record}.`)
          case 'not-an-edit':
            throw new Refusal(`Record ${call.record} is not an edit of an entry, so it cannot be taken back.`)
          case 'changed':
            throw new Refusal(
              `The entry of record ${call.record} does not hold the text of that record now, so an undo would lose a later change.`,
            )
          case 'no-text':
            throw new Refusal(`The history does not hold the text from before record ${call.record}.`)
        }
      }
    }
  }

  return { call: run, live }
}
