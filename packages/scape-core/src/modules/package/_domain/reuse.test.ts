import { expect, it } from 'vitest'
import { testKey, inception } from '@xpscapes/protocol/testing'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE } from '@xpscapes/protocol/release'
import { digest, pack, unpack } from './package.ts'
import { computePolicyId } from './proof.ts'
import { audition, borrow, decodeReference, encodeReference, MAX_REFERENCE } from './reuse.ts'

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64')
const bytes = (s: string) => new TextEncoder().encode(s)
async function song(key: string, light: string, lang = 1) {
  return pack(
    new Map([
      ['scape.pal', bytes('(scape "Room" :language ' + lang + ')')],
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
  expect(part.reference.closure).toMatch(/^closure1:[0-9a-f]{64}$/)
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
  await expect(audition((await song('c', '1', 2)).data, part)).rejects.toThrow(/language/)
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
  const policy = { id: await computePolicyId(policyBody), ...policyBody }
  const trust = JSON.stringify({
    project,
    branch,
    policy,
    logs: [[{ bytes: b64(first.bytes), signatures: first.signatures }]],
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
  expect(now.reference.closure).not.toBe(saved.closure)
  expect(JSON.stringify(saved)).toBe(original)
  await expect(
    borrow(update.data, 'band/pad', { proof: proof(update.id, 'stmt1:' + '0'.repeat(64)), trust, saved }),
  ).rejects.toThrow(/successor|conflict/)
  await expect(borrow(source.data, 'synth/veil', { proof: proof(source.id), trust, saved })).rejects.toThrow(/entry/)
})

const filename = async (body: Uint8Array<ArrayBuffer>) => 'borrow-' + (await digest(body)).slice(7) + '.json'

it('recognizes only exact source records with the matching file name', async () => {
  const reference = {
    mode: '@dynamic' as const,
    project: 'project1:river',
    branch: 'branch1:main',
    entry: 'synth/prism',
    manifest: 'sha256:' + 'a'.repeat(64),
    closure: 'closure1:' + 'b'.repeat(64),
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
    text.replace('closure1:', 'sha256:'),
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
  await expect(decodeReference(name, new Uint8Array(MAX_REFERENCE + 1))).rejects.toThrow(/size/)
})
