import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { KEYLOG_NAMESPACE, KEYLOG_VERSION, encodeEntry } from '@xpscapes/protocol/keylog'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeWebAuthnPublicKey, sshsigPreimage, toBase64Url } from '@xpscapes/protocol/webauthn'
import { WEBAUTHN_SK_P256 } from '@xpscapes/protocol/sshsig'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import type { SignerAdapter } from './lib/signer.ts'
import { encodeB64 } from './lib/store.ts'
import type { WireLogEntry } from './modules/identity/_domain/identity.ts'

const text = new TextEncoder()
const dirs: string[] = []
const apps: RunningVaultApp[] = []

afterEach(async () => {
  while (apps.length) await apps.pop()!.stop()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function encodeDerInt(slice: Uint8Array): Uint8Array {
  let start = 0
  while (start < slice.length - 1 && slice[start] === 0) start++
  const body = slice.subarray(start)
  const padded = body[0]! & 0x80 ? Uint8Array.from([0x00, ...body]) : body
  return Uint8Array.from([0x02, padded.length, ...padded])
}

/** Encodes a 64-byte IEEE P1363 ECDSA signature (r || s) into strict ASN.1 DER (WebAuthn response.signature). */
function rawP1363ToDer(p1363: Uint8Array): Uint8Array {
  const rDer = encodeDerInt(p1363.subarray(0, 32))
  const sDer = encodeDerInt(p1363.subarray(32, 64))
  return Uint8Array.from([0x30, rDer.length + sDer.length, ...rDer, ...sDer])
}

/** Real WebCrypto P-256 browser passkey simulator producing raw WebAuthn assertion payloads. */
async function createSimulatedPasskey(rpId = 'localhost', origin = 'http://localhost:4191') {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
  const publicKeyLine = encodeWebAuthnPublicKey(rawPub, rpId)

  async function assertChallenge(challengeBase64Url: string, counter = 1) {
    const clientDataJSON = text.encode(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: challengeBase64Url,
        origin,
        crossOrigin: false,
      }),
    )
    const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(rpId)))
    const authenticatorData = new Uint8Array(37)
    authenticatorData.set(rpIdHash, 0)
    authenticatorData[32] = 0x05 // UP + UV, AT=0, ED=0
    new DataView(authenticatorData.buffer).setUint32(33, counter)

    const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientDataJSON))
    const signedPayload = new Uint8Array(authenticatorData.length + clientDataHash.length)
    signedPayload.set(authenticatorData, 0)
    signedPayload.set(clientDataHash, authenticatorData.length)

    const p1363 = new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, signedPayload),
    )
    const signatureDer = rawP1363ToDer(p1363)

    return {
      publicKeyLine,
      authenticatorDataBase64: encodeB64(authenticatorData),
      clientDataJsonBase64: encodeB64(clientDataJSON),
      signatureDerBase64: encodeB64(signatureDer),
      origin,
    }
  }

  return { rawPub, publicKeyLine, assertChallenge }
}

async function vaultPost(app: RunningVaultApp, path: string, body: unknown) {
  const res = await fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: app.url,
      'X-XP-Token': app.csrfToken,
    },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

async function vaultGet(app: RunningVaultApp, path: string) {
  const res = await fetch(`${app.url}${path}`)
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

async function createGuardianVault(name: string) {
  const home = tempDir(`xp-guardian-${name}-`)
  const hw = testKey('sk-ed25519')
  const keyPath = join(home, `${name}_sk`)
  writeFileSync(`${keyPath}.pub`, `${hw.publicKey} ${name}\n`)

  const signer: SignerAdapter = {
    async sign({ bytes, namespace }) {
      return { key: hw.publicKey, signature: hw.sign(bytes, namespace) }
    },
  }
  const app = await startVaultApp({ homeDir: home, port: 0, signer, scryptN: 1024 })
  apps.push(app)

  const entry0 = await inception([hw], [testKey()], ['sk-ssh-ed25519@openssh.com'])
  const wireLog: WireLogEntry[] = [{ bytes: encodeB64(entry0.bytes), signatures: entry0.signatures }]
  const imported = await vaultPost(app, '/api/identity/import', {
    log: wireLog,
    displayName: name,
    primaryKeyPath: keyPath,
  })
  expect(imported.status).toBe(200)
  return {
    app,
    name,
    person: imported.data.person as string,
    head: imported.data.head as string,
    wireLog,
  }
}

describe('TASK-1060 E2E: Narrow WebAuthn Passkey Identity + 2-of-3 Social Guardian Recovery', () => {
  it('creates a passkey identity (next: [], 2-of-3 guardians), loses device, and recovers exact person ID with 2 friends', async () => {
    // Set up 3 independent friend Guardian Vault instances
    const g1 = await createGuardianVault('Alice')
    const g2 = await createGuardianVault('Bob')
    const g3 = await createGuardianVault('Carol')

    // User's original device Vault instance
    const userHome1 = tempDir('xp-passkey-user1-')
    const userApp1 = await startVaultApp({ homeDir: userHome1, port: 0, scryptN: 1024 })
    apps.push(userApp1)

    // Add all 3 guardians as local contacts
    for (const g of [g1, g2, g3]) {
      const added = await vaultPost(userApp1, '/api/contacts', { displayName: g.name, log: g.wireLog })
      expect(added.status).toBe(201)
    }

    // 1. User creates a narrow WebAuthn P-256 passkey identity (no YubiKey, next: [], guardians: 2-of-3)
    const passkey1 = await createSimulatedPasskey('localhost', `http://localhost:${userApp1.port}`)
    const prep = await vaultPost(userApp1, '/api/identity/passkey/prepare', {
      publicKeyLine: passkey1.publicKeyLine,
      guardians: { threshold: 2, members: [g1.person, g2.person, g3.person] },
    })
    expect(prep.status).toBe(200)
    expect(prep.data.namespace).toBe('xpscapes-keylog@1')
    expect(typeof prep.data.challengeBase64Url).toBe('string')

    const assertion1 = await passkey1.assertChallenge(prep.data.challengeBase64Url, 1)
    const created = await vaultPost(userApp1, '/api/identity/passkey/create', {
      entryBytesBase64: prep.data.entryBytesBase64,
      ...assertion1,
      displayName: 'Peyton',
      credentialIdBase64Url: 'cred-passkey-1',
    })
    expect(created.status).toBe(200)
    const permanentPersonId = created.data.person as string
    expect(permanentPersonId).toMatch(/^keylog1:[0-9a-f]{64}$/)
    expect(created.data.suites).toEqual([WEBAUTHN_SK_P256])
    expect(created.data.guardians).toEqual({
      threshold: 2,
      members: [g1.person, g2.person, g3.person].toSorted(),
    })

    // Save the public identity card (e.g., from a node or friend) before losing device 1
    const cardRes = await vaultGet(userApp1, '/api/identity/card')
    expect(cardRes.status).toBe(200)
    const oldLog = cardRes.data.log as WireLogEntry[]
    expect(oldLog).toHaveLength(1)

    // 2. User loses passkey1 device and starts fresh on device 2
    const userHome2 = tempDir('xp-passkey-user2-')
    const userApp2 = await startVaultApp({ homeDir: userHome2, port: 0, scryptN: 1024 })
    apps.push(userApp2)
    // Add the 2 guardians who will help recover as local contacts on device 2
    for (const g of [g1, g3]) {
      expect((await vaultPost(userApp2, '/api/contacts', { displayName: g.name, log: g.wireLog })).status).toBe(201)
    }

    // 3. User drafts a recovery request for brand-new WebAuthn passkey2
    const passkey2 = await createSimulatedPasskey('localhost', `http://localhost:${userApp2.port}`)
    const draft1 = await vaultPost(userApp2, '/api/identity/recovery/draft', {
      log: oldLog,
      newDevicePublicKeyLines: [passkey2.publicKeyLine],
      guardianPersons: [g1.person, g3.person],
    })
    expect(draft1.status).toBe(200)
    expect(draft1.data.needsDeviceSignatures).toBe(true)
    expect(draft1.data.needsPasskeySigning).toBe(true)

    const assertion2 = await passkey2.assertChallenge(draft1.data.challengeBase64Url, 1)
    const draftSigned = await vaultPost(userApp2, '/api/identity/recovery/draft', {
      log: oldLog,
      newDevicePublicKeyLines: [passkey2.publicKeyLine],
      guardianPersons: [g1.person, g3.person],
      assertions: [assertion2],
    })
    expect(draftSigned.status).toBe(200)
    expect(draftSigned.data.needsDeviceSignatures).toBe(false)
    const recoveryRequest = draftSigned.data.request

    // 4. Two trusted friend guardians each approve on their own Vault instances (under GUARDIAN_RECOVERY_NAMESPACE)
    const app1 = await vaultPost(g1.app, '/api/identity/recovery/approve', { request: recoveryRequest })
    expect(app1.status).toBe(200)
    const app3 = await vaultPost(g3.app, '/api/identity/recovery/approve', { request: recoveryRequest })
    expect(app3.status).toBe(200)

    // 5. Security check: 1-of-2 approval fails
    const insufficient = await vaultPost(userApp2, '/api/identity/recovery/finish', {
      request: recoveryRequest,
      approvals: [app1.data.approval],
      save: true,
    })
    expect(insufficient.status).toBe(400)

    // Security check: tampered approval fails
    const tamperedApproval = {
      ...app3.data.approval,
      signatures: [
        (app3.data.approval.signatures[0] as string).replace(/[A-Za-z]/, (c: string) => (c === 'A' ? 'B' : 'A')),
      ],
    }
    const tampered = await vaultPost(userApp2, '/api/identity/recovery/finish', {
      request: recoveryRequest,
      approvals: [app1.data.approval, tamperedApproval],
      save: true,
    })
    expect(tampered.status).toBe(400)

    // Security check: missing local guardian contact fails closed with HTTP 409
    const userHome3 = tempDir('xp-passkey-user3-nocontacts-')
    const userApp3 = await startVaultApp({ homeDir: userHome3, port: 0, scryptN: 1024 })
    apps.push(userApp3)
    const missingContact = await vaultPost(userApp3, '/api/identity/recovery/finish', {
      request: recoveryRequest,
      approvals: [app1.data.approval, app3.data.approval],
      save: true,
    })
    expect(missingContact.status).toBe(409)

    // 6. Happy path: user calls /api/identity/recovery/finish with 2 valid approvals and recovers exact person ID!
    const finished = await vaultPost(userApp2, '/api/identity/recovery/finish', {
      request: recoveryRequest,
      approvals: [app1.data.approval, app3.data.approval],
      save: true,
      displayName: 'Peyton (Recovered)',
      credentialIdBase64Url: 'cred-passkey-2',
    })
    expect(finished.status).toBe(200)
    expect(finished.data.person).toBe(permanentPersonId)
    expect(finished.data.log).toHaveLength(2)
    expect(finished.data.status.initialized).toBe(true)
    expect(finished.data.status.person).toBe(permanentPersonId)
    expect(finished.data.status.devices).toEqual([passkey2.publicKeyLine])

    // Reloading identity on device 2 succeeds and preserves exact permanent person ID
    const statusAfter = await vaultGet(userApp2, '/api/identity')
    expect(statusAfter.status).toBe(200)
    expect(statusAfter.data.person).toBe(permanentPersonId)
    expect(statusAfter.data.seq).toBe(1)
    expect(statusAfter.data.devices).toEqual([passkey2.publicKeyLine])
  })

  it('rejects a WebAuthn passkey with a non-localhost RP ID', async () => {
    const g1 = await createGuardianVault('G1')
    const g2 = await createGuardianVault('G2')
    const home = tempDir('xp-passkey-badrp-')
    const app = await startVaultApp({ homeDir: home, port: 0, scryptN: 1024 })
    apps.push(app)

    const evilPasskey = await createSimulatedPasskey('evil.example.com', 'https://evil.example.com')
    const prep = await vaultPost(app, '/api/identity/passkey/prepare', {
      publicKeyLine: evilPasskey.publicKeyLine,
      guardians: { threshold: 2, members: [g1.person, g2.person] },
    })
    expect(prep.status).toBe(400)
    expect(prep.data.error).toContain('localhost')

    // Even bypassing /prepare and submitting a direct signed entry to /create is rejected by vaultLogReader!
    const rawEntry = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [evilPasskey.publicKeyLine],
      next: [],
      retain: [],
      suites: [WEBAUTHN_SK_P256],
      guardians: { threshold: 2, members: [g1.person, g2.person].toSorted() },
    })
    const evilChallenge = toBase64Url(await sshsigPreimage(rawEntry, KEYLOG_NAMESPACE))
    const evilAssertion = await evilPasskey.assertChallenge(evilChallenge, 1)
    const directCreate = await vaultPost(app, '/api/identity/passkey/create', {
      entryBytesBase64: encodeB64(rawEntry),
      ...evilAssertion,
    })
    expect(directCreate.status).toBe(400)
    expect(directCreate.data.error).toContain('Key log verification failed')
  })

  it('rejects malformed entryBytes (400), non-guardian target (403 without signing), ineligible .pub fallback (403 without signing), duplicate-suite over-signing, malformed draft log (400), and invalid credentialId (400)', async () => {
    const g1 = await createGuardianVault('G1')
    const g2 = await createGuardianVault('G2')

    // Create a bystander guardian Vault with a spy signer
    const bystanderHome = tempDir('xp-bystander-')
    const bystanderHw = testKey('sk-ed25519')
    const bystanderKeyPath = join(bystanderHome, 'bystander_sk')
    writeFileSync(`${bystanderKeyPath}.pub`, `${bystanderHw.publicKey} bystander\n`)
    let bystanderSignCalls = 0
    const bystanderApp = await startVaultApp({
      homeDir: bystanderHome,
      port: 0,
      scryptN: 1024,
      signer: {
        async sign({ bytes, namespace }) {
          bystanderSignCalls++
          return { key: bystanderHw.publicKey, signature: bystanderHw.sign(bytes, namespace) }
        },
      },
    })
    apps.push(bystanderApp)
    const bEntry = await inception([bystanderHw], [testKey()], ['sk-ssh-ed25519@openssh.com'])
    const bImport = await vaultPost(bystanderApp, '/api/identity/import', {
      log: [{ bytes: encodeB64(bEntry.bytes), signatures: bEntry.signatures }],
      displayName: 'Bystander',
      primaryKeyPath: bystanderKeyPath,
    })
    expect(bImport.status).toBe(200)
    const bystanderPerson = bImport.data.person as string
    const bystanderHead = bImport.data.head as string

    // Target passkey user with guardians g1 + g2 (NOT bystander)
    const targetHome = tempDir('xp-target-')
    const targetApp = await startVaultApp({ homeDir: targetHome, port: 0, scryptN: 1024 })
    apps.push(targetApp)
    const pk = await createSimulatedPasskey('localhost', `http://localhost:${targetApp.port}`)
    const prep = await vaultPost(targetApp, '/api/identity/passkey/prepare', {
      publicKeyLine: pk.publicKeyLine,
      guardians: { threshold: 2, members: [g1.person, g2.person] },
    })
    const assertion = await pk.assertChallenge(prep.data.challengeBase64Url, 1)

    // Invalid credentialIdBase64Url rejected with HTTP 400
    const badCred = await vaultPost(targetApp, '/api/identity/passkey/create', {
      entryBytesBase64: prep.data.entryBytesBase64,
      ...assertion,
      credentialIdBase64Url: 'bad id with spaces!!!',
    })
    expect(badCred.status).toBe(400)

    const created = await vaultPost(targetApp, '/api/identity/passkey/create', {
      entryBytesBase64: prep.data.entryBytesBase64,
      ...assertion,
      displayName: 'Target',
    })
    expect(created.status).toBe(200)
    const targetPerson = created.data.person as string
    const targetHead = created.data.head as string
    const targetLog = (await vaultGet(targetApp, '/api/identity/card')).data.log as WireLogEntry[]

    // Malformed wire log entry in /draft returns HTTP 400 (not 500)
    const badDraftLog = await vaultPost(targetApp, '/api/identity/recovery/draft', {
      log: [{ bytes: 12345, signatures: 'not-an-array' }],
      newDevicePublicKeyLines: [pk.publicKeyLine],
      guardianPersons: [g1.person, g2.person],
    })
    expect(badDraftLog.status).toBe(400)

    // 1. Malformed entryBytes (extra unknown field) rejected by strict decodeEntry with HTTP 400, zero signer calls
    const badEntryBytes = encodeRecord({
      v: 2,
      kind: 'guardian-rotation',
      seq: 1,
      previous: targetHead,
      devices: [(await createSimulatedPasskey('localhost', `http://localhost:${targetApp.port}`)).publicKeyLine],
      next: [],
      retain: [],
      suites: [WEBAUTHN_SK_P256],
      guardianSigners: [
        { person: bystanderPerson, keylog: bystanderHead },
        { person: g1.person, keylog: g1.head },
      ].toSorted((a, b) => (a.person < b.person ? -1 : 1)),
      extraEvilField: 'nope',
    })
    const malformedApprove = await vaultPost(bystanderApp, '/api/identity/recovery/approve', {
      request: {
        v: 1,
        kind: 'xpscapes-guardian-recovery-request',
        person: targetPerson,
        entryId: await recordId('keylog1', badEntryBytes),
        log: targetLog,
        entryBytes: encodeB64(badEntryBytes),
        deviceSignatures: [],
      },
    })
    expect(malformedApprove.status).toBe(400)
    expect(bystanderSignCalls).toBe(0)

    // 2. Non-guardian target refused with HTTP 403 BEFORE calling signer
    const nonGuardianBytes = encodeEntry({
      v: 2,
      kind: 'guardian-rotation',
      seq: 1,
      previous: targetHead,
      devices: [(await createSimulatedPasskey('localhost', `http://localhost:${targetApp.port}`)).publicKeyLine],
      next: [],
      retain: [],
      suites: [WEBAUTHN_SK_P256],
      guardians: { threshold: 2, members: [g1.person, g2.person].toSorted() },
      guardianSigners: [
        { person: bystanderPerson, keylog: bystanderHead },
        { person: g1.person, keylog: g1.head },
      ].toSorted((a, b) => (a.person < b.person ? -1 : 1)),
    })
    const nonGuardianApprove = await vaultPost(bystanderApp, '/api/identity/recovery/approve', {
      request: {
        v: 1,
        kind: 'xpscapes-guardian-recovery-request',
        person: targetPerson,
        entryId: await recordId('keylog1', nonGuardianBytes),
        log: targetLog,
        entryBytes: encodeB64(nonGuardianBytes),
        deviceSignatures: [],
      },
    })
    expect(nonGuardianApprove.status).toBe(403)
    expect(bystanderSignCalls).toBe(0)

    // 3. Guardian with ineligible `.pub` on disk MUST fail 403 WITHOUT calling signer (no fallback!),
    //    and a guardian with TWO hardware keys of the same suite configured must emit ONLY 1 signature!
    const dualHome = tempDir('xp-dual-guardian-')
    const hwA = testKey('sk-ed25519')
    const hwB = testKey('sk-ed25519')
    const staleKey = testKey('sk-ed25519')
    const pathA = join(dualHome, 'hwA')
    const pathB = join(dualHome, 'hwB')
    const pathStale = join(dualHome, 'stale')
    writeFileSync(`${pathA}.pub`, `${hwA.publicKey} a\n`)
    writeFileSync(`${pathB}.pub`, `${hwB.publicKey} b\n`)
    writeFileSync(`${pathStale}.pub`, `${staleKey.publicKey} stale\n`)

    let dualSignCalls = 0
    const dualApp = await startVaultApp({
      homeDir: dualHome,
      port: 0,
      scryptN: 1024,
      signer: {
        async sign({ keyPath, bytes, namespace }) {
          dualSignCalls++
          const k = keyPath === pathA ? hwA : keyPath === pathB ? hwB : staleKey
          return { key: k.publicKey, signature: k.sign(bytes, namespace) }
        },
      },
    })
    apps.push(dualApp)
    const dualEntry = await inception([hwA, hwB], [testKey()], ['sk-ssh-ed25519@openssh.com'])
    const dualWire: WireLogEntry[] = [{ bytes: encodeB64(dualEntry.bytes), signatures: dualEntry.signatures }]
    // Configure stale key (NOT in dualEntry.devices) as primaryKeyPath -> MUST reject 403 with 0 signer calls!
    const dualImp = await vaultPost(dualApp, '/api/identity/import', {
      log: dualWire,
      displayName: 'Dual',
      primaryKeyPath: pathStale,
    })
    expect(dualImp.status).toBe(200)
    const dualPerson = dualImp.data.person as string
    const dualHead = dualImp.data.head as string

    const u2Home = tempDir('xp-u2-')
    const u2App = await startVaultApp({ homeDir: u2Home, port: 0, scryptN: 1024 })
    apps.push(u2App)
    const u2Pk1 = await createSimulatedPasskey('localhost', `http://localhost:${u2App.port}`)
    const u2Pk2 = await createSimulatedPasskey('localhost', `http://localhost:${u2App.port}`)
    const u2Prep = await vaultPost(u2App, '/api/identity/passkey/prepare', {
      publicKeyLine: u2Pk1.publicKeyLine,
      guardians: { threshold: 2, members: [dualPerson, g1.person] },
    })
    await vaultPost(u2App, '/api/identity/passkey/create', {
      entryBytesBase64: u2Prep.data.entryBytesBase64,
      ...(await u2Pk1.assertChallenge(u2Prep.data.challengeBase64Url, 1)),
    })
    const u2Log = (await vaultGet(u2App, '/api/identity/card')).data.log as WireLogEntry[]
    expect((await vaultPost(u2App, '/api/contacts', { displayName: 'Dual', log: dualWire })).status).toBe(201)
    expect((await vaultPost(u2App, '/api/contacts', { displayName: 'G1', log: g1.wireLog })).status).toBe(201)

    const dDraft = await vaultPost(u2App, '/api/identity/recovery/draft', {
      log: u2Log,
      newDevicePublicKeyLines: [u2Pk2.publicKeyLine],
      guardianPersons: [dualPerson, g1.person],
    })
    const dSigned = await vaultPost(u2App, '/api/identity/recovery/draft', {
      log: u2Log,
      newDevicePublicKeyLines: [u2Pk2.publicKeyLine],
      guardianPersons: [dualPerson, g1.person],
      assertions: [await u2Pk2.assertChallenge(dDraft.data.challengeBase64Url, 1)],
    })
    const dReq = dSigned.data.request

    // Stale `.pub` fails 403 WITHOUT invoking signer!
    const staleRes = await vaultPost(dualApp, '/api/identity/recovery/approve', { request: dReq })
    expect(staleRes.status).toBe(403)
    expect(dualSignCalls).toBe(0)

    // Now configure BOTH active hardware keys of the same suite (primary + backup) -> signs ONLY ONCE (exact count)!
    await vaultPost(dualApp, '/api/identity/config', { primaryKeyPath: pathA, backupKeyPath: pathB })
    const dualApproved = await vaultPost(dualApp, '/api/identity/recovery/approve', { request: dReq })
    expect(dualApproved.status).toBe(200)
    expect(dualApproved.data.approval.signatures).toHaveLength(1)
    expect(dualSignCalls).toBe(1)
    expect(dualApproved.data.summary).toMatchObject({
      targetPerson: dReq.person,
      guardiansChanged: false,
      nextRecoveryKeyCount: 0,
    })

    // And finishing with G1 + Dual passes full verifyLog!
    const g1Approved = await vaultPost(g1.app, '/api/identity/recovery/approve', { request: dReq })
    expect(g1Approved.status).toBe(200)
    const fin = await vaultPost(u2App, '/api/identity/recovery/finish', {
      request: dReq,
      approvals: [dualApproved.data.approval, g1Approved.data.approval],
      save: true,
    })
    expect(fin.status).toBe(200)
    expect(dualHead).toMatch(/^keylog1:/)
  })
})
