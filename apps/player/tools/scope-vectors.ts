/**
 * Writes the test vectors for [[../../../packages/protocol/src/modules/release/_domain/scope.ts]] to
 * packages/protocol/test-vectors/scope-v1.json.
 * Run from the root: node apps/player/tools/scope-vectors.ts, then format the file with oxfmt.
 *
 * The file has no clock and no random bytes: a run with the same code gives the same file. The keys of the heads
 * and of the root files come from fixed seed texts ([[scope-record-rows.ts]]). Each answer comes from the functions
 * of the protocol package; the tool also checks each answer that this file expects.
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHECKPOINT_GRANT,
  CHECKPOINT_ROTATION,
  checkpointConflict,
  checkpointMoves,
  checkpointOlder,
  effectiveRegistryDeadline,
  folderName,
  roleOf,
  type ScopeCheckpoint,
} from '@xpscapes/protocol/scope'
import { recordRows } from './scope-record-rows.ts'

const stmt = (c: string) => 'stmt1:' + c.repeat(64)
/** The folder of an ID that is not safe, from the hash of Node (not from the code under test). */
const hashed = (id: string) => 'sha256-' + createHash('sha256').update(id, 'utf8').digest('hex')

// Each ID with the folder that this file expects: `null` means `sha256-` and the hex SHA-256 of the UTF-8 bytes.
const folderCases: [string, string | null][] = [
  ['software:xp-cli', 'software%3Axp-cli'],
  ['registry:xpscapes', 'registry%3Axpscapes'],
  ['release/2', 'release%2F2'],
  ['main', 'main'],
  ['xpscapes', 'xpscapes'],
  ['project1:' + '0123456789abcdef'.repeat(2), 'project1%3A' + '0123456789abcdef'.repeat(2)],
  ['a', 'a'],
  ['0', '0'],
  ['a.b_c-d', 'a.b_c-d'],
  ['a/../b', 'a%2F..%2Fb'],
  ['a' + 'b'.repeat(99), 'a' + 'b'.repeat(99)],
  ['a' + 'b'.repeat(100), null],
  ['', null],
  ['Main', null],
  ['my scape', null],
  ['release+1', null],
  ['été', null],
  ['x.', null],
  ['.', null],
  ['..', null],
  ['.hidden', null],
  ['-a', null],
  ['_a', null],
  [':a', null],
  ['/a', null],
  ['sha256-abc', null],
  ['sha256', 'sha256'],
  ['xsha256-abc', 'xsha256-abc'],
  ['con', null],
  ['prn', null],
  ['aux', null],
  ['nul', null],
  ['com0', null],
  ['com9', null],
  ['lpt0', null],
  ['lpt9', null],
  ['con.txt', null],
  ['lpt1.tar.gz', null],
  ['com10', 'com10'],
  ['console', 'console'],
  ['nul-a', 'nul-a'],
  ['a<b', null],
  ['a>b', null],
  ['a"b', null],
  ['a\\b', null],
  ['a|b', null],
  ['a?b', null],
  ['a*b', null],
  ['a\tb', null],
  ['a%3Ab', null],
  // ':' and '/' take three characters each in a name: 33 of them still give a name of 100, 34 give the hash form.
  ['a' + ':'.repeat(33), 'a' + '%3A'.repeat(33)],
  ['a' + ':'.repeat(34), null],
  ['a' + '/'.repeat(99), null],
  // A byte-order mark at the start is valid text: the ID gets the hash form, it is not refused.
  ['\uFEFFa', null],
]
const folders: { id: string; folder: string }[] = []
for (const [id, want] of folderCases) {
  const folder = folderName(id)
  const expected = want ?? hashed(id)
  if (folder !== expected) throw new Error(`folderName(${JSON.stringify(id)}) = ${folder}, not ${expected}`)
  folders.push({ id, folder })
}

const roleCases: [string, 'software' | 'registry' | null][] = [
  ['software:xpscapes-cli', 'software'],
  ['registry:xpscapes', 'registry'],
  ['software:0', 'software'],
  ['software:a.b_c-d', 'software'],
  ['registry:' + 'a'.repeat(64), 'registry'],
  ['registry:' + 'a'.repeat(65), null],
  ['xpscapes', null],
  ['project1:' + '0123456789abcdef'.repeat(2), null],
  ['', null],
  ['software', null],
  ['software:', null],
  ['software:Cli', null],
  ['software:-cli', null],
  ['software:.cli', null],
  ['software:cli tool', null],
  ['software:cli/2', null],
  ['software:cli:2', null],
  ['software:été', null],
  ['Software:cli', null],
  ['agent:cli', null],
]
const roles = roleCases.map(([project, role]) => {
  if (roleOf(project) !== role) throw new Error(`roleOf(${JSON.stringify(project)}) = ${roleOf(project)}`)
  return { project, role }
})

const SEG = stmt('1')
const SEG2 = stmt('2')
const ROT = stmt('3')
const ROT2 = stmt('4')
const cp = (sequence: number, id: string, rotation: string | null, segment: string | null): ScopeCheckpoint => ({
  id,
  sequence,
  rotation,
  segment,
})
const moveCases: [string, ScopeCheckpoint | null, ScopeCheckpoint, string | null][] = [
  ['no stored checkpoint', null, cp(0, stmt('a'), null, null), null],
  ['no stored checkpoint, a scope', null, cp(0, stmt('a'), ROT, SEG), null],
  ['a plain place moves forward', cp(5, stmt('a'), null, null), cp(6, stmt('b'), null, null), null],
  ['a scope moves forward', cp(5, stmt('a'), ROT, SEG), cp(6, stmt('b'), ROT, SEG), null],
  ['a plain place gets a segment', cp(5, stmt('a'), null, null), cp(6, stmt('b'), null, SEG), CHECKPOINT_GRANT],
  ['a scope loses its segment', cp(5, stmt('a'), null, SEG), cp(6, stmt('b'), null, null), CHECKPOINT_GRANT],
  ['a segment change and an older number', cp(5, stmt('a'), null, SEG), cp(4, stmt('b'), null, null), CHECKPOINT_GRANT],
  ['an older number', cp(5, stmt('a'), null, null), cp(4, stmt('b'), null, null), checkpointOlder(5, 4)],
  ['an older number on a scope', cp(5, stmt('a'), ROT, SEG), cp(4, stmt('b'), ROT, SEG), checkpointOlder(5, 4)],
  ['the same checkpoint', cp(5, stmt('a'), ROT, SEG), cp(5, stmt('a'), ROT, SEG), null],
  ['the same plain checkpoint', cp(5, stmt('a'), null, null), cp(5, stmt('a'), null, null), null],
  [
    'the same number, another release',
    cp(5, stmt('a'), null, null),
    cp(5, stmt('b'), null, null),
    checkpointConflict(5),
  ],
  [
    'the same number, another rotation',
    cp(5, stmt('a'), ROT, null),
    cp(5, stmt('a'), ROT2, null),
    checkpointConflict(5),
  ],
  [
    'the same number, another segment',
    cp(5, stmt('a'), null, SEG),
    cp(5, stmt('a'), null, SEG2),
    checkpointConflict(5),
  ],
  [
    'the same number, another release and back to the first policy',
    cp(5, stmt('a'), ROT, SEG),
    cp(5, stmt('b'), null, SEG),
    checkpointConflict(5),
  ],
  [
    'inside a segment, back to the first policy',
    cp(5, stmt('a'), ROT, SEG),
    cp(6, stmt('b'), null, SEG),
    CHECKPOINT_ROTATION,
  ],
  [
    'on a plain place, back to the first policy',
    cp(5, stmt('a'), ROT, null),
    cp(6, stmt('b'), null, null),
    CHECKPOINT_ROTATION,
  ],
  // Two rules at once: the first of the order wins.
  ['a segment at the same number', cp(5, stmt('a'), null, null), cp(5, stmt('a'), null, SEG), CHECKPOINT_GRANT],
  [
    'a segment change and back to the first policy',
    cp(5, stmt('a'), ROT, SEG),
    cp(6, stmt('b'), null, null),
    CHECKPOINT_GRANT,
  ],
  [
    'an older number and back to the first policy',
    cp(5, stmt('a'), ROT, SEG),
    cp(4, stmt('b'), null, SEG),
    checkpointOlder(5, 4),
  ],
  [
    'the same release, back to the first policy',
    cp(5, stmt('a'), ROT, null),
    cp(5, stmt('a'), null, null),
    checkpointConflict(5),
  ],
  ['inside a segment, to a change of owners', cp(5, stmt('a'), null, SEG), cp(6, stmt('b'), ROT, SEG), null],
  ['inside a segment, to another change of owners', cp(5, stmt('a'), ROT, SEG), cp(6, stmt('b'), ROT2, SEG), null],
  ['a new segment under its first policy', cp(5, stmt('a'), ROT, SEG), cp(6, stmt('b'), null, SEG2), null],
]
const moves = moveCases.map(([name, stored, next, refusal]) => {
  const answer = checkpointMoves(stored, next)
  if (answer !== refusal) throw new Error(`${name}: ${answer}`)
  return { name, stored, next, refusal }
})

const EARLY = '2027-03-01T00:00:00Z'
const MIDDLE = '2027-04-01T12:30:00Z'
const LATE = '2027-05-15T23:59:59Z'
const deadlineCases: [string, string | null, string, string | null, string][] = [
  ['the end of the scope is the first', EARLY, MIDDLE, LATE, EARLY],
  ['the end of the registry is the first', MIDDLE, EARLY, LATE, EARLY],
  ['the end of the node entry is the first', LATE, MIDDLE, EARLY, EARLY],
  ['three equal ends', MIDDLE, MIDDLE, MIDDLE, MIDDLE],
  ['two equal first ends', EARLY, EARLY, LATE, EARLY],
  ['no end from the scope', null, LATE, MIDDLE, MIDDLE],
  ['no node entry', LATE, MIDDLE, null, MIDDLE],
  ['no end from the scope and no node entry', null, LATE, null, LATE],
]
const deadlines = deadlineCases.map(([name, usableUntil, registry, entry, want]) => {
  const deadline = effectiveRegistryDeadline(
    usableUntil,
    { expires: registry },
    entry === null ? undefined : { expires: entry },
  )
  if (deadline !== Date.parse(want)) throw new Error(`${name}: ${deadline}`)
  return {
    name,
    usableUntil,
    registry: { expires: registry },
    entry: entry === null ? null : { expires: entry },
    deadline,
  }
})

const { grants, revokes, heads, bootstraps } = await recordRows()

const file = {
  version: 1,
  about:
    'The forms that every app shares for the places of a project. folders: folderName(id) is encodeURIComponent(id) when id matches ^[a-z0-9][a-z0-9:._/-]{0,99}$, does not start with "sha256-", does not end with ".", is no Windows device name (con, prn, aux, nul, com0 to com9, lpt0 to lpt9, also with an extension), and that encoded name has at most 100 characters; else "sha256-" and the hex SHA-256 of the UTF-8 bytes of id. An id that is not valid Unicode text is refused. roles: roleOf(project) is "software" or "registry" for software:<name> or registry:<name> (name: 1 to 64 of a-z, 0-9, ".", "_", "-", the first a-z or 0-9), else null. checkpointMoves: a checkpoint is exactly { id, sequence, rotation, segment } (segment null on a plain place); checkpointMoves(stored, next) gives null when the checkpoint of an accepted release may replace the stored one (always when stored is null), else the first refusal of this order: (1) one of the two has segment null and the other has not; (2) next.sequence < stored.sequence; (3) the same sequence and any other key differs; (4) the same segment, stored.rotation set and next.rotation null. A reset does not pass through it. deadlines: effectiveRegistryDeadline(usableUntil, registry, entry) is the minimum, as UTC milliseconds, of usableUntil (exactly YYYY-MM-DDTHH:MM:SSZ; null: no end from the scope), registry.expires and entry.expires (when entry is not null), with no tolerance. grants, revokes, heads and bootstraps: the forms of the records of a scope (docs/packages/protocol/scope.md). Each row has name, bytes (the hex of the canonical record bytes; a head also has signatures, the list of { person, key, signature } of its file) and refusal: the exact text of decodeGrant, decodeRevoke, decodeHead or loadBootstrap, or null when the form is good. A good grant or revoke also has id (stmt1: and the hex SHA-256 of "xpscapes:stmt1", a zero byte and the bytes) and slot (scopeSlot); a good head has id; a good root file has chain (the policy ID of its first policy). A row tests the form only: the signatures of a head are not verified.',
  folders,
  roles,
  checkpointMoves: moves,
  deadlines,
  grants,
  revokes,
  heads,
  bootstraps,
}
const out = join(import.meta.dirname, '..', '..', '..', 'packages', 'protocol', 'test-vectors', 'scope-v1.json')
writeFileSync(out, JSON.stringify(file) + '\n')
process.stdout.write(
  `${folders.length} folders, ${roles.length} roles, ${moves.length} checkpoint moves, ${deadlines.length} deadlines, ` +
    `${grants.length} grants, ${revokes.length} revokes, ${heads.length} heads, ${bootstraps.length} root files, written to ${out}\n`,
)
