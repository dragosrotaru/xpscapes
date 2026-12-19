import { test } from 'node:test'
import { deepEqual, equal, ok, rejects, match } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { archive, iris } from '../../docs/_domain/iris.ts'
import { writtenReply } from '../../docs/_domain/writing.ts'
import sample from '../../docs/_domain/sample.json' with { type: 'json' }
import { compareSource, examine, change, combine, combinePart, selection, packageFile } from './inspect.ts'
import { pack, unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { borrow } from '../../../../../../packages/scape-core/src/modules/package/_domain/reuse.ts'
const { data, id } = await archive(iris())
const source = { file: packageFile(data, 'iris.scape'), pin: id }
const json = (value) => new File([JSON.stringify(value)], 'test.json')
const evidence = { proof: json(sample.proof), trust: json(sample.trust) }
const bytes = (text) => new TextEncoder().encode(text)

test('the source pin, package contents and signer are independent checks', async () => {
  const view = await examine(source)
  equal(view.approval, undefined)
  equal(view.content.title, 'Iris')
  equal(view.content.language, 2)
  equal(view.files.length, 6)
  const original = await examine(source, evidence)
  equal(original.approval.id, sample.id)
  equal(original.approval.sequence, 0)
  await rejects(examine({ ...source, pin: 'sha256:' + '1'.repeat(64) }), /mismatch/)
  await rejects(
    examine(source, { ...evidence, trust: json({ ...sample.trust, branch: 'branch1:river' }) }),
    /another branch/,
  )
  const broken = data.slice()
  broken[broken.length - 1] ^= 1
  await rejects(examine({ ...source, file: packageFile(broken) }), /digest mismatch/)
  await rejects(
    examine(source, { ...evidence, proof: new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'too large.json') }),
    /2 MiB/,
  )
  await rejects(examine({ file: { size: 256 * 1024 * 1024 + 1 } }), /256 MiB/)
})
test('the same cutoff can change only the patch or its shared input and the picture', async () => {
  const original = await examine(source, evidence)
  const items = original.content.entries
  const filter = items.find((e) => e.name === 'synth/prism').controls.find((c) => c.key === 'cutoff')
  equal(filter.current, 1290)
  equal(filter.shared.name, 'control/glow')
  const control = { kind: 'control', id: filter.id, value: 1740 }
  const local = await change(source, { ...control, mode: 'local' })
  const shared = await change(source, { ...control, mode: 'shared' })
  equal(local.detail.path, 'content/synth/prism.pal')
  match(local.detail.after, /\+ 750 /)
  ok(!local.detail.affected.includes('picture'))
  equal(shared.detail.path, 'content/control/glow.pal')
  equal(shared.detail.after, '0.8')
  ok(shared.detail.affected.includes('picture'))
  for (const { next } of [local, shared]) {
    equal(next.approval, undefined)
    equal(
      next.content.entries.find((e) => e.name === 'synth/prism').controls.find((c) => c.id === filter.id).current,
      1740,
    )
    await rejects(examine({ file: next.file }, evidence), /mismatch/)
  }
  await rejects(change(source, { ...control, mode: 'shared', value: 2500 }), /shared range/)
  equal((await examine(source, evidence)).id, original.id)
})
test('only the selected bytes change, including when a source has comments and CRLF', async () => {
  const files = (await unpack(data)).files
  files.set('content/control/glow.pal', bytes('  0.55\r\n'))
  files.set('public/screens/hello/index.html', bytes('<b>hello</b>'))
  files.set('statements/borrow-test.json', bytes('{"note":"previous borrow"}'))
  const file = packageFile((await pack(files)).data)
  const view = await examine({ file })
  equal(view.programs, 1)
  const glow = view.content.entries.find((e) => e.name === 'control/glow').controls[0]
  const { next } = await change({ file, pin: view.id }, { kind: 'control', id: glow.id, value: 0.4, mode: 'local' })
  const result = await unpack(new Uint8Array(await next.file.arrayBuffer()), next.id)
  for (const [name, body] of files)
    deepEqual(result.files.get(name), name === 'content/control/glow.pal' ? bytes('  0.4\r\n') : body)
})
test('a borrow preview includes the source dependencies and reports effects in the other Scape', async () => {
  const part = await selection(source, 'synth/prism')
  deepEqual(part.paths.toSorted(), ['content/control/glow.pal', 'content/synth/prism.pal'])
  equal(part.reference.manifest, id)
  equal(part.reference.mode, '@static')
  match(part.reference.closure, /^closure2:/)
  const host = await archive(iris({ glow: 0.1, tempo: 92 }))
  const preview = await combine(source, 'synth/prism', packageFile(host.data))
  deepEqual(preview.changed, ['control/glow'])
  ok(preview.affected.includes('picture'))
  const view = await examine(preview)
  equal(view.content.entries.find((e) => e.name === 'tempo').source, '92')
  equal(view.content.entries.find((e) => e.name === 'control/glow').source, '0.55')
  await rejects(selection(source, 'missing'), /Missing entry/)
  await rejects(selection({ ...source, pin: host.id }, 'tempo'), /mismatch/)
})
test('a text Scape can receive an idea and a new page without changing the earlier ideas', async () => {
  const book = await writtenReply('A reply', 'Original words')
  const page = { file: packageFile(book.data), pin: book.id }
  const first = await examine(page)
  equal(first.content, undefined)
  equal(first.ideas.length, 2)
  const { next } = await change(page, { kind: 'idea', text: 'My public response', parent: book.idea })
  equal(next.ideas.length, 3)
  deepEqual(next.ideas.at(-1).parents, [book.idea])
  equal(next.ideas.at(-1).work, book.id)
  const edited = await change({ file: next.file, pin: next.id }, { kind: 'page', text: 'Different words' })
  equal(edited.next.book, 'Different words')
  deepEqual(edited.next.ideas, next.ideas)
  await rejects(change(page, { kind: 'idea', text: 'Orphan', parent: id }), /Missing parent/)
  equal((await examine(page)).book, 'Original words')
})
test('the homepage package exposes its controls, sound and model as data', async () => {
  const list = JSON.parse(readFileSync('examples/mirage/selection.json', 'utf8'))
  const { data: mirage } = await pack(
    new Map(list.map((path) => [path, new Uint8Array(readFileSync('examples/mirage/' + path))])),
  )
  const input = { file: packageFile(mirage) }
  const { content, id: pin } = await examine(input)
  ok(content.entries.find((e) => e.name === 'band/heart').controls.some((c) => c.key === 'level'))
  ok(content.assets.some((a) => a.name === 'assets/intro' && a.kind === 'sound'))
  ok(content.assets.some((a) => a.name === 'assets/apollo' && a.kind === 'model'))
  const part = await selection({ ...input, pin }, 'assets/intro')
  deepEqual(part.paths, ['content/assets/intro.mp3'])
})

test('a remix keeps the receiver’s ideas and the exact record that the CLI accepts', async () => {
  const { publicIdea } = await import('../../../../../../packages/scape-core/src/modules/package/_domain/ideas.ts')
  const { readReference, recordName, encodeReference } =
    await import('../../../../../../tooling/cli/src/modules/borrow/_domain/reference.ts')
  const { files } = await unpack(data)
  const idea = await publicIdea({ text: 'A quiet twist' })
  files.set(idea.path, idea.bytes)
  files.set('public/screens/local/index.html', bytes('<p>Custom interface</p>'))
  files.set('content/control/glow.pal', bytes('0.125'))
  const { data: receiver } = await pack(files)
  const result = await combine(source, 'synth/prism', packageFile(receiver))
  const packageData = await unpack(new Uint8Array(await result.file.arrayBuffer()), result.pin)
  const view = await examine(result)
  equal(view.ideas[0].id, idea.id)
  equal(view.programs, 0)
  equal(result.omitted, 1)
  const body = packageData.files.get(result.record)
  const part = await selection(source, 'synth/prism')
  equal(result.record, 'statements/' + recordName(body))
  deepEqual(body, encodeReference(part.reference))
  deepEqual(readReference(part.record.name, part.record.body), part.reference)
  equal(body.at(-1), 125)
  files.set(result.record, bytes('different record'))
  await rejects(combine(source, 'synth/prism', packageFile((await pack(files)).data)), /conflicting record/)
})

test('a saved part cannot go to a Scape of another language or omit a dependency', async () => {
  const { files } = await unpack(data)
  files.set('scape.pal', bytes('(scape "Old" :language 1)'))
  await rejects(combine(source, 'synth/prism', packageFile((await pack(files)).data)), /language 2 only/)
  files.set('scape.pal', bytes('(scape "Old")'))
  files.delete('content/control/glow.pal')
  const { id: pin, data: missing } = await pack(files)
  await rejects(selection({ file: packageFile(missing), pin }, 'synth/prism'), /Missing dependencies/)
})

test('a node cannot substitute a different signed release with the same package', async () => {
  const listing = {
    project: sample.trust.project,
    branch: sample.trust.branch,
    id: sample.id,
    sequence: 0,
    manifest: id,
  }
  equal((await examine(source, { ...evidence, listing })).approval.id, sample.id)
  for (const changed of [
    { id: 'stmt1:' + 'f'.repeat(64) },
    { sequence: 1 },
    { manifest: 'sha256:' + '7'.repeat(64) },
    { branch: 'branch1:fake' },
    { project: 'another' },
  ]) {
    await rejects(examine(source, { ...evidence, listing: { ...listing, ...changed } }), /catalog/)
  }
})

test('the worker recalculates the selected part ID from the package, independent of the listing', async () => {
  const entry = 'synth/prism'
  const part = await selection(source, entry)
  const listed = { id: part.reference.closure, entry, language: part.language }
  equal((await examine(source, undefined, listed)).id, id)
  await rejects(examine(source, undefined, { ...listed, id: 'closure2:' + '1'.repeat(64) }), /part ID/)
  await rejects(examine(source, undefined, { ...listed, entry: 'picture' }), /part ID/)
  await rejects(examine(source, undefined, { ...listed, language: 1 }), /language/)
  await rejects(examine({ file: source.file }, undefined, listed), /Check the source package/)
})

test('a screen declaration can travel without the program, and a program without a control panel', async () => {
  const files = new Map([
    ['scape.pal', bytes('(scape "The Court")')],
    ['content/screen/court.pal', bytes('(page "The Court")')],
  ])
  const open = async () => examine({ file: packageFile((await pack(files)).data) })
  const declaration = await open()
  deepEqual(declaration.screens, [{ name: 'court', count: 0, hasPage: false }])
  files.set('public/screens/court/index.html', bytes('<script src="app.js"></script>'))
  files.set('public/screens/court/app.js', bytes('throw Error("Do not run.")'))
  files.set('public/screens/uncalled/index.html', bytes('<div>Example</div>'))
  const full = await open()
  deepEqual(full.screens, [
    { name: 'court', count: 2, hasPage: true },
    { name: 'uncalled', count: 1, hasPage: true },
  ])
  equal(full.content.entries[0].controls.length, 0)
  const part = await selection({ file: full.file, pin: full.id }, 'screen/court')
  deepEqual(part.paths, ['content/screen/court.pal'])
})

test('a signed reference is optional and the browser and client read the same credit', async () => {
  const { readReference, recordName, encodeReference } =
    await import('../../../../../../tooling/cli/src/modules/borrow/_domain/reference.ts')
  const { decodeReference } = await import('../../../../../../packages/scape-core/src/modules/package/_domain/reuse.ts')
  const checked = { ...source, signed: { ...evidence, release: sample.id } }
  const part = await selection(checked, 'synth/prism')
  equal(part.reference.mode, '@dynamic')
  equal(part.reference.release, sample.id)
  equal(part.reference.sequence, 0)
  const saved = new File([part.record.body], part.record.name)
  deepEqual(readReference(saved.name, part.record.body), part.reference)
  deepEqual(await decodeReference(saved.name, part.record.body), part.reference)
  equal((await selection(checked, 'synth/prism', saved)).update, 'unchanged')
  await rejects(selection(source, 'synth/prism', saved), /owner approval/)
  await rejects(selection(checked, 'picture', saved), /entry/)
  await rejects(selection(checked, 'synth/prism', new File([part.record.body], 'changed.json')), /record name/)
  const altered = encodeReference({ ...part.reference, closure: 'closure2:' + '9'.repeat(64) })
  await rejects(selection(checked, 'synth/prism', new File([altered], recordName(altered))), /disagrees/)
  const exact = await selection(source, 'synth/prism')
  await rejects(selection(checked, 'synth/prism', new File([exact.record.body], exact.record.name)), /checking owner/)
  await rejects(selection({ ...checked, signed: { ...evidence, release: 'wrong' } }, 'synth/prism'), /release changed/)
  await rejects(selection({ ...checked, pin: 'sha256:' + '1'.repeat(64) }, 'synth/prism'), /release changed/)
  const result = await combine(checked, 'synth/prism', source.file)
  const copy = await examine(result)
  deepEqual(copy.sources, { credits: [{ name: saved.name, reference: part.reference }], invalid: [] })
  equal(copy.approval, undefined)
  const stored = await unpack(new Uint8Array(await copy.file.arrayBuffer()))
  equal(stored.files.size, 7)
  deepEqual(stored.files.get('statements/' + saved.name), part.record.body)
})

test('malformed credits are visible without blocking reading, and cannot silently travel into a new remix', async () => {
  const { files } = await unpack(data)
  files.set('statements/borrow-tampered.json', bytes('{}'))
  const corrupt = packageFile((await pack(files)).data)
  const view = await examine({ file: corrupt })
  deepEqual(view.sources, { credits: [], invalid: ['borrow-tampered.json'] })
  await rejects(combine(source, 'synth/prism', corrupt), /unreadable source record/)
})

test('a part ID can be unchanged while file paths or formatting differ, and changes with the media type', async () => {
  const donor = (await unpack(data)).files
  donor.set('content/bell.wav', bytes('the same sound'))
  const original = await pack(donor)
  const input = { pin: original.id, file: packageFile(original.data) }
  const result = await combine(input, 'bell', source.file)
  const name = result.record.slice('statements/'.length)
  const compare = async (files) => {
    const snapshot = await pack(files)
    return compareSource({ file: packageFile(snapshot.data), pin: snapshot.id }, name, input.file)
  }
  const files = (await unpack(new Uint8Array(await result.file.arrayBuffer()))).files
  deepEqual(await compare(files), { sameId: true, changed: [], removed: [], added: [] })
  files.set('content/bell.mp3', files.get('content/bell.wav'))
  files.delete('content/bell.wav')
  deepEqual(await compare(files), {
    sameId: false,
    changed: [],
    removed: ['content/bell.wav'],
    added: ['content/bell.mp3'],
  })
  files.set('content/bell.mp3', bytes('different'))
  equal((await compare(files)).sameId, false)
  await rejects(compareSource(result, name, source.file), /digest mismatch/)
  await rejects(compareSource(result, 'missing.json', input.file), /missing/)
  await rejects(compareSource({ ...result, pin: id }, name, input.file), /digest mismatch/)
  const { recordName, encodeReference } =
    await import('../../../../../../tooling/cli/src/modules/borrow/_domain/reference.ts')
  const altered = encodeReference({
    ...(await selection(input, 'bell')).reference,
    closure: 'closure2:' + '0'.repeat(64),
  })
  files.set('statements/' + recordName(altered), altered)
  const forged = await pack(files)
  await rejects(
    compareSource({ file: packageFile(forged.data), pin: forged.id }, recordName(altered), input.file),
    /does not contain/,
  )
})
test('an edited part keeps its path and compares each linked file independently', async () => {
  const result = await combine(source, 'synth/prism', source.file)
  const name = result.record.slice('statements/'.length)
  const files = (await unpack(new Uint8Array(await result.file.arrayBuffer()))).files
  const prism = 'content/synth/prism.pal'
  files.set(prism, bytes('  ' + new TextDecoder().decode(files.get(prism)) + '\n'))
  const renamed = await pack(files)
  const copy = { pin: renamed.id, file: packageFile(renamed.data) }
  deepEqual(await compareSource(copy, name, source.file), {
    sameId: true,
    changed: [prism],
    removed: [],
    added: [],
  })
  const view = await examine(copy)
  const glow = view.content.entries.find((e) => e.name === 'control/glow').controls[0]
  const { next, detail } = await change(copy, { kind: 'control', id: glow.id, value: 0.65, mode: 'local' })
  equal(detail.path, 'content/control/glow.pal')
  const stored = (await unpack(new Uint8Array(await next.file.arrayBuffer()))).files
  equal(new TextDecoder().decode(stored.get('content/control/glow.pal')).trim(), '0.65')
  equal((await compareSource({ file: next.file, pin: next.id }, name, source.file)).sameId, false)
})

test('a mixed-case Pal extension is not an expression file', async () => {
  const { files } = await unpack(data, id)
  files.set('content/control/glow.PAL', files.get('content/control/glow.pal'))
  await rejects(pack(files), /Unsupported package path/)
})

test('the worker verifies closure2 listed parts, decodes closure2 credits and rejects tampered IDs', async () => {
  const entry = 'synth/prism'
  const checked = await borrow(data, entry, { pin: id })
  match(checked.id, /^closure2:[0-9a-f]{64}$/)
  const listed = { id: checked.id, entry, language: checked.language }
  equal((await examine(source, undefined, listed)).id, id)
  await rejects(examine(source, undefined, { ...listed, id: 'closure2:' + '1'.repeat(64) }), /part ID/)
  await rejects(examine(source, undefined, { ...listed, entry: 'picture' }), /part ID/)
  await rejects(examine(source, undefined, { ...listed, language: 1 }), /language/)
  await rejects(examine(source, undefined, { ...listed, id: 'closure3:' + '1'.repeat(64) }), /part ID/)

  const remixed = await combinePart(checked, source.file)
  const view = await examine(remixed)
  equal(view.sources.invalid.length, 0)
  equal(view.sources.credits.length, 1)
  equal(view.sources.credits[0].reference.closure, checked.id)
  deepEqual(await compareSource(remixed, remixed.record.slice('statements/'.length), source.file), {
    sameId: true,
    changed: [],
    removed: [],
    added: [],
  })
})

test('combine keeps one credit for the same part and refuses a conflicting record', async () => {
  const checkedSource = { ...source, signed: { ...evidence, release: sample.id } }
  const first = await combine(source, 'synth/prism', source.file)
  const again = await combine(source, 'synth/prism', first.file)
  equal(again.record, first.record)
  equal(again.pin, first.pin)
  equal((await examine(again)).sources.credits.length, 1)

  // Different mode (@static vs @dynamic) is NOT deduplicated.
  const upgraded = await combine(checkedSource, 'synth/prism', first.file)
  equal((await examine(upgraded)).sources.credits.length, 2)

  // A changed record under the same name is a conflict.
  const files = (await unpack(new Uint8Array(await first.file.arrayBuffer()))).files
  files.set(first.record, bytes('different record'))
  await rejects(combine(source, 'synth/prism', packageFile((await pack(files)).data)), /conflicting record/)
})

const base64 = (value) => Buffer.from(value).toString('base64')
async function signedUpdate() {
  const { recordId } = await import('../../../../../../packages/protocol/src/modules/release/_domain/record.ts')
  const { encodeRelease, RELEASE_NAMESPACE } =
    await import('../../../../../../packages/protocol/src/modules/release/_domain/release.ts')
  const { policyId } = await import('../../../../../../packages/protocol/src/modules/release/_domain/policy.ts')
  const {
    change: changeOfOwners,
    firstPolicy,
    firstStep,
    Person,
  } = await import('../../../../../../packages/protocol/src/modules/release/_domain/rotation.testing.ts')
  const owner = await Person.make('owner')
  const device = owner.devices[0]
  const person = owner.id
  const previous = 'stmt1:' + '2'.repeat(64)
  // The change to version 2 starts at release 2, right after `previous`. The owner approves it in the key log.
  const first = await firstPolicy([owner], 1)
  const rotation = await changeOfOwners({
    before: firstStep(first),
    owners: [owner],
    threshold: 1,
    extra: { requireSourceTree: true },
    from: 2,
    effectiveAfter: previous,
    project: 'Iris',
    branch: 'branch1:iris',
  })
  await owner.anchor(rotation)
  const trust = {
    project: 'Iris',
    branch: 'branch1:iris',
    policy: first,
    logs: [owner.snap().map((entry) => ({ bytes: base64(entry.bytes), signatures: entry.signatures }))],
    changes: [base64(rotation.bytes)],
    follow: [],
    root: null,
    heads: [],
    checkpoint: { id: 'stmt1:' + '1'.repeat(64), sequence: 1, rotation: null, segment: null },
  }
  const policy = { ...rotation.record.next }
  const claim = {
    v: 1,
    kind: 'release',
    project: trust.project,
    branch: trust.branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: id,
    sequence: 2,
    previous,
    policy: await policyId(policy),
    policyVersion: policy.version,
    policyRotation: rotation.id,
    sourceTree: 'tree1:' + '4'.repeat(64),
    resolves: [previous, trust.checkpoint.id],
    signers: [{ person, keylog: await owner.head() }],
  }
  const body = encodeRelease(claim)
  const proof = {
    bytes: base64(body),
    signatures: [{ person, key: device.publicKey, signature: device.sign(body, RELEASE_NAMESPACE) }],
  }
  return { trust, proof, claim, releaseId: await recordId('stmt1', body) }
}

test('shows only the signed source, policy change and both sides of a resolved split', async () => {
  const { trust, proof, claim, releaseId } = await signedUpdate()
  const listing = {
    project: trust.project,
    branch: trust.branch,
    sequence: 2,
    id: releaseId,
    manifest: claim.manifest,
    sourceTree: 'tree1:' + '0'.repeat(64),
    policyRotation: 'stmt1:' + '0'.repeat(64),
    resolves: [],
  }
  const view = await examine(source, { proof: json(proof), trust: json(trust), listing })
  const record = view.approval
  equal(record.freshness, 'resolved')
  equal(record.previous, claim.previous)
  equal(record.commit.id, claim.commit.id)
  equal(record.commit.algorithm, claim.commit.algorithm)
  equal(record.sourceTree, claim.sourceTree)
  equal(record.policyVersion, 2)
  equal(record.policyRotation, claim.policyRotation)
  deepEqual(record.resolves, claim.resolves)
  const { checkpoint, ...noCheckpoint } = trust
  equal((await examine(source, { proof: json(proof), trust: json(noCheckpoint) })).approval.freshness, 'unknown')
  await rejects(
    examine(source, {
      proof: json(proof),
      trust: json({ ...trust, checkpoint: { ...checkpoint, id: listing.policyRotation } }),
    }),
    /resolution must name the last accepted checkpoint/i,
  )
})
