/**
 * The rows of the record forms of packages/protocol/test-vectors/scope-v1.json: `grants`, `revokes`, `heads` and
 * `bootstraps`. [[scope-vectors.ts]] writes them. The guide: docs/packages/protocol/scope.md.
 *
 * Each row has a `name`, the hex of its `bytes` (a head also has its `signatures`) and `refusal`: the exact text of
 * the decoder, or null for a good form. A good grant or revoke also has `id` and `slot`, a good head `id`, a good
 * root file `chain`. The tool checks each answer before it writes a row.
 *
 * Two runs give the same rows: each Ed25519 key comes from a fixed seed text, and an Ed25519 signature has no
 * random part.
 */
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { KEYLOG_NAMESPACE, type Signed } from '@xpscapes/protocol/keylog'
import { policyId, policyOrder, type PolicyContent } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId, type Value } from '@xpscapes/protocol/record'
import type { ReleaseSignature } from '@xpscapes/protocol/release'
import {
  decodeGrant,
  decodeHead,
  decodeRevoke,
  encodeBootstrap,
  encodeGrant,
  encodeHead,
  encodeRevoke,
  GRANT_FORM,
  HEAD_FORM,
  HEAD_NAMESPACE,
  HEAD_SCOPES,
  loadBootstrap,
  REVOKE_FORM,
  ROOT_FILE_FORM,
  ROOT_FILE_LOGS,
  ROOT_HEAD_SIGNERS,
  SCOPE_BOUNDS,
  SCOPE_DELEGATE,
  SCOPE_END_DATE,
  SCOPE_PREVIOUS,
  SCOPE_ROLE,
  SCOPE_THROUGH,
  scopeSlot,
  type HeadScope,
  type RootBootstrap,
  type RootRef,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRevoke,
} from '@xpscapes/protocol/scope'
import { inception, oneFormText, rotation, testKey, type TestKey } from '@xpscapes/protocol/testing'

export type RecordRow = { name: string; bytes: string; refusal: string | null; id?: string; slot?: string }
export type HeadRow = {
  name: string
  bytes: string
  signatures: unknown[]
  refusal: string | null
  id?: string
}
export type BootstrapRow = { name: string; bytes: string; refusal: string | null; chain?: string }

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const stmt = (word: string) => 'stmt1:' + Buffer.from(word.padEnd(32, '.').slice(0, 32)).toString('hex')
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
/** The value of a record, to change one field of it for a refused row. */
const raw = (value: object) => structuredClone(value) as Record<string, Value>
/**
 * The same bytes in a second base64 spelling: the last character before the padding gets a bit that the bytes do
 * not use.
 */
function spare(text: string): string {
  const pad = text.length - text.replace(/=+$/, '').length
  if (pad === 0) {
    // When the valid entry happens to have exact multiple-of-3 length, use a 1-byte padded base64 with a non-zero spare bit.
    return 'AR=='
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const at = text.length - pad - 1
  const spelled = text.slice(0, at) + alphabet[alphabet.indexOf(text[at]!) ^ 1]! + text.slice(at + 1)
  if (!Buffer.from(spelled, 'base64').equals(Buffer.from(text, 'base64')))
    throw new Error('The second spelling must hold the same bytes.')
  return spelled
}
/** The bytes of a record whose text field `field` is long enough that the record has exactly `size` bytes. */
function sized(record: Record<string, Value>, field: string, size: number): Uint8Array {
  const length = (n: number) => encodeRecord({ ...record, [field]: 'x'.repeat(n) }).length
  let n = size - length(0)
  while (n > 0 && length(n) > size) n--
  if (length(n) !== size) throw new Error(`No record of ${size} bytes.`)
  return encodeRecord({ ...record, [field]: 'x'.repeat(n) })
}

type Person = { id: string; device: TestKey; next: TestKey; first: Signed }

async function person(seed: string, devices = 1): Promise<Person> {
  const keys = Array.from({ length: devices }, (_, i) => testKey('ed25519', `scope form ${seed} device ${i}`))
  const next = testKey('sk-ed25519', `scope form ${seed} next`)
  const first = await inception(keys, [next])
  return { id: await recordId('keylog1', first.bytes), device: keys[0]!, next, first }
}

const logOf = (p: Person) => ({ bytes: base64(p.first.bytes), signatures: [...p.first.signatures] })

export async function recordRows(): Promise<{
  grants: RecordRow[]
  revokes: RecordRow[]
  heads: HeadRow[]
  bootstraps: BootstrapRow[]
}> {
  // 34 persons with one device each, sorted by ID, and one person with two devices.
  const people: Person[] = []
  for (let i = 0; i < 34; i++) people.push(await person(`person ${i}`))
  people.splice(0, people.length, ...people.toSorted((a, b) => (a.id < b.id ? -1 : 1)))
  const twoDevices = await person('two devices', 2)
  const [owner, signer, other] = people as [Person, Person, Person]
  const ids = (list: readonly Person[]) => policyOrder(list.map((p) => p.id))

  const first: PolicyContent = { owners: [owner.id], threshold: 1, headSigners: { owners: [signer.id], threshold: 1 } }
  const root: RootRef = { project: 'xpscapes', branch: 'root', chain: await policyId(first) }

  // ------------------------------------------------------------------ grants

  const grant: ScopeGrant = {
    v: 1,
    kind: 'scope-grant',
    root,
    rootVersion: 1,
    project: 'software:xpscapes-cli',
    branch: 'main',
    previous: null,
    validThrough: null,
    delegate: { owners: [owner.id], threshold: 1 },
    rotation: null,
    expires: '2027-12-01T00:00:00Z',
  }
  const through = { project: grant.project, branch: grant.branch, sequence: 41, id: stmt('release 41') }
  const sixteen = people.slice(0, 16)
  const fullDelegate: PolicyContent = {
    owners: ids(sixteen),
    threshold: 16,
    requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-ed25519'],
    requireAttested: true,
    requireSourceTree: true,
    forbidGuardians: false,
  }

  const grants: RecordRow[] = []
  async function grantRow(name: string, bytes: Uint8Array, refusal: string | null) {
    let answer: string | null = null
    let decoded: ScopeGrant | undefined
    try {
      decoded = decodeGrant(bytes)
    } catch (error) {
      answer = message(error)
    }
    if (answer !== refusal) throw new Error(`grants, ${name}: ${answer}`)
    const row: RecordRow = { name, bytes: hex(bytes), refusal }
    if (decoded) {
      if (hex(encodeGrant(decoded)) !== row.bytes) throw new Error(`grants, ${name}: the encoder gives other bytes`)
      row.id = await recordId('stmt1', bytes)
      row.slot = await scopeSlot(decoded)
    }
    grants.push(row)
  }
  const good = (name: string, value: ScopeGrant) => grantRow(name, encodeGrant(value), null)
  const bad = (name: string, edit: (r: Record<string, Value>) => void, refusal: string) => {
    const r = raw(grant)
    edit(r)
    return grantRow(name, encodeRecord(r), refusal)
  }

  await good('the smallest grant', grant)
  await good('a grant of a registry', { ...grant, project: 'registry:xpscapes' })
  await good('a grant after another record', { ...grant, previous: stmt('record before') })
  await good('a grant that keeps the releases up to 41 of the segment before', {
    ...grant,
    previous: stmt('record before'),
    validThrough: through,
  })
  await good('a grant that keeps release 0', { ...grant, validThrough: { ...through, sequence: 0 } })
  await good('a grant with bounds', {
    ...grant,
    rotation: { minThreshold: 1, allowedOwners: ids([owner, other]) },
  })
  await good('a delegate with each optional field of a first policy', { ...grant, delegate: fullDelegate })
  await good('a branch and a root place with letters outside ASCII and a space', {
    ...grant,
    root: { ...root, project: 'my scape', branch: 'été' },
    branch: 'release/été 2',
  })
  await good('an end date on 29 February of a leap year', { ...grant, expires: '2028-02-29T23:59:59Z' })
  await good('the largest grant', {
    ...grant,
    root: { project: 'r'.repeat(512), branch: 'b'.repeat(512), chain: root.chain },
    rootVersion: 65_536,
    project: 'registry:' + 'a'.repeat(64),
    branch: 'z'.repeat(512),
    previous: stmt('record before'),
    validThrough: {
      project: 'registry:' + 'a'.repeat(64),
      branch: 'z'.repeat(512),
      sequence: 2 ** 53 - 1,
      id: stmt('r'),
    },
    delegate: fullDelegate,
    rotation: { minThreshold: 16, allowedOwners: ids(sixteen) },
    expires: '9999-12-31T23:59:59Z',
  })

  // The fields.
  const good0 = encodeGrant(grant)
  await grantRow('bytes that are not canonical: one more byte', Uint8Array.of(...good0, 0), GRANT_FORM)
  await grantRow('a list, not a map', encodeRecord([1, 'scope-grant']), GRANT_FORM)
  await grantRow('a text, not a map', encodeRecord('scope-grant'), GRANT_FORM)
  await bad('more than 65,536 bytes', (r) => void (r.pad = 'x'.repeat(65_536)), GRANT_FORM)
  // The size alone decides: the same fault at 65,536 and at 65,537 bytes.
  await grantRow(
    'a grant of 65,536 bytes whose end date is a long text: the text of the end date',
    sized(raw(grant), 'expires', 65_536),
    SCOPE_END_DATE,
  )
  await grantRow(
    'a grant of 65,537 bytes whose end date is a long text: the size first',
    sized(raw(grant), 'expires', 65_537),
    GRANT_FORM,
  )
  await bad('no expires', (r) => void delete r.expires, GRANT_FORM)
  await bad('no rotation', (r) => void delete r.rotation, GRANT_FORM)
  await bad('one more key', (r) => void (r.note = ''), GRANT_FORM)
  await bad('v is 2', (r) => void (r.v = 2), GRANT_FORM)
  await bad('the kind of a revoke', (r) => void (r.kind = 'scope-revoke'), GRANT_FORM)
  await bad('root has no chain', (r) => void delete (r.root as Record<string, Value>).chain, GRANT_FORM)
  await bad('root has one more key', (r) => void ((r.root as Record<string, Value>).version = 1), GRANT_FORM)
  await bad('root is null', (r) => void (r.root = null), GRANT_FORM)
  await bad(
    'the chain of root is a statement ID',
    (r) => void ((r.root as Record<string, Value>).chain = stmt('x')),
    GRANT_FORM,
  )
  await bad('the project of root is empty', (r) => void ((r.root as Record<string, Value>).project = ''), GRANT_FORM)
  await bad(
    'the branch of root has a line end',
    (r) => void ((r.root as Record<string, Value>).branch = 'a\nb'),
    GRANT_FORM,
  )
  await bad('the branch is empty', (r) => void (r.branch = ''), GRANT_FORM)
  await bad('the branch has 513 characters', (r) => void (r.branch = 'b'.repeat(513)), GRANT_FORM)
  await bad('the branch has a control character', (r) => void (r.branch = 'main\u0085'), GRANT_FORM)
  // The edges of the control characters: U+001F, U+007F and U+009F are refused; U+007E and U+00A0 are not.
  await bad('the branch has U+001F', (r) => void (r.branch = 'main\u001f'), GRANT_FORM)
  await bad('the branch has U+007F', (r) => void (r.branch = 'main\u007f'), GRANT_FORM)
  await bad('the branch has U+009F', (r) => void (r.branch = 'main\u009f'), GRANT_FORM)
  await good('a branch with U+007E and U+00A0, next to the control characters', {
    ...grant,
    branch: 'main~\u00a0',
  })
  await bad(
    'a key renamed: expire in place of expires',
    (r) => {
      r.expire = r.expires!
      delete r.expires
    },
    GRANT_FORM,
  )
  // The role.
  await bad('a project with no role', (r) => void (r.project = 'xpscapes'), SCOPE_ROLE)
  await bad('a role prefix with a name that is not valid', (r) => void (r.project = 'software:Cli'), SCOPE_ROLE)
  await bad('another prefix', (r) => void (r.project = 'agent:cli'), SCOPE_ROLE)
  await bad('the project is a number', (r) => void (r.project = 7), SCOPE_ROLE)
  await bad(
    'a root place with a role',
    (r) => void ((r.root as Record<string, Value>).project = 'software:x'),
    SCOPE_ROLE,
  )
  await bad(
    'a root place with a role prefix and a bad name',
    (r) => void ((r.root as Record<string, Value>).project = 'registry:X'),
    SCOPE_ROLE,
  )
  // The previous record and the root version.
  await bad('root version 0', (r) => void (r.rootVersion = 0), SCOPE_PREVIOUS)
  await bad('root version 65,537', (r) => void (r.rootVersion = 65_537), SCOPE_PREVIOUS)
  await bad('root version -1', (r) => void (r.rootVersion = -1), SCOPE_PREVIOUS)
  await bad('root version is a text', (r) => void (r.rootVersion = '1'), SCOPE_PREVIOUS)
  await bad('previous in upper case', (r) => void (r.previous = stmt('x').toUpperCase()), SCOPE_PREVIOUS)
  await bad('previous is the ID of a policy', (r) => void (r.previous = root.chain), SCOPE_PREVIOUS)
  await bad('previous is a list', (r) => void (r.previous = []), SCOPE_PREVIOUS)
  // validThrough.
  const vt = (edit: (t: Record<string, Value>) => void) => (r: Record<string, Value>) => {
    const t = raw(through)
    edit(t)
    r.validThrough = t
  }
  await bad(
    'validThrough has no id',
    vt((t) => void delete t.id),
    SCOPE_THROUGH,
  )
  await bad(
    'validThrough has one more key',
    vt((t) => void (t.policy = null)),
    SCOPE_THROUGH,
  )
  await bad(
    'validThrough names another project',
    vt((t) => void (t.project = 'software:other')),
    SCOPE_THROUGH,
  )
  await bad(
    'validThrough names another branch',
    vt((t) => void (t.branch = 'other')),
    SCOPE_THROUGH,
  )
  await bad(
    'validThrough has sequence -1',
    vt((t) => void (t.sequence = -1)),
    SCOPE_THROUGH,
  )
  await bad(
    'validThrough has a sequence that is a text',
    vt((t) => void (t.sequence = '41')),
    SCOPE_THROUGH,
  )
  await bad(
    'validThrough has an id that is no statement ID',
    vt((t) => void (t.id = 'release-41')),
    SCOPE_THROUGH,
  )
  await bad('validThrough is a text', (r) => void (r.validThrough = through.id), SCOPE_THROUGH)
  // The delegate.
  const dl = (edit: (d: Record<string, Value>) => void) => (r: Record<string, Value>) => {
    const d = raw(grant.delegate)
    edit(d)
    r.delegate = d
  }
  await bad(
    'a delegate with a version and a chain',
    dl((d) => Object.assign(d, { version: 2, chain: root.chain })),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate with a chain alone',
    dl((d) => void (d.chain = root.chain)),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate that names head signers',
    dl((d) => void (d.headSigners = { owners: [signer.id], threshold: 1 })),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate with threshold 0',
    dl((d) => void (d.threshold = 0)),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate with no owner',
    dl((d) => Object.assign(d, { owners: [], threshold: 1 })),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate with owners not sorted',
    dl((d) => void (d.owners = [other.id, owner.id])),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate with an unknown field',
    dl((d) => void (d.note = 'x')),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate with an id',
    dl((d) => void (d.id = root.chain)),
    SCOPE_DELEGATE,
  )
  await bad('a delegate that is null', (r) => void (r.delegate = null), SCOPE_DELEGATE)
  // The bounds.
  const bounds = { minThreshold: 1, allowedOwners: ids([owner, other]) }
  const bd = (edit: (b: Record<string, Value>) => void) => (r: Record<string, Value>) => {
    const b = raw(bounds)
    edit(b)
    r.rotation = b
  }
  await bad(
    'bounds with one more key',
    bd((b) => void (b.maxOwners = 2)),
    SCOPE_BOUNDS,
  )
  await bad(
    'bounds with no minThreshold',
    bd((b) => void delete b.minThreshold),
    SCOPE_BOUNDS,
  )
  await bad(
    'bounds with no allowed owner',
    bd((b) => void (b.allowedOwners = [])),
    SCOPE_BOUNDS,
  )
  await bad(
    'bounds with 17 allowed owners',
    bd((b) => void (b.allowedOwners = ids(people.slice(0, 17)))),
    SCOPE_BOUNDS,
  )
  await bad(
    'allowed owners not sorted',
    bd((b) => void (b.allowedOwners = [...ids([owner, other])].toReversed())),
    SCOPE_BOUNDS,
  )
  await bad(
    'an allowed owner twice',
    bd((b) => void (b.allowedOwners = [owner.id, owner.id])),
    SCOPE_BOUNDS,
  )
  await bad(
    'an allowed owner that is no key log ID',
    bd((b) => void (b.allowedOwners = [owner.id, 'keylog1:x'])),
    SCOPE_BOUNDS,
  )
  await bad(
    'minThreshold 0',
    bd((b) => void (b.minThreshold = 0)),
    SCOPE_BOUNDS,
  )
  await bad(
    'minThreshold above the number of allowed owners',
    bd((b) => void (b.minThreshold = 3)),
    SCOPE_BOUNDS,
  )
  await bad(
    'an owner of the delegate is not allowed',
    bd((b) => void (b.allowedOwners = [other.id])),
    SCOPE_BOUNDS,
  )
  await bad(
    'the threshold of the delegate is below minThreshold',
    (r) => {
      r.delegate = { owners: ids([owner, other]), threshold: 1 }
      r.rotation = { minThreshold: 2, allowedOwners: ids([owner, other]) }
    },
    SCOPE_BOUNDS,
  )
  await bad('bounds that are a list', (r) => void (r.rotation = []), SCOPE_BOUNDS)
  // The end date.
  await bad('the end date is 30 February', (r) => void (r.expires = '2027-02-30T00:00:00Z'), SCOPE_END_DATE)
  await bad('the end date has second 60', (r) => void (r.expires = '2027-06-30T23:59:60Z'), SCOPE_END_DATE)
  await bad('the end date is 24:00', (r) => void (r.expires = '2027-06-30T24:00:00Z'), SCOPE_END_DATE)
  await bad('the end date has milliseconds', (r) => void (r.expires = '2027-12-01T00:00:00.000Z'), SCOPE_END_DATE)
  await bad('the end date has an offset', (r) => void (r.expires = '2027-12-01T00:00:00+00:00'), SCOPE_END_DATE)
  await bad('the end date has a lower case t', (r) => void (r.expires = '2027-12-01t00:00:00Z'), SCOPE_END_DATE)
  await bad('the end date is a date only', (r) => void (r.expires = '2027-12-01'), SCOPE_END_DATE)
  await bad('the end date is a number', (r) => void (r.expires = 1_827_619_200_000), SCOPE_END_DATE)
  // Two faults: the text of the first group.
  await bad(
    'one more key and a project with no role: the fields first',
    (r) => Object.assign(r, { note: '', project: 'xpscapes' }),
    GRANT_FORM,
  )
  await bad(
    'a project with no role and root version 0: the role first',
    (r) => Object.assign(r, { project: 'xpscapes', rootVersion: 0 }),
    SCOPE_ROLE,
  )
  await bad(
    'previous not valid and validThrough of another project: the previous record first',
    (r) => Object.assign(r, { previous: 'x', validThrough: { ...through, project: 'software:other' } }),
    SCOPE_PREVIOUS,
  )
  await bad(
    'a delegate with a chain and bounds with no owner: the delegate first',
    (r) =>
      Object.assign(r, {
        delegate: { ...grant.delegate, chain: root.chain },
        rotation: { minThreshold: 1, allowedOwners: [] },
      }),
    SCOPE_DELEGATE,
  )
  await bad(
    'a delegate with no owner and bounds with one more key: the delegate first',
    (r) =>
      Object.assign(r, {
        delegate: { owners: [], threshold: 1 },
        rotation: { minThreshold: 1, allowedOwners: [owner.id], x: 1 },
      }),
    SCOPE_DELEGATE,
  )
  await bad(
    'bounds that do not hold the delegate and a bad end date: the bounds first',
    (r) =>
      Object.assign(r, { rotation: { minThreshold: 1, allowedOwners: [other.id] }, expires: '2027-02-30T00:00:00Z' }),
    SCOPE_BOUNDS,
  )

  // ------------------------------------------------------------------ revokes

  const revoke: ScopeRevoke = {
    v: 1,
    kind: 'scope-revoke',
    root,
    rootVersion: 1,
    project: 'software:xpscapes-cli',
    branch: 'main',
    previous: stmt('the grant'),
    validThrough: null,
  }
  const revokes: RecordRow[] = []
  async function revokeRow(name: string, bytes: Uint8Array, refusal: string | null) {
    let answer: string | null = null
    let decoded: ScopeRevoke | undefined
    try {
      decoded = decodeRevoke(bytes)
    } catch (error) {
      answer = message(error)
    }
    if (answer !== refusal) throw new Error(`revokes, ${name}: ${answer}`)
    const row: RecordRow = { name, bytes: hex(bytes), refusal }
    if (decoded) {
      if (hex(encodeRevoke(decoded)) !== row.bytes) throw new Error(`revokes, ${name}: the encoder gives other bytes`)
      row.id = await recordId('stmt1', bytes)
      row.slot = await scopeSlot(decoded)
    }
    revokes.push(row)
  }
  const badRevoke = (name: string, edit: (r: Record<string, Value>) => void, refusal: string) => {
    const r = raw(revoke)
    edit(r)
    return revokeRow(name, encodeRecord(r), refusal)
  }
  await revokeRow('the smallest revoke: it keeps no release of the segment', encodeRevoke(revoke), null)
  await revokeRow('a revoke that keeps the releases up to 41', encodeRevoke({ ...revoke, validThrough: through }), null)
  await revokeRow(
    'a revoke of a registry at root version 65,536',
    encodeRevoke({
      ...revoke,
      rootVersion: 65_536,
      project: 'registry:xpscapes',
      validThrough: { ...through, project: 'registry:xpscapes', sequence: 0 },
    }),
    null,
  )
  await revokeRow('bytes that are not canonical: one more byte', Uint8Array.of(...encodeRevoke(revoke), 0), REVOKE_FORM)
  await badRevoke('more than 65,536 bytes', (r) => void (r.pad = 'x'.repeat(65_536)), REVOKE_FORM)
  await revokeRow(
    'a revoke of 65,536 bytes whose previous record is a long text: the text of the previous record',
    sized(raw(revoke), 'previous', 65_536),
    SCOPE_PREVIOUS,
  )
  await revokeRow(
    'a revoke of 65,537 bytes whose previous record is a long text: the size first',
    sized(raw(revoke), 'previous', 65_537),
    REVOKE_FORM,
  )
  await badRevoke('an end date, as a grant has', (r) => void (r.expires = grant.expires), REVOKE_FORM)
  await badRevoke('no validThrough', (r) => void delete r.validThrough, REVOKE_FORM)
  await badRevoke(
    'a key renamed: validthrough in place of validThrough',
    (r) => {
      r.validthrough = r.validThrough!
      delete r.validThrough
    },
    REVOKE_FORM,
  )
  await badRevoke('v is 2', (r) => void (r.v = 2), REVOKE_FORM)
  await badRevoke('the kind of a grant', (r) => void (r.kind = 'scope-grant'), REVOKE_FORM)
  await badRevoke('root has one more key', (r) => void ((r.root as Record<string, Value>).version = 1), REVOKE_FORM)
  await badRevoke('the branch has a control character', (r) => void (r.branch = 'main\t'), REVOKE_FORM)
  await badRevoke('a project with no role: the text of the fields', (r) => void (r.project = 'xpscapes'), REVOKE_FORM)
  await badRevoke(
    'a root place with a role: the text of the fields',
    (r) => void ((r.root as Record<string, Value>).project = 'registry:x'),
    REVOKE_FORM,
  )
  await badRevoke('previous is null', (r) => void (r.previous = null), SCOPE_PREVIOUS)
  await badRevoke('previous is no statement ID', (r) => void (r.previous = 'stmt1:00'), SCOPE_PREVIOUS)
  await badRevoke('root version 0', (r) => void (r.rootVersion = 0), SCOPE_PREVIOUS)
  await badRevoke('root version 65,537', (r) => void (r.rootVersion = 65_537), SCOPE_PREVIOUS)
  await badRevoke(
    'validThrough names another branch',
    (r) => void (r.validThrough = { ...through, branch: 'x' }),
    SCOPE_THROUGH,
  )
  await badRevoke('validThrough has one more key', (r) => void (r.validThrough = { ...through, x: 1 }), SCOPE_THROUGH)
  await badRevoke(
    'validThrough has a sequence that is a text',
    (r) => void (r.validThrough = { ...through, sequence: '41' }),
    SCOPE_THROUGH,
  )
  await badRevoke(
    'previous is null and validThrough names another branch: the previous record first',
    (r) => Object.assign(r, { previous: null, validThrough: { ...through, branch: 'x' } }),
    SCOPE_PREVIOUS,
  )

  // ------------------------------------------------------------------ heads

  const scope: HeadScope = {
    project: 'software:xpscapes-cli',
    branch: 'main',
    tip: stmt('the grant'),
    delegateTop: null,
  }
  const head: ScopeHead = {
    v: 1,
    kind: 'scope-head',
    root,
    rootTop: null,
    scopes: [scope],
    expires: '2027-01-14T00:00:00Z',
    signers: [signer.id],
  }
  const signed = (bytes: Uint8Array, by: Person): ReleaseSignature => ({
    person: by.id,
    key: by.device.publicKey,
    signature: by.device.sign(bytes, HEAD_NAMESPACE),
  })
  const heads: HeadRow[] = []
  async function headRow(name: string, bytes: Uint8Array, signatures: unknown[], refusal: string | null) {
    let answer: string | null = null
    let decoded: ScopeHead | undefined
    try {
      decoded = decodeHead({ bytes, signatures: signatures as ReleaseSignature[] })
    } catch (error) {
      answer = message(error)
    }
    if (answer !== refusal) throw new Error(`heads, ${name}: ${answer}`)
    const row: HeadRow = { name, bytes: hex(bytes), signatures, refusal }
    if (decoded) {
      if (hex(encodeHead(decoded)) !== row.bytes) throw new Error(`heads, ${name}: the encoder gives other bytes`)
      row.id = await recordId('stmt1', bytes)
    }
    heads.push(row)
  }
  /** A head of the record `value`, signed by the one head signer. */
  const headOf = (value: ScopeHead, refusal: string | null, name: string) => {
    const bytes = encodeHead(value)
    return headRow(name, bytes, [signed(bytes, signer)], refusal)
  }
  const badHead = (name: string, edit: (r: Record<string, Value>) => void, refusal: string) => {
    const r = raw(head)
    edit(r)
    const bytes = encodeRecord(r)
    return headRow(name, bytes, [signed(bytes, signer)], refusal)
  }
  const headBytes = encodeHead(head)
  const item = signed(headBytes, signer)
  const badItems = (name: string, items: unknown[], refusal: string | null) => headRow(name, headBytes, items, refusal)

  await headOf(head, null, 'the smallest head')
  await headOf(
    {
      ...head,
      rootTop: stmt('a change of the root'),
      scopes: [{ ...scope, delegateTop: stmt('a change of the delegate') }],
    },
    null,
    'a head after a change of the root and a change of the delegate',
  )
  const roleNames = Array.from({ length: 32 }, (_, i) => `n${String(i).padStart(2, '0')}`)
  const many: HeadScope[] = roleNames
    .flatMap((n) => [
      { project: 'registry:' + n, branch: 'main', tip: stmt('tip r' + n), delegateTop: stmt('top r' + n) },
      { project: 'software:' + n, branch: 'main', tip: stmt('tip s' + n), delegateTop: null },
    ])
    .toSorted((a, b) => (a.project < b.project ? -1 : 1))
  const signers16 = people.slice(1, 17)
  const largest: ScopeHead = { ...head, scopes: many, signers: ids(signers16), expires: '9999-12-31T23:59:59Z' }
  const largestBytes = encodeHead(largest)
  await headRow(
    'the largest head: 64 scopes, 16 signers and 16 signatures',
    largestBytes,
    signers16.map((p) => signed(largestBytes, p)),
    null,
  )
  await headOf(
    {
      ...head,
      scopes: [
        { ...scope, branch: 'main' },
        { ...scope, branch: 'release' },
        { ...scope, project: 'software:xpscapes-cly' },
      ],
    },
    null,
    'two branches of one project, sorted by project, then branch',
  )
  const two = { ...head, signers: ids([signer, other]) }
  const twoBytes = encodeHead(two)
  await headRow('two signers, and only one has an item', twoBytes, [signed(twoBytes, signer)], null)
  const pairBytes = encodeHead({ ...head, signers: ids([twoDevices, signer]) })
  const twoKeys = testKey('ed25519', 'scope form two devices device 1')
  await headRow(
    'two items of one person with two devices',
    pairBytes,
    [
      signed(pairBytes, twoDevices),
      { person: twoDevices.id, key: twoKeys.publicKey, signature: twoKeys.sign(pairBytes, HEAD_NAMESPACE) },
    ],
    null,
  )
  await badItems('the same item twice', [item, item], null)
  await badItems(
    'the longest signature text in its one form up to the limit: 32,767 characters',
    [{ ...item, signature: oneFormText(32_768) }],
    null,
  )
  await badItems(
    'a signature text of exactly 32,768 characters, not in the one form',
    [{ ...item, signature: 'x'.repeat(32_768) }],
    null,
  )
  // The file.
  await badItems('no signature item', [], HEAD_FORM)
  await badItems(
    '17 signature items',
    Array.from({ length: 17 }, () => item),
    HEAD_FORM,
  )
  await badItems('a signature text of 32,769 characters', [{ ...item, signature: 'x'.repeat(32_769) }], HEAD_FORM)
  await badItems('an item with one more key', [{ ...item, keylog: signer.id }], HEAD_FORM)
  await badItems('an item with no key', [{ person: item.person, signature: item.signature }], HEAD_FORM)
  await badItems('an item whose signature is a number', [{ ...item, signature: 7 }], HEAD_FORM)
  await badItems('an item that is a list', [[item.person, item.key, item.signature]], HEAD_FORM)
  await badItems('an item of a person who is not a signer', [signed(headBytes, other)], HEAD_FORM)
  await badItems('an item with a key and a comment', [{ ...item, key: item.key + ' box' }], HEAD_FORM)
  await badItems('an item with a key that is not base64', [{ ...item, key: 'ssh-ed25519 !!!!' }], HEAD_FORM)
  // The record.
  await headRow('bytes that are not canonical: one more byte', Uint8Array.of(...headBytes, 0), [item], HEAD_FORM)
  await badHead('more than 65,536 bytes', (r) => void (r.pad = 'x'.repeat(65_536)), HEAD_FORM)
  for (const [size, refusal] of [
    [65_536, HEAD_SCOPES],
    [65_537, HEAD_FORM],
  ] as const) {
    const bytes = sized(raw(head), 'scopes', size)
    await headRow(
      size === 65_536
        ? 'a head of 65,536 bytes whose scopes are a long text: the text of the scopes'
        : 'a head of 65,537 bytes whose scopes are a long text: the size first',
      bytes,
      [signed(bytes, signer)],
      refusal,
    )
  }
  await badHead('no signers', (r) => void delete r.signers, HEAD_FORM)
  await badHead('one more key', (r) => void (r.issued = head.expires), HEAD_FORM)
  await badHead(
    'a key renamed: scope in place of scopes',
    (r) => {
      r.scope = r.scopes!
      delete r.scopes
    },
    HEAD_FORM,
  )
  await badHead('v is 2', (r) => void (r.v = 2), HEAD_FORM)
  await badHead('the kind of a grant', (r) => void (r.kind = 'scope-grant'), HEAD_FORM)
  await badHead('root has one more key', (r) => void ((r.root as Record<string, Value>).version = 1), HEAD_FORM)
  await badHead(
    'a root place with a role',
    (r) => void ((r.root as Record<string, Value>).project = 'software:x'),
    HEAD_FORM,
  )
  await badHead('rootTop is no statement ID', (r) => void (r.rootTop = root.chain), HEAD_FORM)
  await badHead('the end date is 30 February', (r) => void (r.expires = '2027-02-30T00:00:00Z'), HEAD_FORM)
  await badHead('the end date has milliseconds', (r) => void (r.expires = '2027-01-14T00:00:00.000Z'), HEAD_FORM)
  await badHead('the signers are empty', (r) => void (r.signers = []), HEAD_FORM)
  await badHead('17 signers', (r) => void (r.signers = ids(people.slice(1, 18))), HEAD_FORM)
  await badHead(
    'the signers are not sorted',
    (r) => void (r.signers = [...ids([signer, other])].toReversed()),
    HEAD_FORM,
  )
  await badHead('a signer twice', (r) => void (r.signers = [signer.id, signer.id]), HEAD_FORM)
  await badHead(
    'a signer that is no key log ID',
    (r) => void (r.signers = [signer.id.replace('keylog1:', 'stmt1:')]),
    HEAD_FORM,
  )
  // The scopes.
  const sc = (edit: (s: Record<string, Value>) => void) => (r: Record<string, Value>) => {
    const s = raw(scope)
    edit(s)
    r.scopes = [s]
  }
  await badHead('no scope', (r) => void (r.scopes = []), HEAD_SCOPES)
  await badHead(
    '65 scopes',
    (r) => void (r.scopes = [...many, { ...scope, project: 'software:zz' }] as unknown as Value),
    HEAD_SCOPES,
  )
  await badHead(
    'the scopes are not sorted',
    (r) => void (r.scopes = [many[1]!, many[0]!] as unknown as Value),
    HEAD_SCOPES,
  )
  await badHead('one scope twice', (r) => void (r.scopes = [scope, scope] as unknown as Value), HEAD_SCOPES)
  await badHead(
    'a scope with one more key',
    sc((s) => void (s.after = null)),
    HEAD_SCOPES,
  )
  await badHead(
    'a scope with no delegateTop',
    sc((s) => void delete s.delegateTop),
    HEAD_SCOPES,
  )
  await badHead(
    'a scope of a project with no role',
    sc((s) => void (s.project = 'xpscapes')),
    HEAD_SCOPES,
  )
  await badHead(
    'a scope with an empty branch',
    sc((s) => void (s.branch = '')),
    HEAD_SCOPES,
  )
  await badHead(
    'a tip that is null',
    sc((s) => void (s.tip = null)),
    HEAD_SCOPES,
  )
  await badHead(
    'a tip that is no statement ID',
    sc((s) => void (s.tip = 'stmt1:')),
    HEAD_SCOPES,
  )
  await badHead(
    'a delegateTop that is the ID of a policy',
    sc((s) => void (s.delegateTop = root.chain)),
    HEAD_SCOPES,
  )
  await badHead('the scopes are a map', (r) => void (r.scopes = scope as unknown as Value), HEAD_SCOPES)
  await badHead(
    'no scope and the signers not sorted: the head text first',
    (r) => Object.assign(r, { scopes: [], signers: [...ids([signer, other])].toReversed() }),
    HEAD_FORM,
  )
  await headRow(
    'no scope and an item of a person who is not a signer: the head text first',
    encodeRecord({ ...raw(head), scopes: [] }),
    [signed(headBytes, other)],
    HEAD_FORM,
  )

  // ------------------------------------------------------------------ root files

  const bootstrap: RootBootstrap = {
    v: 1,
    project: 'xpscapes',
    branch: 'root',
    first,
    logs: ids([owner, signer]).map((id) => logOf(people.find((p) => p.id === id)!)),
  }
  const bootstraps: BootstrapRow[] = []
  async function bootstrapRow(name: string, bytes: Uint8Array, refusal: string | null) {
    let answer: string | null = null
    let chain: string | undefined
    try {
      chain = (await loadBootstrap(bytes)).pin.first.id
    } catch (error) {
      answer = message(error)
    }
    if (answer !== refusal) throw new Error(`bootstraps, ${name}: ${answer}`)
    bootstraps.push(
      chain === undefined ? { name, bytes: hex(bytes), refusal } : { name, bytes: hex(bytes), refusal, chain },
    )
  }
  const rootFile = (value: RootBootstrap, name: string) => bootstrapRow(name, encodeBootstrap(value), null)
  const badRoot = (name: string, edit: (r: Record<string, Value>) => void, refusal: string) => {
    const r = raw(bootstrap)
    edit(r)
    return bootstrapRow(name, encodeRecord(r), refusal)
  }
  const logsOf = (list: readonly Person[]) => list.toSorted((a, b) => (a.id < b.id ? -1 : 1)).map((p) => logOf(p))

  await rootFile(bootstrap, 'the smallest root file: one owner and one head signer')
  const big = people.slice(0, 32)
  const bigFirst: PolicyContent = {
    owners: ids(big.slice(0, 16)),
    threshold: 16,
    requiredSuites: ['ssh-ed25519'],
    requireAttested: true,
    requireSourceTree: true,
    forbidGuardians: false,
    headSigners: { owners: ids(big.slice(16)), threshold: 16 },
  }
  await rootFile(
    { ...bootstrap, project: 'r'.repeat(512), branch: 'b'.repeat(512), first: bigFirst, logs: logsOf(big) },
    'the largest root file: 16 owners, 16 head signers and every optional field of a first policy',
  )
  const twoRoot: RootBootstrap = {
    ...bootstrap,
    project: 'my scape',
    branch: 'été',
    first: { owners: [twoDevices.id], threshold: 1, headSigners: { owners: [signer.id], threshold: 1 } },
    logs: logsOf([twoDevices, signer]),
  }
  await rootFile(
    twoRoot,
    'an owner whose first entry has two devices and two signatures, and a root place outside ASCII',
  )
  // The signatures of a log item: strictly ascending by their UTF-8 bytes, so one root has one byte string.
  const ascendingSignatures = twoDevices.first.signatures.toSorted(compareUtf8)
  const withSignatures = (signatures: string[]) => {
    const r = raw(twoRoot)
    const logs = r.logs as Record<string, Value>[]
    const at = logs.findIndex((l) => l.bytes === base64(twoDevices.first.bytes))
    logs[at]!.signatures = signatures
    return encodeRecord(r)
  }
  await bootstrapRow(
    'the two signatures of the first entry of the owner swapped',
    withSignatures(ascendingSignatures.toReversed()),
    ROOT_FILE_LOGS,
  )
  await bootstrapRow(
    'one signature of the first entry of the owner two times, with the other signature after them',
    withSignatures([ascendingSignatures[0]!, ...ascendingSignatures]),
    ROOT_FILE_LOGS,
  )
  // The fields and the first policy.
  await bootstrapRow(
    'bytes that are not canonical: one more byte',
    Uint8Array.of(...encodeBootstrap(bootstrap), 0),
    ROOT_FILE_FORM,
  )
  await bootstrapRow('a list, not a map', encodeRecord([1]), ROOT_FILE_FORM)
  await badRoot('no logs', (r) => void delete r.logs, ROOT_FILE_FORM)
  await badRoot(
    'a key renamed: log in place of logs',
    (r) => {
      r.log = r.logs!
      delete r.logs
    },
    ROOT_FILE_FORM,
  )
  await badRoot('one more key: the chain', (r) => void (r.chain = root.chain), ROOT_FILE_FORM)
  await badRoot('v is 2', (r) => void (r.v = 2), ROOT_FILE_FORM)
  await badRoot('the project is empty', (r) => void (r.project = ''), ROOT_FILE_FORM)
  await badRoot('the branch has a line end', (r) => void (r.branch = 'root\n'), ROOT_FILE_FORM)
  const fp = (edit: (f: Record<string, Value>) => void) => (r: Record<string, Value>) => {
    const f = raw(first)
    edit(f)
    r.first = f
  }
  await badRoot(
    'first has a version and a chain',
    fp((f) => Object.assign(f, { version: 2, chain: root.chain })),
    ROOT_FILE_FORM,
  )
  await badRoot(
    'first has a chain alone',
    fp((f) => void (f.chain = root.chain)),
    ROOT_FILE_FORM,
  )
  await badRoot(
    'first has an id',
    fp((f) => void (f.id = root.chain)),
    ROOT_FILE_FORM,
  )
  await badRoot(
    'first has threshold 2 of one owner',
    fp((f) => void (f.threshold = 2)),
    ROOT_FILE_FORM,
  )
  await badRoot(
    'first names an owner as a head signer',
    fp((f) => void (f.headSigners = { owners: [owner.id], threshold: 1 })),
    ROOT_FILE_FORM,
  )
  await badRoot(
    'first has head signers with one more key',
    fp((f) => void (f.headSigners = { owners: [signer.id], threshold: 1, x: 1 })),
    ROOT_FILE_FORM,
  )
  await badRoot('first is null', (r) => void (r.first = null), ROOT_FILE_FORM)
  // The role.
  await badRoot('a root place with a role', (r) => void (r.project = 'software:xpscapes'), SCOPE_ROLE)
  await badRoot('a root place with a role prefix and a bad name', (r) => void (r.project = 'registry:Xp'), SCOPE_ROLE)
  // The head signers.
  await badRoot(
    'first names no head signers',
    (r) => Object.assign(r, { first: { owners: [owner.id], threshold: 1 }, logs: logsOf([owner]) }),
    ROOT_HEAD_SIGNERS,
  )
  // The logs.
  await badRoot('the log of the head signer is missing', (r) => void (r.logs = logsOf([owner])), ROOT_FILE_LOGS)
  await badRoot('the log of the owner is missing', (r) => void (r.logs = logsOf([signer])), ROOT_FILE_LOGS)
  await badRoot(
    'the log of a person who is neither an owner nor a head signer in place of the log of the head signer',
    (r) => void (r.logs = logsOf([owner, other])),
    ROOT_FILE_LOGS,
  )
  await badRoot('one more log of another person', (r) => void (r.logs = logsOf([owner, signer, other])), ROOT_FILE_LOGS)
  await badRoot('the logs are not sorted', (r) => void (r.logs = logsOf([owner, signer]).toReversed()), ROOT_FILE_LOGS)
  await badRoot('the log of the owner twice', (r) => void (r.logs = logsOf([owner, owner])), ROOT_FILE_LOGS)
  await badRoot('no log', (r) => void (r.logs = []), ROOT_FILE_LOGS)
  await badRoot('33 logs', (r) => void (r.logs = logsOf(people.slice(0, 33))), ROOT_FILE_LOGS)
  await badRoot('the logs are a map', (r) => void (r.logs = logOf(owner)), ROOT_FILE_LOGS)
  const lg = (edit: (l: Record<string, Value>) => void) => (r: Record<string, Value>) => {
    const logs = logsOf([owner, signer]) as unknown as Record<string, Value>[]
    edit(logs[0]!)
    r.logs = logs
  }
  await badRoot(
    'a log with one more key',
    lg((l) => void (l.person = owner.id)),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'a log with no signatures',
    lg((l) => void delete l.signatures),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'entry bytes that are not base64',
    lg((l) => void (l.bytes = '!!!!')),
    ROOT_FILE_LOGS,
  )
  const paddedSource = Buffer.from(logOf(owner).bytes, 'base64')
  const unpadded = Buffer.concat([paddedSource, Buffer.from([0x20])])
    .toString('base64')
    .replace(/=+$/, '')
  await badRoot(
    'entry bytes in base64 with no padding',
    lg((l) => void (l.bytes = unpadded)),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'entry bytes in base64 with a line end',
    lg((l) => void (l.bytes = (l.bytes as string) + '\n')),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'entry bytes in base64 whose unused bits are not zero',
    lg((l) => void (l.bytes = spare(l.bytes as string))),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'empty entry bytes',
    lg((l) => void (l.bytes = '')),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'a signature that is not in its one form: no line end at the end',
    lg((l) => void (l.signatures = [(l.signatures as string[])[0]!.replace(/\n$/, '')])),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'a signature that is a number',
    lg((l) => void (l.signatures = [7])),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'a signature of another key',
    lg((l) => void (l.signatures = [other.device.sign(owner.first.bytes, KEYLOG_NAMESPACE)])),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    'no signature',
    lg((l) => void (l.signatures = [])),
    ROOT_FILE_LOGS,
  )
  await badRoot(
    '17 signatures',
    lg((l) => void (l.signatures = Array.from({ length: 17 }, () => (l.signatures as string[])[0]!))),
    ROOT_FILE_LOGS,
  )
  const second = await rotation(owner.first, 1, owner.next, [owner.device], [owner.next])
  await badRoot(
    'the second entry of a log in place of the first entry',
    lg((l) => Object.assign(l, { bytes: base64(second.bytes), signatures: second.signatures })),
    ROOT_FILE_LOGS,
  )
  // Two faults: the text of the first group.
  await badRoot(
    'v is 2 and a root place with a role: the fields first',
    (r) => Object.assign(r, { v: 2, project: 'software:x' }),
    ROOT_FILE_FORM,
  )
  await badRoot(
    'a root place with a role and no head signers: the role first',
    (r) => Object.assign(r, { project: 'software:x', first: { owners: [owner.id], threshold: 1 } }),
    SCOPE_ROLE,
  )
  await badRoot(
    'no head signers and no log: the head signers first',
    (r) => Object.assign(r, { first: { owners: [owner.id], threshold: 1 }, logs: [] }),
    ROOT_HEAD_SIGNERS,
  )

  return { grants, revokes, heads, bootstraps }
}
