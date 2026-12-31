import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE } from '@xpscapes/protocol/release'
import { change, firstPolicy, firstStep, Person, stepOf } from '@xpscapes/protocol/rotation/testing'
import { pack } from '@xpscapes/scape-core/package'
import { openRelease, trustFromJson, trustToJson, MAX_PROOF } from '@xpscapes/scape-core/proof'
import { folderName, noRoleText, noRootText } from '@xpscapes/protocol/scope'
import {
  anchorAll,
  B,
  bootstrap as makeRootBootstrap,
  day,
  grant as makeScopeGrant,
  head as makeScopeHead,
  headScope,
  person as makeScopePerson,
  rootPolicy,
  rootRef,
  SW,
} from '@xpscapes/protocol/scope/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeB64 } from './lib/store.ts'
import { ContactsRepo } from './modules/contacts/_repo/contacts-repo.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { ScapesService } from './modules/scapes/_services/scapes-service.ts'

const origin = 'https://example.org'
const project = 'project1:transfer'
const branch = 'branch1:public'
const homes: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const folder of homes.splice(0)) rmSync(folder, { recursive: true, force: true })
})

async function setup(rivals = false) {
  const home = mkdtempSync(join(tmpdir(), 'xp-owners-'))
  homes.push(home)
  const folder = join(home, 'releases', folderName(project), folderName(branch))
  const checkpoints = new CheckpointsRepo(home)
  const service = new ScapesService(checkpoints)
  const contacts = new ContactsRepo(home)
  const jane = await Person.make('Jane'),
    ben = await Person.make('Ben')
  const first = await firstPolicy(rivals ? [jane, ben] : [jane], 1)
  const { data, id: manifest } = await pack(
    new Map([['scape.pal', new TextEncoder().encode('(scape "Iris" :language 2)\n')]]),
  )
  const routes = new Map<string, BodyInit>()
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push(url)
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
    expect(init.body).toBeUndefined()
    const body = routes.get(url)
    if (body === undefined) throw Error('Unexpected request')
    return new Response(body)
  })
  const base = origin + '/api/v1/repos/iris'
  async function sign(person: Person, previous: string | null, step = firstStep(first)) {
    const sequence = previous ? 1 : 0
    const bytes = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch,
      previous,
      sequence,
      manifest,
      commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
      policy: step.policy.id,
      ...(step.rotation ? { policyVersion: step.version, policyRotation: step.rotation } : {}),
      signers: [{ person: person.id, keylog: await person.head() }],
    })
    const id = await recordId('stmt1', bytes)
    const device = person.devices[0]!
    const proof = JSON.stringify({
      bytes: encodeB64(bytes),
      signatures: [
        { person: person.id, key: device.publicKey, signature: await device.sign(bytes, RELEASE_NAMESPACE) },
      ],
    })
    const input = {
      scapeUrl: base + '.git/packages/' + manifest.slice(7) + '.scape',
      proofUrl: base + '.git/proofs/' + id.slice(6) + '.proof.json',
      trustUrl: base + '.git/trust/' + id.slice(6) + '.trust.json',
      expected: { id, project, branch, sequence, manifest },
      first: first.id,
    }
    routes.set(input.scapeUrl, data)
    routes.set(input.proofUrl, proof)
    return { input, proof, id }
  }
  const original = await sign(jane, null)
  const before = JSON.parse(
    trustToJson({
      project,
      branch,
      policy: first,
      logs: [jane.snap()],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    }),
  )
  routes.set(origin + '/old-trust.json', JSON.stringify(before))
  const initial = { ...original.input, trustUrl: origin + '/old-trust.json' }
  const options = { project, branch, before: firstStep(first), from: 1, effectiveAfter: original.id, threshold: 1 }
  const move = await change({ ...options, owners: [ben] })
  await jane.anchor(move)
  const alternate = await change({ ...options, owners: [jane] })
  if (rivals) await ben.anchor(alternate)
  const step = await stepOf(move)
  const current = await sign(ben, original.id, step)
  const input = current.input
  const metadata = { branch: 'scape/iris', releaseBranch: branch, project, policyId: first.id, isPrimary: true }
  const repo = {
    ...metadata,
    name: 'iris.git',
    owner: jane.id,
    branches: [metadata],
    gitUrl: '/git/iris.git',
    mirrorUrl: '/mirrors/iris.git',
  }
  routes.set(
    origin + '/api/v1/catalog',
    JSON.stringify({
      protocol: 'xpscapes-node@1',
      identities: 2,
      expressions: 0,
      repos: [repo],
      releases: [
        {
          ...input.expected,
          repo: repo.name,
          packageUrl: input.scapeUrl,
          proofUrl: input.proofUrl,
          trustUrl: input.trustUrl,
        },
      ],
    }),
  )
  const hostile = {
    follow: [alternate.id],
    checkpoint: { id: alternate.id, sequence: 99, rotation: null, segment: null },
  }
  routes.set(input.trustUrl, JSON.stringify({ ...before, ...hostile }))
  routes.set(
    base + '/meta',
    JSON.stringify({
      ...metadata,
      name: 'iris',
      repoFile: repo.name,
      policy: first,
      current: { version: 2, policy: step.policy.id, rotation: move.id, follow: hostile.follow },
    }),
  )
  const { logs, changes } = JSON.parse(
    trustToJson({
      project,
      branch,
      policy: first,
      logs: [jane.snap(), ben.snap()],
      changes: rivals ? [move.bytes, alternate.bytes] : [move.bytes],
      follow: [],
      root: null,
      heads: [],
    }),
  )
  const ownersUrl = base + '/owners?branch=' + encodeURIComponent(branch)
  routes.set(ownersUrl, JSON.stringify({ repo: 'iris', branch, logs, changes, forked: [], ...hostile }))
  return {
    folder,
    service,
    checkpoints,
    contacts,
    jane,
    ben,
    before,
    initial,
    input,
    step,
    move,
    alternate,
    routes,
    calls,
    ownersUrl,
    current,
    original,
    data,
  }
}

it('checks a transfer offered by a node, remembers only accepted key histories and exports a portable file', async () => {
  const {
    folder,
    service,
    checkpoints,
    contacts,
    jane,
    before,
    initial,
    input,
    step,
    move,
    calls,
    ownersUrl,
    current,
    data,
  } = await setup()
  const personHex = jane.id.slice(8)
  contacts.saveContact({
    person: jane.id,
    personHex,
    displayName: 'Jane',
    head: jane.id,
    seq: 0,
    devices: [],
    suites: [],
    log: before.logs[0],
    addedAt: new Date().toISOString(),
    trustNote: 'confirmed',
  })
  const first = await service.verifyRemoteRelease({ ...initial, accept: true })
  const preview = await service.verifyRemoteRelease(input)
  expect(calls).toContain(ownersUrl)
  expect(preview).toMatchObject({
    first: before.policy.id,
    policy: step.policy.id,
    rotation: move.id,
    accepted: false,
    freshness: 'next',
  })
  expect(preview.portableTrust).toBeUndefined()
  expect(checkpoints.get(project, branch)?.id).toBe(first.releaseId)
  expect(contacts.getContact(personHex)?.seq).toBe(0)
  const accepted = await service.verifyRemoteRelease({ ...input, accept: true })
  expect(accepted.portableTrust).toMatchObject({
    policy: before.policy,
    follow: [],
    changes: [encodeB64(move.bytes)],
    root: null,
    heads: [],
    checkpoint: { id: current.id, sequence: 1, rotation: move.id, segment: null },
  })
  expect(contacts.getContact(personHex)).toMatchObject({ seq: 1, head: await jane.head(), trustNote: 'confirmed' })
  expect(contacts.listContacts()).toHaveLength(1)
  const stored = JSON.parse(readFileSync(join(folder, 'checkpoint.json'), 'utf8'))
  expect(Object.keys(stored)).toHaveLength(9)
  expect(stored).toMatchObject({ policy: step.policy.id, rotation: move.id, segment: null, sequence: 1 })
  expect(JSON.parse(readFileSync(join(folder, 'logs.json'), 'utf8')).logs).toHaveLength(2)
  const opened = await openRelease(data, current.proof, JSON.stringify(accepted.portableTrust))
  expect(opened.release.freshness).toBe('same')
  await expect(service.verifyRemoteRelease({ ...initial, accept: true })).rejects.toMatchObject({ status: 409 })
  expect(checkpoints.get(project, branch)).toEqual(stored)
})

it('requires an explicit local choice when the server and its trust file both advocate a rival', async () => {
  const { service, folder, checkpoints, initial, input, move, alternate } = await setup(true)
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const checkpoint = checkpoints.get(project, branch)
  await expect(service.verifyRemoteRelease({ ...input, accept: true })).rejects.toMatchObject({
    status: 409,
    review: { status: 'conflict' },
  })
  expect(checkpoints.get(project, branch)).toEqual(checkpoint)
  await expect(service.follow(input, initial.expected.id)).rejects.toMatchObject({ status: 409 })
  await service.follow(input, move.id)
  expect(checkpoints.get(project, branch)).toEqual(checkpoint)
  expect(JSON.parse(readFileSync(join(folder, 'follow.json'), 'utf8'))).toEqual({ follow: [move.id] })
  const result = await service.verifyRemoteRelease({ ...input, accept: true })
  expect(result.portableTrust?.follow).toEqual([move.id])
  expect(result.warnings.join(' ')).toContain('you chose it')
  await expect(service.follow(input, alternate.id)).rejects.toMatchObject({ status: 409 })
})

it('blocks a stale or tampered checkpoint and an oversized ownership reply before saving anything', async () => {
  const { service, folder, checkpoints, initial, input, ownersUrl, routes } = await setup()
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const old = checkpoints.get(project, branch)!
  const file = join(folder, 'checkpoint.json')
  const stale = { ...old, sequence: 1, id: 'stmt1:' + '7'.repeat(64) }
  writeFileSync(file, JSON.stringify(stale))
  await expect(service.verifyRemoteRelease({ ...input, accept: true })).rejects.toMatchObject({
    status: 409,
    review: { status: 'stale', reset: { id: old.id } },
  })
  expect(checkpoints.get(project, branch)).toEqual(stale)
  writeFileSync(file, JSON.stringify(old))
  await service.verifyRemoteRelease({ ...input, accept: true })
  const cp = checkpoints.get(project, branch)!
  writeFileSync(file, JSON.stringify({ ...cp, policy: old.policy }))
  await expect(service.verifyRemoteRelease(input)).rejects.toThrow('disagrees')
  writeFileSync(file, JSON.stringify(cp))
  routes.set(ownersUrl, ' '.repeat(2 * 1024 * 1024 + 1))
  await expect(service.verifyRemoteRelease({ ...input, accept: true })).rejects.toMatchObject({ status: 502 })
  expect(checkpoints.get(project, branch)).toEqual(cp)
})

it('keeps the previously accepted key history if the server later offers a conflicting copy', async () => {
  const { service, input, ownersUrl, routes, jane, folder } = await setup()
  await service.verifyRemoteRelease({ ...input, accept: true })
  const logsFile = join(folder, 'logs.json')
  const saved = readFileSync(logsFile, 'utf8')
  const response = JSON.parse(String(routes.get(ownersUrl)))
  const fork = await jane.entryAfter(1, {})
  response.logs[0][1] = { bytes: encodeB64(fork.bytes), signatures: fork.signatures }
  routes.set(ownersUrl, JSON.stringify(response))
  const verified = await service.verifyRemoteRelease({ ...input, accept: true })
  expect(verified.forked).toMatchObject([{ person: jane.id, kept: true }])
  expect(readFileSync(logsFile, 'utf8')).toBe(saved)
})

it('refuses malformed local choice and log files without exposing file text', async () => {
  const { service, initial, input, checkpoints, folder } = await setup()
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const saved = checkpoints.get(project, branch)
  for (const name of ['logs', 'follow']) {
    const file = join(folder, name + '.json')
    writeFileSync(file, 'private-value-sentinel')
    await expect(service.verifyRemoteRelease({ ...input, accept: true })).rejects.toMatchObject({
      status: 409,
      message: 'Cannot read the saved ' + name + ' file for this branch.',
    })
    expect(checkpoints.get(project, branch)).toEqual(saved)
    writeFileSync(file, JSON.stringify({ [name]: [] }))
  }
})

it('ignores names in unapproved changes when checking the local history limit', async () => {
  const { service, input, ownersUrl, routes, before, original, move } = await setup()
  const response = JSON.parse(String(routes.get(ownersUrl)))
  for (let batch = 0; batch < 8; batch++) {
    const people = Array.from(
      { length: 8 },
      (_, index) => 'keylog1:' + (batch * 8 + index).toString(16).padStart(64, '0'),
    )
    const unapproved = await change({
      before: firstStep(before.policy),
      project,
      branch,
      from: 1,
      effectiveAfter: original.id,
      owners: [],
      extra: { owners: people },
      threshold: 1,
    })
    response.changes.push(encodeB64(unapproved.bytes))
  }
  routes.set(ownersUrl, JSON.stringify(response))
  const verified = await service.verifyRemoteRelease(input)
  expect(verified.rotation).toBe(move.id)
})

it('combines saved copies before comparing two full sets of offered key histories', async () => {
  const { service, input, initial, contacts, routes, ownersUrl, jane, before, move } = await setup()
  contacts.saveContact({
    person: jane.id,
    personHex: jane.id.slice(8),
    displayName: 'Jane',
    head: jane.id,
    seq: 0,
    devices: [],
    suites: [],
    log: before.logs[0],
    addedAt: new Date().toISOString(),
    trustNote: 'confirmed',
  })
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const full = async (count: number) => {
    const others = await Promise.all(Array.from({ length: count }, (_, i) => Person.make('Reader ' + i)))
    return JSON.parse(
      trustToJson({
        project,
        branch,
        policy: before.policy,
        changes: [],
        follow: [],
        root: null,
        heads: [],
        logs: others.map((p) => p.snap()),
      }),
    ).logs
  }
  routes.set(input.trustUrl, JSON.stringify({ ...before, logs: await full(64) }))
  const response = JSON.parse(String(routes.get(ownersUrl)))
  response.logs.push(...(await full(62)))
  routes.set(ownersUrl, JSON.stringify(response))
  const checked = await service.verifyRemoteRelease(input)
  expect(checked.rotation).toBe(move.id)
  expect(checked.logsIgnored).toBe(64)
  expect(checked.changes[0]?.sources).toEqual(['the server'])
  expect(contacts.listContacts()).toHaveLength(1)
})

it('keeps a private copy from another accepted path without exporting it or adding a contact', async () => {
  const { service, initial, input, folder, contacts, before } = await setup()
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const logFile = join(folder, 'logs.json')
  const other = await Person.make('Jo')
  const extra = JSON.parse(
    trustToJson({
      project,
      branch,
      policy: before.policy,
      changes: [],
      follow: [],
      root: null,
      heads: [],
      logs: [other.snap()],
    }),
  ).logs[0]
  writeFileSync(logFile, JSON.stringify({ logs: [before.logs[0], extra] }))
  const accepted = await service.verifyRemoteRelease({ ...input, accept: true })
  expect(JSON.parse(readFileSync(logFile, 'utf8')).logs).toContainEqual(extra)
  expect(accepted.portableTrust?.logs).not.toContainEqual(extra)
  expect(contacts.listContacts()).toHaveLength(0)
})

it('previews a stale checkpoint and only goes back to the exact signed cut after a fresh confirmation', async () => {
  const { service, input, initial, original, checkpoints, folder, routes, ownersUrl } = await setup()
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const old = checkpoints.get(project, branch)!
  const installed = { ...old, sequence: 1, id: 'stmt1:' + '7'.repeat(64) }
  checkpoints.save(project, branch, installed)
  const logs = readFileSync(join(folder, 'logs.json'), 'utf8')
  const preview = await service.reset(input)
  expect(preview).toMatchObject({
    applied: false,
    from: installed,
    to: { id: original.id, sequence: 0, rotation: null, segment: null, policy: old.policy, manifest: old.manifest },
  })
  expect(checkpoints.get(project, branch)).toEqual(installed)
  await expect(service.reset(input, true)).rejects.toMatchObject({ status: 400 })
  await expect(service.reset(input, true, 'not-the-review')).rejects.toMatchObject({ status: 409 })
  routes.set(initial.proofUrl, String(routes.get(input.proofUrl)))
  await expect(service.reset(input, true, preview.review)).rejects.toThrow('proof of the earlier release')
  routes.set(initial.proofUrl, original.proof)
  const records = String(routes.get(ownersUrl))
  routes.set(ownersUrl, JSON.stringify({ ...JSON.parse(records), changes: [] }))
  await expect(service.reset(input, true, preview.review)).rejects.toThrow('do not ask')
  routes.set(ownersUrl, records)
  expect(checkpoints.get(project, branch)).toEqual(installed)
  const updated = { ...installed, id: 'stmt1:' + '8'.repeat(64), sequence: 2 }
  checkpoints.save(project, branch, updated)
  await expect(service.reset(input, true, preview.review)).rejects.toThrow('records changed')
  expect(checkpoints.get(project, branch)).toEqual(updated)
  const fresh = await service.reset(input)
  const result = await service.reset(input, true, fresh.review)
  expect(result.applied).toBe(true)
  expect(checkpoints.get(project, branch)).toMatchObject(preview.to!)
  expect(readFileSync(join(folder, 'logs.json'), 'utf8')).toBe(logs)
  const copy = readdirSync(folder).find((name) => name.startsWith('checkpoint-before-reset-'))
  expect(JSON.parse(readFileSync(join(folder, copy!), 'utf8'))).toEqual(updated)
  await expect(service.reset(input, true, fresh.review)).rejects.toThrow('do not ask')
  const accepted = await service.verifyRemoteRelease({ ...input, accept: true })
  expect(accepted.sequence).toBe(1)
})

it('archives the checkpoint when the ownership change applies from release zero', async () => {
  const { service, input, initial, jane, ben, folder, routes, ownersUrl, checkpoints, before } = await setup()
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const original = checkpoints.get(project, branch)
  const move = await change({
    project,
    branch,
    before: firstStep(before.policy),
    from: 0,
    effectiveAfter: null,
    owners: [ben],
    threshold: 1,
  })
  const entry = await jane.entryAfter(1, { anchors: [move] })
  const response = JSON.parse(String(routes.get(ownersUrl)))
  response.logs[0][1] = { bytes: encodeB64(entry.bytes), signatures: entry.signatures }
  response.changes = [encodeB64(move.bytes)]
  routes.set(ownersUrl, JSON.stringify(response))
  const preview = await service.reset(input)
  expect(preview.to).toBeNull()
  expect(checkpoints.get(project, branch)).toEqual(original)
  const reset = await service.reset(input, true, preview.review)
  expect(reset.applied).toBe(true)
  expect(checkpoints.get(project, branch)).toBeNull()
  const copy = readdirSync(folder).find((name) => name.startsWith('checkpoint-before-reset-'))
  expect(JSON.parse(readFileSync(join(folder, copy!), 'utf8'))).toEqual(original)
})

async function savePrivateHistory(contacts: ContactsRepo, person: Person) {
  const log = person.snap().map((entry) => ({ bytes: encodeB64(entry.bytes), signatures: entry.signatures }))
  contacts.saveContact({
    person: person.id,
    personHex: person.id.slice(8),
    displayName: 'A contact',
    head: await person.head(),
    seq: log.length - 1,
    devices: [],
    suites: [],
    addedAt: new Date().toISOString(),
    log,
  })
  return log
}

it('keeps a genuine transfer and the local copy of its new owner when offered changes name over 128 contacts', async () => {
  const { service, input, initial, contacts, ben, before, original, move, ownersUrl, routes } = await setup()
  await service.verifyRemoteRelease({ ...initial, accept: true })
  const response = JSON.parse(String(routes.get(ownersUrl)))
  // The order of the records and the order of the local IDs must not select the owner.
  for (let batch = 0; batch < 17; batch++) {
    const owners = await Promise.all(Array.from({ length: 8 }, (_, i) => Person.make('Person ' + (8 * batch + i))))
    for (const person of owners) await savePrivateHistory(contacts, person)
    const item = await change({
      project,
      branch,
      before: firstStep(before.policy),
      from: 1,
      effectiveAfter: original.id,
      threshold: 1,
      owners,
      joiners: [],
    })
    response.changes.unshift(encodeB64(item.bytes))
  }
  routes.set(ownersUrl, JSON.stringify(response))
  const preview = await service.verifyRemoteRelease(input)
  expect(preview.rotation).toBe(move.id)
  expect(preview.logsIgnored).toBeGreaterThan(0)
  await ben.append()
  await savePrivateHistory(contacts, ben)
  const fork = await ben.entryAfter(1, { anchors: [move] })
  response.logs[1].push({ bytes: encodeB64(fork.bytes), signatures: fork.signatures })
  routes.set(ownersUrl, JSON.stringify(response))
  const accepted = await service.verifyRemoteRelease({ ...input, accept: true })
  expect(accepted.rotation).toBe(move.id)
  expect(accepted.forked).toMatchObject([{ person: ben.id, kept: true }])
  const acceptedLogs = (await trustFromJson(JSON.stringify(accepted.portableTrust))).keylogs
  expect(acceptedLogs.size).toBeLessThanOrEqual(64)
  expect(acceptedLogs.get(ben.id)?.head).toBe(await ben.head())
}, 15000)

it('keeps space for a transfer when the private histories named by one unrelated offer exceed 2 MiB', async () => {
  const { service, input, contacts, before, original, move, ownersUrl, routes } = await setup()
  const owners = await Promise.all(['Jan', 'Jo', 'Jen'].map((name) => Person.make(name)))
  let total = 0
  for (const person of owners) {
    for (let j = 0; j < 56; j++) {
      const anchors = Array.from({ length: 64 }, (_, i) => ({
        id: 'stmt1:' + (j * 64 + i).toString(16).padStart(64, '0'),
        slot: 'slot1:' + '2'.repeat(64),
      }))
      await person.append({ anchors })
    }
    total += JSON.stringify(await savePrivateHistory(contacts, person)).length
  }
  expect(total).toBeGreaterThan(MAX_PROOF)
  const unrelated = await change({
    project,
    branch,
    before: firstStep(before.policy),
    from: 1,
    effectiveAfter: original.id,
    threshold: 1,
    owners,
    joiners: [],
  })
  const response = JSON.parse(String(routes.get(ownersUrl)))
  response.changes.push(encodeB64(unrelated.bytes))
  // If the longer local copy does not fit, a short divergent server copy must not replace it.
  for (const owner of owners) {
    const fork = await owner.entryAfter(1, {})
    response.logs.push(
      [owner.snap()[0]!, fork].map(({ bytes, signatures }) => ({ bytes: encodeB64(bytes), signatures })),
    )
  }
  routes.set(ownersUrl, JSON.stringify(response))
  const accepted = await service.verifyRemoteRelease({ ...input, accept: true })
  expect(accepted.rotation).toBe(move.id)
  expect(accepted.logsIgnored).toBeGreaterThan(0)
  expect(JSON.stringify(accepted.portableTrust).length).toBeLessThanOrEqual(MAX_PROOF)
  const verified = (await trustFromJson(JSON.stringify(accepted.portableTrust))).keylogs
  for (const owner of owners) {
    if (verified.has(owner.id)) expect(verified.get(owner.id)?.head).toBe(await owner.head())
  }
}, 15000)

it('reports the key histories the node left out of both a review and a conflicting response', async () => {
  const { service, input, ownersUrl, routes, move } = await setup(true)
  const response = JSON.parse(String(routes.get(ownersUrl)))
  const logsLeftOut = ['keylog1:' + 'e'.repeat(64)]
  routes.set(ownersUrl, JSON.stringify({ ...response, logsLeftOut }))
  await expect(service.verifyRemoteRelease(input)).rejects.toMatchObject({
    status: 409,
    review: { status: 'conflict', logsLeftOut },
  })
  await service.follow(input, move.id)
  const checked = await service.verifyRemoteRelease(input)
  expect(checked.logsLeftOut).toEqual(logsLeftOut)
})

it('refuses a plain project trust file under a root with D-ROLE before touching local state', async () => {
  const { service, initial, before, routes, checkpoints } = await setup()
  routes.set(
    initial.trustUrl,
    JSON.stringify({
      ...before,
      root: { project: 'xpscapes', branch: 'root', chain: before.policy.id },
      heads: [],
    }),
  )
  await expect(service.verifyRemoteRelease({ ...initial, accept: true })).rejects.toMatchObject({
    status: 403,
    code: 'D-ROLE',
    message: noRoleText(project),
  })
  expect(checkpoints.get(project, branch)).toBeNull()
})

it('returns D-NO-ROOT for a role project when no root bootstrap is built in, and verifies through openScoped when pinned', async () => {
  const home = mkdtempSync(join(tmpdir(), 'xp-owners-scoped-'))
  homes.push(home)
  const checkpoints = new CheckpointsRepo(home)
  const defaultService = new ScapesService(checkpoints)

  const rootOwner = await makeScopePerson('transfers-root-owner')
  const headSigner = await makeScopePerson('transfers-head-signer')
  const delegateOwner = await makeScopePerson('transfers-delegate')
  const rootFirst = await rootPolicy([rootOwner], 1, [headSigner], 1)
  const root = rootRef(rootFirst, 'xpscapes', 'root')
  const boot = await makeRootBootstrap(rootFirst, [rootOwner, headSigner], 'xpscapes', 'root')
  const delegateFirst = await firstPolicy([delegateOwner], 1)

  const scopedGrant = await makeScopeGrant({
    root,
    delegate: delegateFirst,
    previous: null,
    project: SW,
    branch: B,
    expires: day(200),
  })
  await anchorAll(rootOwner, [scopedGrant])
  const scopedHead = await makeScopeHead({
    root,
    by: [headSigner],
    scopes: [headScope(scopedGrant)],
    expires: day(44),
  })

  const { data, id: manifest } = await pack(
    new Map([['scape.pal', new TextEncoder().encode('(scape "Scoped CLI" :language 2)\n')]]),
  )
  const relBytes = encodeRelease({
    v: 1,
    kind: 'release',
    project: SW,
    branch: B,
    previous: null,
    sequence: 0,
    manifest,
    commit: { algorithm: 'sha1', id: 'c'.repeat(40) },
    policy: delegateFirst.id,
    signers: [{ person: delegateOwner.id, keylog: await delegateOwner.head() }],
  })
  const relId = await recordId('stmt1', relBytes)
  const dev = delegateOwner.devices[0]!
  const proof = JSON.stringify({
    bytes: encodeB64(relBytes),
    signatures: [
      { person: delegateOwner.id, key: dev.publicKey, signature: await dev.sign(relBytes, RELEASE_NAMESPACE) },
    ],
  })
  const trust = trustToJson({
    project: SW,
    branch: B,
    policy: rootFirst,
    logs: [rootOwner.snap(), headSigner.snap(), delegateOwner.snap()],
    changes: [scopedGrant.bytes],
    follow: [],
    root,
    heads: [scopedHead.file],
  })

  const scapeUrl = `${origin}/scoped/release.scape`
  const proofUrl = `${origin}/scoped/release.proof.json`
  const trustUrl = `${origin}/scoped/release.trust.json`
  const routes = new Map<string, BodyInit>([
    [scapeUrl, data],
    [proofUrl, proof],
    [trustUrl, trust],
  ])
  vi.stubGlobal('fetch', async (url: string) => {
    const body = routes.get(url)
    if (body === undefined) throw Error('Unexpected request: ' + url)
    return new Response(body)
  })

  const now = new Date(day(30))
  const baseInput = {
    scapeUrl,
    proofUrl,
    trustUrl,
    first: rootFirst.id,
    expected: { id: relId, project: SW, branch: B, sequence: 0, manifest },
    now,
  }

  // With null bootstrap, never falls back to plain trust: answers D-NO-ROOT.
  const noRootService = new ScapesService(checkpoints, { rootBootstrapHex: null })
  await expect(noRootService.verifyRemoteRelease({ ...baseInput, accept: true })).rejects.toMatchObject({
    status: 422,
    code: 'D-NO-ROOT',
    message: noRootText(SW),
  })
  // Default service (pinned to live ROOT_BOOTSTRAP) refuses synthetic test root and writes no checkpoint.
  await expect(defaultService.verifyRemoteRelease({ ...baseInput, accept: true })).rejects.toThrow()
  expect(checkpoints.get(SW, B)).toBeNull()

  // With a pinned root bootstrap, verifies through openScoped and persists shared scope files on accept.
  const pinnedService = new ScapesService(checkpoints, {
    rootBootstrapHex: Buffer.from(boot.bytes).toString('hex'),
  })
  const forPlay = await pinnedService.fetchVerifiedForPlay(baseInput)
  expect(forPlay.verification.verified).toBe(true)
  expect(forPlay.verification.segment).toBe(scopedGrant.id)
  expect(checkpoints.get(SW, B)).toBeNull()

  const accepted = await pinnedService.verifyRemoteRelease({ ...baseInput, accept: true })
  expect(accepted.verified).toBe(true)
  expect(accepted.accepted).toBe(true)
  expect(accepted.segment).toBe(scopedGrant.id)
  expect(accepted.usableUntil).toBe(day(44))

  const scopeFolder = join(home, 'releases', folderName(SW), folderName(B))
  expect(checkpoints.get(SW, B)).toMatchObject({
    project: SW,
    branch: B,
    policy: delegateFirst.id,
    id: relId,
    sequence: 0,
    rotation: null,
    segment: scopedGrant.id,
    manifest,
  })
  expect(JSON.parse(readFileSync(join(scopeFolder, 'root.json'), 'utf8')).project).toBe('xpscapes')
  expect(JSON.parse(readFileSync(join(scopeFolder, 'records.json'), 'utf8')).records).toHaveLength(1)
  expect(JSON.parse(readFileSync(join(scopeFolder, 'heads.json'), 'utf8')).heads).toHaveLength(1)
  expect(JSON.parse(readFileSync(join(scopeFolder, 'logs.json'), 'utf8')).logs).toHaveLength(3)
})
