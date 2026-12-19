import { expect, it } from 'vitest'
import { testKey, inception, rotation } from '@xpscapes/protocol/testing'
import { recordId } from '@xpscapes/protocol/record'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRelease, RELEASE_NAMESPACE } from '@xpscapes/protocol/release'
import { digest, pack, unpack } from './package.ts'
import { CLOSURE_ID } from './closure.ts'
import {
  audition,
  borrow,
  compareReference,
  decodeReference,
  encodeReference,
  MAX_REFERENCE,
  parseReference,
  REFERENCE_NAME,
  type Reference,
} from './reuse.ts'

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64')
const bytes = (s: string) => new TextEncoder().encode(s)
async function song(key: string, light: string) {
  return pack(
    new Map([
      ['scape.pal', bytes('(scape "Room")')],
      ['content/key.pal', bytes(key)],
      ['content/control/light.pal', bytes(light)],
      ['content/synth/veil.pal', bytes('(synth (osc saw) (filter lowpass :cutoff (* 1800 control/light)))')],
      ['content/band/pad.pal', bytes('(synth/veil :notes (0 3 5))')],
      ['content/unrelated.pal', bytes('42')],
      ['content/assets/horn.wav', bytes('sample: ' + key)],
      ['public/screens/review/index.html', bytes('program')],
      ['statements/other.json', bytes('{}')],
    ]),
  )
}
it('auditions explicit dependencies, keeps the receiving key, and carries no programs or statements', async () => {
  const source = await song('d', '0.5')
  const host = await song('e', '0.3')
  const original = host.data.slice()
  const part = await borrow(source.data, 'band/pad', { pin: source.id })
  expect(part.reference).toMatchObject({ mode: '@static', manifest: source.id, entry: 'band/pad' })
  expect([...part.files.keys()].toSorted()).toEqual([
    'content/band/pad.pal',
    'content/control/light.pal',
    'content/synth/veil.pal',
  ])
  expect(part.reference.closure).toMatch(/^closure2:[0-9a-f]{64}$/)
  const trial = await audition(host.data, part)
  expect(trial.changed).toEqual(['control/light'])
  expect(trial.contextChanged).toBe(true)
  const draft = await unpack(trial.preview.data)
  expect(draft.files.get('content/key.pal')).toEqual(bytes('e'))
  expect(draft.files.get('content/control/light.pal')).toEqual(bytes('0.5'))
  expect(draft.programs.size).toBe(0)
  expect(draft.files.has('statements/other.json')).toBe(false)
  expect(host.data).toEqual(original)
  await expect(borrow(source.data, 'band/pad', { pin: host.id })).rejects.toThrow(/digest/)
})
it('can borrow a single media file and refuses broken references', async () => {
  const source = await song('d', '1')
  const media = await borrow(source.data, 'assets/horn', { pin: source.id })
  expect([...media.files.keys()]).toEqual(['content/assets/horn.wav'])
  const other = await song('e', '1')
  expect((await borrow(other.data, 'assets/horn', { pin: other.id })).reference.closure).not.toBe(
    media.reference.closure,
  )
  const invalid = await song('c', 'control/gone')
  await expect(borrow(invalid.data, 'band/pad', { pin: invalid.id })).rejects.toThrow(/control\/gone/)
})
it('checks one signed successor at a time and never updates the saved copy', async () => {
  const source = await song('d', '1')
  const update = await song('d', '0')
  const key = testKey(),
    first = await inception([key], [testKey('sk-ed25519')])
  const person = await recordId('keylog1', first.bytes)
  const project = 'project1:local',
    branch = 'branch1:local'
  const policyBody = { owners: [person], threshold: 1 }
  const policy = { id: await policyId(policyBody), ...policyBody }
  const trust = JSON.stringify({
    project,
    branch,
    policy,
    logs: [[{ bytes: b64(first.bytes), signatures: first.signatures }]],
    changes: [],
    follow: [],
    root: null,
    heads: [],
  })
  function proof(manifest: string, previous: string | null = null) {
    const record = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch,
      commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
      manifest,
      previous,
      sequence: previous ? 1 : 0,
      policy: policy.id,
      signers: [{ person, keylog: person }],
    })
    return JSON.stringify({
      bytes: b64(record),
      signatures: [{ person, key: key.publicKey, signature: key.sign(record, RELEASE_NAMESPACE) }],
    })
  }
  const old = await borrow(source.data, 'band/pad', { proof: proof(source.id), trust })
  expect(old.reference.mode).toBe('@dynamic')
  if (old.reference.mode !== '@dynamic') throw Error()
  const saved = old.reference
  const original = JSON.stringify(saved)
  const now = await borrow(update.data, 'band/pad', { proof: proof(update.id, saved.release), trust, saved })
  expect(now.update).toBe('available')
  expect(now.reference.closure).toBe(now.id)
  // The same release gives the same record, so its bytes and its file name stay.
  const same = await borrow(source.data, 'band/pad', { proof: proof(source.id), trust, saved })
  expect(same.update).toBe('unchanged')
  expect(same.reference).toEqual(saved)
  await expect(
    borrow(source.data, 'band/pad', {
      proof: proof(source.id),
      trust,
      saved: { ...saved, closure: 'closure3:' + '0'.repeat(64) },
    }),
  ).rejects.toThrow(/saved reference/)
  await expect(
    borrow(source.data, 'band/pad', {
      proof: proof(source.id),
      trust,
      saved: { ...saved, closure: saved.closure.replace('closure2:', 'closure1:') },
    }),
  ).rejects.toThrow('Invalid saved reference.')
  expect(now.reference.closure).not.toBe(saved.closure)
  expect(JSON.stringify(saved)).toBe(original)
  await expect(
    borrow(update.data, 'band/pad', { proof: proof(update.id, 'stmt1:' + '0'.repeat(64)), trust, saved }),
  ).rejects.toThrow(/successor|conflict/)
  await expect(borrow(source.data, 'synth/veil', { proof: proof(source.id), trust, saved })).rejects.toThrow(/entry/)
})

it('gives the proofs of the later releases to the reader of a release that a removed device signed', async () => {
  const source = await song('d', '1')
  const laptop = testKey(),
    phone = testKey(),
    paper = testKey()
  const first = await inception([laptop, phone], [paper])
  const person = await recordId('keylog1', first.bytes)
  const project = 'project1:local',
    branch = 'branch1:local'
  const policyBody = { owners: [person], threshold: 1 }
  const policy = { id: await policyId(policyBody), ...policyBody }
  // Releases 0 and 1, signed by the phone. The owner removes the phone and keeps release 1.
  const proofs: string[] = []
  const ids: string[] = []
  for (let sequence = 0; sequence < 2; sequence++) {
    const record = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch,
      commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
      manifest: source.id,
      previous: ids.at(-1) ?? null,
      sequence,
      policy: policy.id,
      signers: [{ person, keylog: person }],
    })
    ids.push(await recordId('stmt1', record))
    proofs.push(
      JSON.stringify({
        bytes: b64(record),
        signatures: [{ person, key: phone.publicKey, signature: phone.sign(record, RELEASE_NAMESPACE) }],
      }),
    )
  }
  const removal = await rotation(first, 1, paper, [laptop], [testKey()], { retain: [ids[1]!] })
  const entry = (e: typeof first) => ({ bytes: b64(e.bytes), signatures: e.signatures })
  const trust = JSON.stringify({
    project,
    branch,
    policy,
    logs: [[entry(first), entry(removal)]],
    changes: [],
    follow: [],
    root: null,
    heads: [],
  })
  await expect(borrow(source.data, 'band/pad', { proof: proofs[0]!, trust })).rejects.toThrow(/0 of 1 owners/)
  const part = await borrow(source.data, 'band/pad', { proof: proofs[0]!, trust, later: [proofs[1]!] })
  expect(part.reference).toMatchObject({ mode: '@dynamic', release: ids[0], sequence: 0 })
  // The list goes to openRelease as it is: junk and a copy change nothing.
  const listed = await borrow(source.data, 'band/pad', {
    proof: proofs[0]!,
    trust,
    later: ['not json', proofs[1]!, proofs[0]!, proofs[1]!],
  })
  expect(listed.reference).toEqual(part.reference)
})

const filename = async (body: Uint8Array<ArrayBuffer>) => 'borrow-' + (await digest(body)).slice(7) + '.json'

it('recognizes only exact source records with the matching file name', async () => {
  const reference = {
    mode: '@dynamic' as const,
    project: 'project1:river',
    branch: 'branch1:main',
    entry: 'synth/prism',
    manifest: 'sha256:' + 'a'.repeat(64),
    closure: 'closure2:' + 'b'.repeat(64),
    release: 'stmt1:' + 'c'.repeat(64),
    sequence: 1,
  }
  const raw = encodeReference(reference)
  const name = await filename(raw)
  expect(await decodeReference(name, raw)).toEqual(reference)
  await expect(decodeReference('other.json', raw)).rejects.toThrow(/name/)
  const changed = encodeReference({ ...reference, sequence: 2 })
  await expect(decodeReference(name, changed)).rejects.toThrow(/name/)
  const text = new TextDecoder().decode(raw)
  const bad = [
    text + '\n',
    '\uFEFF' + text,
    text.replace('"mode":', '"borrowed":true,"mode":'),
    text.replace('"mode":', '"extra":0,"mode":'),
    text.replace('synth/prism', '../outside'),
    text.replace('project1:river', '\u202e'),
    text.replace('closure2:', 'sha256:'),
    text.replace('closure2:', 'closure3:'),
    text.replace('stmt1:', 'release:'),
    text.replace('@dynamic', '@static'),
    text.replace('"sequence":1', '"sequence":-1'),
    text.replace('"sequence":1', '"sequence":1.5'),
    'null',
    '[]',
    '{',
  ]
  for (const input of bad) {
    const corrupt = new TextEncoder().encode(input)
    await expect(decodeReference(await filename(corrupt), corrupt)).rejects.toThrow()
  }
  await expect(decodeReference(name, new Uint8Array(MAX_REFERENCE + 1))).rejects.toThrow(/16 KiB/)
  // A part ID is closure2: only. A record with a closure1: ID is refused with a plain reason.
  const first = new TextEncoder().encode(text.replace('closure2:', 'closure1:'))
  await expect(decodeReference(await filename(first), first)).rejects.toThrow('closure does not have the right form.')
})

it('gives one part ID and compares the context with it', async () => {
  const source = await song('d', '0.5')
  const part = await borrow(source.data, 'band/pad', { pin: source.id })
  expect(part.id).toMatch(CLOSURE_ID)
  expect(part.reference.closure).toBe(part.id)
  expect('ids' in part).toBe(false)
  // The same Scape as host sees no change of context. Another key is another context.
  expect((await audition(source.data, part)).contextChanged).toBe(false)
  const host = await song('e', '0.3')
  expect((await audition(host.data, part)).contextChanged).toBe(true)
})

it('compares a recorded ID with the ID of the part', async () => {
  const source = await song('d', '0.5')
  const part = await borrow(source.data, 'band/pad', { pin: source.id })
  const files = (await unpack(source.data)).files
  async function host(reference: Reference) {
    const body = encodeReference(reference)
    const name = await filename(body)
    const copy = new Map(files)
    copy.set('statements/' + name, body)
    const item = await pack(copy)
    return { item, name }
  }
  const same = await host(part.reference)
  const result = await compareReference(same.item.data, same.item.id, same.name, source.data)
  expect(result).toEqual({ sameId: true, changed: [], added: [], removed: [] })
  const { item, name } = await host({ ...part.reference, closure: 'closure2:' + '0'.repeat(64) })
  await expect(compareReference(item.data, item.id, name, source.data)).rejects.toThrow(/does not contain/)
})

it('reads a record without a hash, and names the fault', () => {
  const still = {
    mode: '@static' as const,
    entry: 'control/glow',
    manifest: 'sha256:' + 'a'.repeat(64),
    closure: 'closure2:' + 'b'.repeat(64),
  }
  const moving = {
    ...still,
    mode: '@dynamic' as const,
    project: 'project1:dawn',
    branch: 'branch1:main',
    release: 'stmt1:' + 'c'.repeat(64),
    sequence: 4,
  }
  for (const reference of [still, moving]) expect(parseReference(encodeReference(reference))).toEqual(reference)
  expect(REFERENCE_NAME.test('borrow-' + 'a'.repeat(64) + '.json')).toBe(true)
  const base = new TextDecoder().decode(encodeReference(still))
  const cases: [string, string][] = [
    [base + '\n', 'The record is not in its exact form: compact JSON, fields in the fixed order, no final newline.'],
    [base.slice(0, -1) + ',"note":"x"}', 'The field note is not known.'],
    [JSON.stringify({ ...still, closure: undefined, borrowed: true }), 'The field closure is missing.'],
    [JSON.stringify({ borrowed: false, ...still }), 'The field borrowed must be true.'],
    [JSON.stringify({ borrowed: true, ...still, mode: '@later' }), 'The field mode must be @static or @dynamic.'],
    [JSON.stringify({ borrowed: true, ...still, entry: '../escape' }), 'entry does not have the right form.'],
    [JSON.stringify({ borrowed: true, ...still, manifest: 'sha256:short' }), 'manifest does not have the right form.'],
    [
      JSON.stringify({ borrowed: true, ...still, closure: 'closure3:' + 'b'.repeat(64) }),
      'closure does not have the right form.',
    ],
    [JSON.stringify({ borrowed: true, ...still, entry: 7 }), 'entry must be a text.'],
    [JSON.stringify({ borrowed: true, ...moving, release: 'stmt1:nothing' }), 'release does not have the right form.'],
    [JSON.stringify({ borrowed: true, ...moving, sequence: -1 }), 'sequence must be a whole number.'],
    [JSON.stringify({ borrowed: true, ...moving, sequence: 1.5 }), 'sequence must be a whole number.'],
    [JSON.stringify({ borrowed: true, ...moving, project: '' }), 'project must be a text.'],
    [JSON.stringify({ borrowed: true, ...moving, branch: 'b'.repeat(513) }), 'branch must be a text.'],
    [
      JSON.stringify({ borrowed: true, ...moving, project: 'dawn\u202e' }),
      'The field project holds a control character.',
    ],
    [
      JSON.stringify({ borrowed: true, ...moving, branch: 'main\u009b2J' }),
      'The field branch holds a control character.',
    ],
    [JSON.stringify({ borrowed: true, ...still, project: 'project1:dawn' }), 'The field project is not known.'],
    ['[]', 'An object is needed.'],
    ['{"borrowed":', 'The record is not UTF-8 JSON.'],
  ]
  for (const [input, message] of cases) expect(() => parseReference(bytes(input)), input).toThrow(message)
  expect(() => parseReference(new Uint8Array([0xff]))).toThrow('The record is not UTF-8 JSON.')
  expect(() => parseReference(new Uint8Array(MAX_REFERENCE + 1))).toThrow('The record is larger than 16 KiB.')
})
