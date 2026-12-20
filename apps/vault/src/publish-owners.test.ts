import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KEYLOG_NAMESPACE, keyLine } from '@xpscapes/protocol/keylog'
import { decodeRecord } from '@xpscapes/protocol/record'
import { change, firstPolicy, firstStep, Person, stepOf } from '@xpscapes/protocol/rotation/testing'
import { testKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { trustToJson } from '@xpscapes/scape-core/proof'
import { afterEach, expect, it, vi } from 'vitest'
import { startNode } from '../../node/src/app.ts'
import type { SignerAdapter } from './lib/signer.ts'
import { decodeB64, encodeB64 } from './lib/store.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { IdentityService } from './modules/identity/_services/identity-service.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { ScapesPublishService } from './modules/scapes/_services/publish-service.ts'
import { assertVaultPublishSuites, publishTrust, publicationRecords } from './modules/scapes/_services/publish-trust.ts'
import { ScapesService } from './modules/scapes/_services/scapes-service.ts'

const dirs: string[] = []
function home() {
  const path = mkdtempSync(join(tmpdir(), 'xp-publish-owner-'))
  dirs.push(path)
  return path
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})
const wire = (p: Person) => p.log.map(({ bytes, signatures }) => ({ bytes: encodeB64(bytes), signatures }))
async function device(name: string) {
  const homeDir = home()
  const key = testKey('sk-ed25519')
  const person = await Person.make(name, [key])
  const gitSignKeyPath = join(homeDir, 'git')
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', gitSignKeyPath])
  const gitKey = keyLine(readFileSync(gitSignKeyPath + '.pub', 'utf8'))
  // The device used by Git is separate from the hardware key required to sign releases. A rotation proves each
  // device key that it adds: the Git key signs the entry once, after the rotation key.
  const added = await person.entryAfter(1, { edit: (entry) => ({ ...entry, devices: [...entry.devices, gitKey] }) })
  added.signatures.push(
    execFileSync('ssh-keygen', ['-Y', 'sign', '-n', KEYLOG_NAMESPACE, '-f', gitSignKeyPath], {
      input: added.bytes,
      stdio: ['pipe', 'pipe', 'ignore'],
    }).toString(),
  )
  person.log.push(added)
  person.nextKeys.push(person.nextKeys[0]!)
  const primaryKeyPath = join(homeDir, 'hardware')
  writeFileSync(primaryKeyPath + '.pub', key.publicKey)
  const signer: SignerAdapter = {
    sign: vi.fn(async ({ bytes, namespace }) => ({ key: key.publicKey, signature: key.sign(bytes, namespace) })),
  }
  const identity = new IdentityService({ repo: new IdentityRepo(homeDir), signer })
  await identity.saveIdentity({ log: wire(person), displayName: name, primaryKeyPath })
  const checkpoints = new CheckpointsRepo(homeDir)
  const service = new ScapesPublishService({ homeDir, identity, checkpoints, signer })
  return { person, signer, service, gitSignKeyPath, checkpoints, homeDir }
}

const claim = async (url: string) => {
  const body = (await (await fetch(url)).json()) as { bytes: string }
  return decodeRecord(decodeB64(body.bytes))
}

it('checks the first policy before publishing under new owners and signs the change exactly once', async () => {
  const jane = await device('Jane'),
    ben = await device('Ben')
  const node = await startNode({ dataDir: home(), host: '127.0.0.1', port: 0, requireHardware: true })
  try {
    const publish = async (who: typeof jane, text: string) => {
      const book = await pack(new Map([['book.txt', new TextEncoder().encode(text)]]))
      return who.service.publish({
        repoName: 'iris',
        nodeUrl: node.url,
        gitSignKeyPath: who.gitSignKeyPath,
        packageBase64: encodeB64(book.data),
      })
    }
    const original = await publish(jane, 'First')
    const first = await firstPolicy([jane.person], 1)
    const { project, releaseBranch: branch } = original
    const move = await change({
      project,
      branch,
      before: firstStep(first),
      from: 1,
      effectiveAfter: original.releaseId,
      threshold: 1,
      owners: [ben.person],
    })
    await jane.person.anchor(move)
    new IdentityRepo(jane.homeDir).saveKeylog(wire(jane.person))
    const res = await fetch(node.url + '/api/v1/repos/iris/owners', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: encodeB64(move.bytes), logs: [wire(jane.person), wire(ben.person)] }),
    })
    expect(res.status, await res.text()).toBe(201)
    await expect(publish(jane, 'No longer the owner')).rejects.toThrow(/not a current owner/)
    await expect(publish(ben, 'No local pin')).rejects.toThrow(/first ownership policy/)
    expect(ben.signer.sign).not.toHaveBeenCalled()
    await new ScapesService(ben.checkpoints).verifyRemoteRelease({ ...original, first: first.id, accept: true })
    const otherHome = home()
    const otherIdentity = new IdentityService({ repo: new IdentityRepo(otherHome), signer: ben.signer })
    await otherIdentity.saveIdentity({
      log: wire(ben.person),
      displayName: 'Ben',
      primaryKeyPath: join(ben.homeDir, 'hardware'),
    })
    const otherCheckpoints = new CheckpointsRepo(otherHome)
    const otherService = new ScapesPublishService({
      homeDir: otherHome,
      identity: otherIdentity,
      checkpoints: otherCheckpoints,
      signer: ben.signer,
    })
    await new ScapesService(otherCheckpoints).verifyRemoteRelease({ ...original, first: first.id, accept: true })
    const second = await publish(ben, 'After the change')
    const third = await publish(ben, 'Still the owner')
    const step = await stepOf(move)
    expect(await claim(second.proofUrl)).toMatchObject({
      sequence: 1,
      previous: original.releaseId,
      policyVersion: 2,
      policy: step.policy.id,
      policyRotation: move.id,
    })
    expect(await claim(third.proofUrl)).toMatchObject({
      sequence: 2,
      previous: second.releaseId,
      policyVersion: 2,
      policy: step.policy.id,
    })
    expect(await claim(third.proofUrl)).not.toHaveProperty('policyRotation')
    expect(ben.checkpoints.get(project, branch)).toMatchObject({
      sequence: 2,
      policy: step.policy.id,
      rotation: move.id,
    })
    expect(ben.service.listPublishedProjects()[0]?.policy.id).toBe(first.id)
    // A device which last saw release 0 must verify the intervening change and both subsequent proofs.
    const fourth = await publish({ ...ben, service: otherService }, 'Caught up')
    expect(await claim(fourth.proofUrl)).toMatchObject({
      sequence: 3,
      previous: third.releaseId,
      policyVersion: 2,
      policy: step.policy.id,
    })
    expect(otherCheckpoints.get(project, branch)).toMatchObject({
      sequence: 3,
      policy: step.policy.id,
      rotation: move.id,
    })
    // A receipt has /iris/trust, while the catalog lists /iris.git/trust. Both must find the same change.
    const reader = new ScapesService(new CheckpointsRepo(home()))
    const accepted = await reader.verifyRemoteRelease({
      ...original,
      first: first.id,
      accept: true,
      expected: {
        id: original.releaseId,
        project,
        branch,
        sequence: 0,
        manifest: original.manifest,
      },
    })
    expect(accepted.portableTrust).toMatchObject({
      root: null,
      heads: [],
      checkpoint: { id: original.releaseId, sequence: 0, rotation: null, segment: null },
    })
    expect(accepted.portableTrust?.changes).toHaveLength(1)

    const expected = { id: original.releaseId, project, branch, sequence: 0, manifest: original.manifest }
    for (const route of ['iris.git', 'another']) {
      const trustUrl = original.trustUrl.replace('/iris/trust/', '/' + route + '/trust/')
      const check = reader.verifyRemoteRelease({ ...original, first: first.id, expected, trustUrl })
      if (route === 'iris.git') await expect(check).resolves.toMatchObject({ accepted: false })
      else await expect(check).rejects.toThrow()
    }
  } finally {
    await node.stop()
  }
}, 30000)

it('rejects a peer choice between conflicting records, incomplete changes and a policy requiring several signers', async () => {
  const checkpoints = new CheckpointsRepo(home())
  const jane = await Person.make('Jane', [testKey('sk-ed25519')])
  const ben = await Person.make('Ben', [testKey('sk-ed25519')])
  const first = await firstPolicy([jane, ben], 1)
  const project = 'project1:iris',
    branch = 'branch1:main'
  const target = {
    repo: 'iris',
    nodeUrl: 'https://node.example',
    branch: 'main',
    project,
    releaseBranch: branch,
    policy: first,
    isPrimary: true,
  }
  const common = { before: firstStep(first), from: 0, effectiveAfter: null, threshold: 1, project, branch }
  const a = await change({ ...common, owners: [jane] })
  const b = await change({ ...common, owners: [ben] })
  const review = async (changes: Uint8Array[], policy = first) => {
    const raw = JSON.parse(
      trustToJson({
        project,
        branch,
        policy,
        logs: [jane.snap(), ben.snap()],
        changes,
        follow: [a.id],
        root: null,
        heads: [],
      }),
    )
    return publishTrust(
      checkpoints,
      { ...target, policy },
      { person: jane.id, head: await jane.head() },
      undefined,
      raw,
    )
  }
  await expect(review([a.bytes])).rejects.toThrow(/still needs approvals/)
  await jane.anchor(a)
  await ben.anchor(b)
  await expect(review([a.bytes, b.bytes])).rejects.toThrow(/Competing changes/)
  await expect(review([], await firstPolicy([jane, ben], 2))).rejects.toThrow(/several owners/)
  const sourceTreePolicy = await firstPolicy([jane], 1, { requireSourceTree: true })
  await expect(review([], sourceTreePolicy)).resolves.toMatchObject({ top: { policy: { requireSourceTree: true } } })
  const attestedPolicy = await firstPolicy([jane], 1, { requireAttested: true })
  await expect(review([], attestedPolicy)).rejects.toThrow(/attestation/)
  // Hardware + PQ co-signing multi-suite policy now resolves cleanly; pure software and passkey suites fail 403.
  const multiSuitePolicy = await firstPolicy([jane], 1, {
    requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'],
  })
  await expect(review([], multiSuitePolicy)).resolves.toMatchObject({
    requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'],
  })
  const softwareSuitePolicy = await firstPolicy([jane], 1, { requiredSuites: ['ssh-ed25519'] })
  await expect(review([], softwareSuitePolicy)).rejects.toMatchObject({ status: 403 })
  expect(() => assertVaultPublishSuites(['ssh-ed25519'])).toThrow(/FIDO2 hardware key suite/)
  expect(() => assertVaultPublishSuites(['webauthn-sk-ecdsa-sha2-nistp256@openssh.com'])).toThrow(
    /FIDO2 hardware key suite/,
  )
  expect(() =>
    assertVaultPublishSuites(['sk-ssh-ed25519@openssh.com', 'webauthn-sk-ecdsa-sha2-nistp256@openssh.com']),
  ).toThrow(/post-quantum co-signing keys/)
  await expect(
    publicationRecords(checkpoints, target, { ...target, createdAt: 'now', releaseBranch: 'other' }, jane.id),
  ).rejects.toThrow(/differs/)
})
