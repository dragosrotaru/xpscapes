import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { STATEMENT, matching } from '../../shared/_domain/shape.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { jsonText, readJson, writeWhole } from '../../shared/_services/files.ts'

/**
 * The numbered places that this reader accepted, in `inbox/state.json` of the private folder:
 * `{ "acceptedSlots": { "<grant ID>/<number>": "<stmt1 ID>" } }`. The companion app owns the other fields of
 * the file. This file keeps them as they are.
 */

const MAX_STATE = 4 * 1024 * 1024
const MAX_SLOTS = 100_000
const SLOT = /^stmt1:[0-9a-f]{64}\/[1-9][0-9]{0,15}$/

export type Slots = {
  /** The accepted places: the key is `<grant ID>/<number>`, the value is the ID of the work. */
  accepted: Map<string, string>
  /** The other fields of the file, unchanged. */
  rest: Record<string, unknown>
}

export function slotsFile(home: string): string {
  return join(home, 'inbox', 'state.json')
}

/** The folder of the file must be a real folder, not a link to another place. */
function checkFolder(home: string): void {
  for (const path of [home, join(home, 'inbox')]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Failure(`${path} is not a plain folder. Move it away and try again.`)
  }
}

/** Reads the accepted places. An absent file is an empty map. */
export function readSlots(home: string): Slots {
  checkFolder(home)
  const path = slotsFile(home)
  if (!lstatSync(path, { throwIfNoEntry: false })) return { accepted: new Map(), rest: {} }
  try {
    const state = readJson(path, MAX_STATE, 'inbox state')
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw Error('An object is needed.')
    const { acceptedSlots, ...rest } = state as Record<string, unknown>
    return { accepted: readMap(acceptedSlots), rest }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The inbox state ${path} cannot be read: ${reason(error)}`)
  }
}

function readMap(input: unknown): Map<string, string> {
  const accepted = new Map<string, string>()
  if (input === undefined) return accepted
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('acceptedSlots must be an object.')
  const entries = Object.entries(input)
  if (entries.length > MAX_SLOTS) throw Error(`acceptedSlots has more than ${MAX_SLOTS} places.`)
  for (const [slot, id] of entries) {
    if (!SLOT.test(slot)) throw Error('A place in acceptedSlots does not have the right form.')
    accepted.set(slot, matching(id, 'A work in acceptedSlots', STATEMENT))
  }
  return accepted
}

/** Writes the accepted places back in one step and keeps every other field of the file. */
export function writeSlots(home: string, slots: Slots): void {
  checkFolder(home)
  const acceptedSlots = Object.fromEntries([...slots.accepted].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  writeWhole(slotsFile(home), jsonText({ ...slots.rest, acceptedSlots }))
}
