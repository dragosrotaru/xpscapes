/**
 * Scopes: the places whose project has a role.
 *
 * A role project is `software:<name>` or `registry:<name>` (`roleOf`, in `role.ts`). A change of owners of a root
 * place names, in `carryDelegations`, the scope chains that go on. The form of each item uses `roleOf`, and the
 * reader of scopes uses the same function.
 *
 * The records of a scope and their forms are in `scope-records.ts`, the walk of a scope (`followScope`) is in
 * `scope-walk.ts`, the count, the rank and the keep of the heads are in `scope-heads.ts`, and the check of a
 * release under a scope (`verifyScoped`) is in `scope-check.ts`; this module gives them too.
 *
 * This file also holds the forms that every app shares: the checkpoint of a reader, its guard, the name of a folder
 * for an ID, and the one deadline of a registry.
 *
 * All functions here are pure: no clock, no I/O. A time comes in as an argument.
 */
import { parseIsoMs } from '../../../lib/iso.ts'
import { sha256Hex } from '../../../lib/sha256.ts'
import { isScopeTime } from './scope-records.ts'

export { roleOf, type Role } from './role.ts'
export * from './scope-records.ts'
export * from './scope-walk.ts'
export * from './scope-heads.ts'
export * from './scope-check.ts'
export { firstItems } from './scope-head-needs.ts'

/**
 * The last release that a reader accepted for one place: exactly 4 keys. `rotation` is the change of owners of its
 * policy (null: the first policy). `segment` is null on a plain place; on a scope it is the ID of the grant that
 * opened the segment of the release.
 */
export interface ScopeCheckpoint {
  id: string
  sequence: number
  rotation: string | null
  segment: string | null
}

/**
 * The refusal of every command and page that holds a trust file under a root: this version reads a scope by its
 * form only and never gives it to the plain reader.
 */
export const UNDER_ROOT = 'This place is under a root. This version of the program cannot check it yet.'

// ------------------------------------------------------------------ the guard of a checkpoint

/** The guard refuses a move between a checkpoint with a segment and one without. */
export const CHECKPOINT_GRANT = 'A checkpoint under a grant cannot become one without a grant, or the other way.'
/** The guard refuses an older release. */
export const checkpointOlder = (stored: number, next: number) =>
  `You accepted release ${stored} of this branch already. Release ${next} is older and cannot replace it.`
/** The guard refuses another checkpoint with the same number. */
export const checkpointConflict = (stored: number) =>
  `You accepted another release ${stored} of this branch already. Two releases with one number are a conflict: ask the owners.`
/** Inside one segment, the guard refuses a move from a change of owners back to the first policy. */
export const CHECKPOINT_ROTATION =
  'You accepted a release under a change of owners. A release under the first policy cannot replace it.'

/**
 * May the checkpoint of an ACCEPTED release replace the stored one? Null when it may (always when no checkpoint is
 * stored), else the first refusal that applies, in this order:
 *
 * 1. one of the two has a segment and the other has none;
 * 2. the next release has a lower number;
 * 3. the same number, and any other key differs;
 * 4. the same segment, and the rotation goes from a change of owners back to null. A new segment may set it to null.
 *
 * A reset (`xpscapes verify --reset`) moves the checkpoint back and does not pass here.
 */
export function checkpointMoves(stored: ScopeCheckpoint | null, next: ScopeCheckpoint): string | null {
  if (stored === null) return null
  if ((stored.segment === null) !== (next.segment === null)) return CHECKPOINT_GRANT
  if (next.sequence < stored.sequence) return checkpointOlder(stored.sequence, next.sequence)
  if (
    next.sequence === stored.sequence &&
    (next.id !== stored.id || next.rotation !== stored.rotation || next.segment !== stored.segment)
  )
    return checkpointConflict(stored.sequence)
  if (next.segment === stored.segment && stored.rotation !== null && next.rotation === null) return CHECKPOINT_ROTATION
  return null
}

// ------------------------------------------------------------------ names on disk

const SAFE = /^[a-z0-9][a-z0-9:._/-]{0,99}$/
/** The longest folder name of a safe ID. ':' and '/' take three characters each, so a longer name gets the hash form. */
const SAFE_NAME_MAX = 100
/** The refusal of an ID that is not valid Unicode text (a lone surrogate). Such an ID has no folder. */
export const FOLDER_ID_FORM = 'The ID is not valid Unicode text.'
/** A decoder that keeps a byte-order mark: an ID that starts with U+FEFF is valid text and comes back the same. */
const EXACT = new TextDecoder('utf-8', { ignoreBOM: true })
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/

/**
 * The name of the folder of a project or a branch ID, the same in every app. A safe ID keeps its letters, with
 * `encodeURIComponent` for ':' and '/': lower case a-z, 0-9 and `:._/-`, 1 to 100 characters, the first a-z or
 * 0-9, no `sha256-` at the start, no dot at the end, and no Windows device name (also with an extension). Each
 * other ID becomes `sha256-` and the hex SHA-256 of its UTF-8 bytes: also a safe ID whose name would have more than
 * 100 characters (many ':' or '/'), so no name is longer than a file system takes. No safe name starts with
 * `sha256-`, so two IDs never share a folder. An ID that is not valid Unicode text (a lone surrogate) is refused.
 * Back: `decodeURIComponent`; a `sha256-` folder is named by the files in it.
 */
export function folderName(id: string): string {
  const bytes = new TextEncoder().encode(id)
  // A lone surrogate has no UTF-8 form: the encoder writes U+FFFD for it, so two IDs would share one name.
  if (typeof id !== 'string' || EXACT.decode(bytes) !== id) throw new Error(FOLDER_ID_FORM)
  if (SAFE.test(id) && !id.startsWith('sha256-') && !id.endsWith('.') && !DEVICE.test(id)) {
    const name = encodeURIComponent(id)
    if (name.length <= SAFE_NAME_MAX) return name
  }
  return 'sha256-' + sha256Hex(bytes)
}

// ------------------------------------------------------------------ time

/** The refusal of a time that is not in the one form. */
export const SCOPE_TIME_FORM = 'The time is not in the form YYYY-MM-DDTHH:MM:SSZ.'

/** A time of a scope: exactly `YYYY-MM-DDTHH:MM:SSZ`, a real date and time, as UTC milliseconds. */
export function parseScopeTime(text: string): number {
  if (!isScopeTime(text)) throw new Error(SCOPE_TIME_FORM)
  return Date.parse(text)
}

/**
 * The one deadline of a registry, as UTC milliseconds: the minimum of `usableUntil` (the end that a verified check
 * of the scope gives; null: no end from the scope), the `expires` of the registry and the `expires` of the node
 * entry when one is given. The two `expires` are read by the parser of the registry reader. It adds no tolerance:
 * a reader uses the registry while `now < deadline`.
 */
export function effectiveRegistryDeadline(
  usableUntil: string | null,
  registry: { expires: string },
  entry?: { expires: string },
): number {
  const ends = [parseIsoMs(registry.expires, 'expires').ms]
  if (entry !== undefined) ends.push(parseIsoMs(entry.expires, 'expires').ms)
  if (usableUntil !== null) ends.push(parseScopeTime(usableUntil))
  return Math.min(...ends)
}
