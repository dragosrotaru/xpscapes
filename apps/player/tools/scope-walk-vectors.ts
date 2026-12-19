/**
 * Writes the shared cases of the walk of a scope and of the check of a release under it to
 * packages/protocol/test-vectors/scope-walk-v1.json, then formats the file with the oxfmt of the repository.
 * Run from the root: node apps/player/tools/scope-walk-vectors.ts
 * With `test`, it makes the file again in memory and compares it with the file on disk (a second run gives the same
 * bytes).
 *
 * The cases are the list of [[../../../packages/protocol/src/modules/release/_domain/scope.cases.ts]]: one definition
 * for each case, which its test runs too. For each case the tool builds the world, runs the real functions of the
 * protocol package (`answersOf`), checks the answers with the assertions of the case, and writes what the reader
 * gets and the three answers. Each key comes from a fixed seed text and each time from a day number, and an Ed25519
 * signature has no random part, so two runs give the same bytes. The guide: docs/packages/protocol/scope.md, "The
 * shared cases of the walk and the check".
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import type { Signed } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import type { ReleaseSignature } from '@xpscapes/protocol/release'
import type { HeadFile, ScopeCheck, ScopeWalk } from '@xpscapes/protocol/scope'
import { answersOf, SCOPE_CASES, type ReaderInput } from '@xpscapes/protocol/scope/cases'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const OUT = join('packages', 'protocol', 'test-vectors', 'scope-walk-v1.json')
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const fail = (message: string): never => {
  throw new Error(message)
}

// ------------------------------------------------------------------ the key logs

type Copy = { person: string; entries: { bytes: string; signatures: string[] }[] }

/** Each copy of a key log one time, by its label. */
const people = new Map<string, Copy>()

/**
 * The label of a copy of a key log: its person (the ID of its first entry), one space, and the ID of its newest
 * entry. So two copies of one log have two labels, and the same copy has the same label in each case.
 */
async function labelOf(copy: readonly Signed[]): Promise<string> {
  if (!copy.length) fail('A copy of a key log has no entry.')
  const person = await recordId('keylog1', copy[0]!.bytes)
  const label = `${person} ${await recordId('keylog1', copy.at(-1)!.bytes)}`
  const view: Copy = {
    person,
    entries: copy.map((entry) => ({ bytes: hex(entry.bytes), signatures: [...entry.signatures] })),
  }
  const known = people.get(label)
  if (known !== undefined && JSON.stringify(known) !== JSON.stringify(view))
    fail(`Two copies with the label ${label} differ.`)
  people.set(label, view)
  return label
}

// ------------------------------------------------------------------ the answers as data

const item = (s: ReleaseSignature) => ({ person: s.person, key: s.key, signature: s.signature })
const fileView = (file: HeadFile) => ({ bytes: hex(file.bytes), signatures: file.signatures.map(item) })

/**
 * The view of a walk. A valid walk: `status`, `chain`, `kept`, `ended`, `dropped` and `pending`. A walk that is not
 * valid: `status`, `code`, `reason`, and `need` only for cannot-verify, `ids` only for a conflict.
 */
function walkView(walk: ScopeWalk, name: string) {
  if (walk.status === 'valid') {
    const kept = [...walk.kept]
    if (kept.some((id, i) => i > 0 && compareUtf8(kept[i - 1]!, id) >= 0)) fail(`${name}: kept is not ascending.`)
    return {
      status: walk.status,
      chain: [...walk.chain],
      kept,
      ended: walk.ended,
      dropped: Object.fromEntries([...walk.dropped].toSorted(([a], [b]) => compareUtf8(a, b))),
      pending: walk.pending,
    }
  }
  return {
    status: walk.status,
    code: walk.code,
    reason: walk.reason,
    ...(walk.status === 'cannot-verify' ? { need: walk.need } : {}),
    ...(walk.status === 'conflict' ? { ids: walk.ids } : {}),
  }
}

/** The keys of the answer of a check, by its status: the keys that each answer has, and those that some have. */
const CHECK_KEYS: Record<ScopeCheck['status'], { always: string[]; some: string[] }> = {
  verified: { always: ['status', 'freshness', 'checkpoint', 'usableUntil', 'policy', 'warnings'], some: [] },
  invalid: { always: ['status', 'code', 'reason'], some: ['reset'] },
  'cannot-verify': { always: ['status', 'code', 'reason', 'need'], some: ['reset', 'expiry'] },
  conflict: { always: ['status', 'code', 'reason', 'ids'], some: [] },
}

/**
 * The answer of a check as it is, after a test of its keys: exactly the keys of its status, no key with no value
 * (a reset that the answer does not have is absent; a null reset stays null), and each time a text.
 */
function checkView(check: ScopeCheck, name: string): ScopeCheck {
  const keys = CHECK_KEYS[check.status]
  const fields = check as Record<string, unknown>
  for (const key of Object.keys(check))
    if (![...keys.always, ...keys.some].includes(key) || fields[key] === undefined)
      fail(`${name}: the answer has the key ${key}.`)
  for (const key of keys.always) if (!(key in check)) fail(`${name}: the answer lacks the key ${key}.`)
  const times = [
    check.status === 'verified' ? check.usableUntil : null,
    check.status === 'cannot-verify' ? (check.expiry?.expiredAt ?? null) : null,
  ]
  for (const time of times) if (time !== null && !TIME.test(time)) fail(`${name}: the time ${time} is not a text.`)
  return check
}

// ------------------------------------------------------------------ the file

/** What the reader gets, as the vector file holds it. */
async function inputView(input: ReaderInput) {
  if (input.checkpoint === undefined) fail('A case gives no checkpoint: null, a checkpoint or a JSON value.')
  if (!TIME.test(input.now)) fail(`The time ${input.now} is not in the form YYYY-MM-DDTHH:MM:SSZ.`)
  const logs: string[] = []
  for (const copy of input.logs) logs.push(await labelOf(copy))
  return {
    pin: input.pin === null ? null : hex(input.pin),
    project: input.project,
    branch: input.branch,
    logs,
    records: input.records.map(hex),
    heads: input.heads.map(fileView),
    follow: [...input.follow],
    release: { record: hex(input.release.record), signatures: input.release.signatures.map(item) },
    held: input.held.map(hex),
    later: input.later.map(hex),
    checkpoint: input.checkpoint,
    now: input.now,
    ...(input.expected === undefined ? {} : { expected: input.expected }),
    ...(input.holder === undefined ? {} : { holder: input.holder }),
  }
}

const STEPS =
  'The shared cases of the walk of a scope (followScope) and of the check of a release under it (verifyScoped). ' +
  "The guide: docs/packages/protocol/scope.md, 'The shared cases of the walk and the check'. Each case gives what one " +
  'reader holds and three answers: the walk, the heads that a holder keeps, and the check. A reader runs a case in ' +
  'these steps. 1. The pin: decode the hex of pin and load it with loadBootstrap. The pin of the walk is its ' +
  '{ project, branch, first }. Do not add the logs of the root file. With pin null the pin of the walk is null. 2. ' +
  'The logs: for each label of logs, in that order, take people[label] and verify its entries (the bytes from hex ' +
  'and the signature texts) as one key log with verifyLog. Merge the verified copies with mergeLogs and no trusted ' +
  'copy. The reader holds these logs and no other. 3. The walk: followScope({ pin, records, heads, logs, project, ' +
  'branch, follow }), with the bytes of records and the files of heads ({ bytes, signatures }) in the given order. ' +
  '4. Compare the walk with walk. A valid walk gives status, chain, kept (the IDs in ascending order), ended, ' +
  'dropped (each voided record ID with the ID of the last change of the root that left the scope out) and pending. ' +
  'A walk that is not valid gives status, code, reason, and need only for cannot-verify, ids only for a conflict. ' +
  '5. The kept heads. With no field holder the holder is a reader of the scope of the case: it follows that one ' +
  'scope, and its places are [{ project, branch }]. With "holder": "node" the holder is a node: it follows every ' +
  'scope that the heads list, and its places are headPlaces of the heads of the root among heads (poolHeads with the ' +
  'root of the pin). The walks of the holder are holderOf({ pin, records, logs, follow }, places), and it keeps ' +
  'holdHeads(heads, holder, logs, now). Compare the files, in order, with keptHeads: the hex of the bytes and the ' +
  'kept signature items. With pin null keptHeads is empty. 6. The check: verifyScoped(release.record, ' +
  'release.signatures, walk, { checkpoint, now, held, later }) with the walk of step 3, the value of checkpoint as ' +
  'it is (null, a checkpoint, or in a case of the form of a checkpoint any other JSON value), now as a time, the ' +
  'bytes of held and later in the given order, and expected only when the case has it. 7. Compare the whole answer ' +
  'with check. It has exactly the keys of its status: verified has status, freshness, checkpoint, usableUntil, ' +
  'policy (the full policy object) and warnings; invalid has status, code, reason, and reset only when the answer ' +
  'has one; cannot-verify has status, code, reason, need, and reset and expiry only when the answer has them; ' +
  'conflict has status, code, reason and ids. A reset that is absent stays absent, and a reset that is null stays ' +
  'null. Each time is a text YYYY-MM-DDTHH:MM:SSZ. people holds each copy of a key log one time: its person, and ' +
  'its entries from the first, each with the hex of its bytes and its signature texts. The label of a copy is its ' +
  'person, one space, and the ID of its newest entry, so two copies of one log have two labels.'

/** The sentence of the about that names the cases whose cannot-verify answer carries a reset. */
const resetText = (names: string[]) =>
  names.length
    ? ` The cases whose cannot-verify answer carries a reset: ${names.map((n) => JSON.stringify(n)).join(', ')}.`
    : ' No cannot-verify answer of a case carries a reset.'

async function make(): Promise<string> {
  const cases: object[] = []
  const withReset: string[] = []
  for (const c of SCOPE_CASES) {
    const world = await c.build()
    const answers = await answersOf(world)
    // The assertions of the rule of the case: the tool writes no answer that its case does not expect.
    await c.expect(answers, world)
    if (answers.check.status === 'cannot-verify' && 'reset' in answers.check) withReset.push(c.name)
    cases.push({
      name: c.name,
      about: c.about,
      ...(await inputView(world)),
      walk: walkView(answers.walk, c.name),
      keptHeads: answers.keptHeads.map(fileView),
      check: checkView(answers.check, c.name),
    })
  }
  const names = SCOPE_CASES.map((c) => c.name)
  if (new Set(names).size !== names.length) fail('Two cases have one name.')
  const file = {
    version: 1,
    about: STEPS + resetText(withReset),
    people: Object.fromEntries([...people].toSorted(([a], [b]) => compareUtf8(a, b))),
    cases,
  }
  return JSON.stringify(file) + '\n'
}

function format(path: string): void {
  const run = spawnSync('pnpm', ['exec', 'oxfmt', '--config', join(ROOT, '.oxfmtrc.json'), path], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  if (run.status !== 0) fail('oxfmt failed: ' + run.stderr + run.stdout)
}

const mode = process.argv[2] ?? 'write'
const text = await make()
if (mode === 'write') {
  writeFileSync(join(ROOT, OUT), text)
  format(join(ROOT, OUT))
  process.stdout.write(`${SCOPE_CASES.length} cases, ${people.size} copies of key logs, written to ${OUT}\n`)
} else if (mode === 'test') {
  const scratch = mkdtempSync(join(tmpdir(), 'scope-walk-check-'))
  const copy = join(scratch, 'scope-walk-v1.json')
  writeFileSync(copy, text)
  format(copy)
  const equal = readFileSync(copy).equals(readFileSync(join(ROOT, OUT)))
  rmSync(scratch, { recursive: true, force: true })
  process.stdout.write(equal ? 'equal\n' : 'differs\n')
  if (!equal) process.exitCode = 1
} else fail('Use write or test.')
