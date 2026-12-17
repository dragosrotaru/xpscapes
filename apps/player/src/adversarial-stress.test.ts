/**
 * Unified Adversarial Security, Exploit, Crypto & Performance Stress Suite.
 * Archive-safe (zero .git or external network calls) — runs inside both `pnpm test` and Docker sandboxes.
 *
 * Exercises every threat vector across Layer 0, Lisp budgets, Unified Verify-Before-Parse Releases,
 * Hybrid PQ HNDL Vaults, Witnessed Checkpoints, Q5 People/Delegation/Attention, Offline Packages,
 * SVG XSS defenses, Foreign Screen Sandbox, and Constrained Model Grammars.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { check as checkGrammar } from '@xpscapes/scape-core/grammar'
import {
  cInt,
  cRecord,
  cStr,
  canonicalToJson,
  decodeCanonical,
  encodeCanonical,
  jsonToCanonical,
} from '@xpscapes/protocol/canonical'
import { astToCanonical } from '@xpscapes/scape-core/lisp/canonical'
import {
  NAMESPACES as ENV_NS,
  envelopeSigningInput,
  packEnvelope,
  unwrapVerifiedEnvelope,
} from '@xpscapes/protocol/envelope'
import { evalNumber } from '@xpscapes/scape-core/lisp/eval'
import { parse } from '@xpscapes/scape-core/lisp/parse'
import { choose, sharedFriends, type Offer } from '@xpscapes/protocol/people/attention'
import {
  delegatedInput,
  encode as encodePeople,
  isPath,
  NAMESPACES as PEOPLE_NS,
  NEVER_FOR_AGENTS,
  saltedId,
  verifyDelegated,
  verifyDiscovery,
  verifyMet,
  verifyWithdraw,
  type Delegate,
  type Discovery,
  type Met,
  type Withdraw,
} from '@xpscapes/protocol/people/records'
import {
  CHECKPOINT_NAMESPACE,
  encodeCheckpoint,
  inclusionProof,
  merkleRoot,
  verifyCheckpoint,
  verifyInclusion,
  type Checkpoint,
} from '@xpscapes/protocol/checkpoint'
import { commitment, encodeEntry, KEYLOG_NAMESPACE, verifyLog, type LogState } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import {
  encodeRelease,
  MAX_RELEASE_BYTES,
  RELEASE_NAMESPACE,
  verifyRelease,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { hybridKey, inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import {
  buildPrivateCasManifest,
  generateVaultKeyPair,
  openVaultObject,
  rewrapVaultEnvelope,
  sealVaultObject,
  type VaultKeyPair,
} from '@xpscapes/protocol/vault'
import { pack, playback, unpack } from '@xpscapes/scape-core/package'
import { screenFrame } from './modules/viewer/screen.ts'

const CORPUS_PATH = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'packages',
  'scape-core',
  'test-vectors',
  'pal-corpus-v1.json',
)
const enc = new TextEncoder()

async function makePerson(devices: TestKey[], suites?: string[]): Promise<{ log: LogState; paper: TestKey }> {
  const paper = testKey('sk-ed25519')
  const first = await inception(devices, [paper], suites)
  const verified = await verifyLog([first])
  if (verified.status !== 'valid') throw new Error(verified.reason)
  return { log: verified.state, paper }
}

describe('Adversarial Security, Exploit & Performance Stress Suite', () => {
  it('1. Blocks 2 KB exponential 8^20 Lisp DAG DoS and deep paren nesting in < 50 ms', () => {
    // 20-level 8-way DAG expansion would evaluate 8^20 (~1.15e18) ops without budget + memoization
    const words = new Map<string, ReturnType<typeof parse>>()
    words.set('w0', parse('1'))
    for (let i = 1; i <= 20; i++) {
      const prev = `w${i - 1}`
      words.set(`w${i}`, parse(`(+ ${prev} ${prev} ${prev} ${prev} ${prev} ${prev} ${prev} ${prev})`))
    }
    const start = performance.now()
    let faultedOrBounded = false
    try {
      const val = evalNumber(parse('w20'), {
        signals: {},
        lookup: (name) => words.get(name),
      })
      // Either memoized safely in milliseconds OR tripped step budget cleanly — never hangs!
      faultedOrBounded = Number.isFinite(val)
    } catch {
      faultedOrBounded = true
    }
    const elapsed = performance.now() - start
    expect(faultedOrBounded).toBe(true)
    expect(elapsed).toBeLessThan(50)

    // Deeply nested 400-level parentheses bomb
    const deep = '('.repeat(400) + '+ 1 1' + ')'.repeat(400)
    const t0 = performance.now()
    expect(() => parse(deep)).toThrow()
    expect(performance.now() - t0).toBeLessThan(50)
  })

  it('2. Rejects Layer 0 csexp1 fuzz vectors (BOM, __proto__, surrogates, -0.0, deep nesting) & XPS1 suite downgrade', async () => {
    // Leading BOM preserved verbatim
    const bom = '\uFEFFtrusted-string'
    expect(decodeCanonical(encodeCanonical(cStr(bom)))).toEqual(cStr(bom))

    // Prototype pollution keys stay null-prototype and lossless
    const hostile = Object.create(null) as Record<string, unknown>
    hostile['__proto__'] = { polluted: true }
    hostile['constructor'] = 'evil'
    hostile['prototype'] = 'trap'
    const decoded = canonicalToJson(decodeCanonical(encodeCanonical(jsonToCanonical(hostile)))) as Record<
      string,
      unknown
    >
    expect(Object.getPrototypeOf(decoded)).toBeNull()
    expect(decoded['constructor']).toBe('evil')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()

    // Lone UTF-16 surrogates, raw -0.0, leading-zero lengths, trailing bytes, excessive nesting depth
    expect(() => encodeCanonical(cStr('\uD83D'))).toThrow(/surrogate/i)
    expect(() => decodeCanonical(new Uint8Array([0x39, 0x3a, 0x6e, 0x80, 0, 0, 0, 0, 0, 0, 0]))).toThrow(/-0\.0/)
    expect(() => decodeCanonical(enc.encode('01:s'))).toThrow(/leading zero/)
    expect(() => decodeCanonical(enc.encode('2:sa\n'))).toThrow(/Trailing/)
    const deepCsexp = enc.encode('('.repeat(300) + '1:s' + ')'.repeat(300))
    expect(() => decodeCanonical(deepCsexp)).toThrow(/depth/i)

    // XPS1 verify-before-parse: suite-list stripping downgrade + wrong namespace + unknown suite
    const payload = encodeCanonical(cRecord('stmt@1', { x: cInt(1n) }))
    const suites = ['ed25519@1', 'ml-dsa-87@1']
    const signedInput = envelopeSigningInput(ENV_NS.release, suites, payload)
    // Valid envelope with both suites verified
    const env = packEnvelope({
      namespace: ENV_NS.release,
      suites,
      payload,
      signatures: [
        { signer: 'alice', suite: 'ed25519@1', signature: new Uint8Array(64).fill(1) },
        { signer: 'alice', suite: 'ml-dsa-87@1', signature: new Uint8Array(64).fill(2) },
      ],
    })
    // Attacker strips ml-dsa-87@1 from header -> signedBytes changes because suite list is covered!
    const downgraded = packEnvelope({
      namespace: ENV_NS.release,
      suites: ['ed25519@1'],
      payload,
      signatures: [{ signer: 'alice', suite: 'ed25519@1', signature: new Uint8Array(64).fill(1) }],
    })
    const downgradeCheck = await unwrapVerifiedEnvelope(downgraded, {
      expectedNamespace: ENV_NS.release,
      requiredSuites: suites,
      verify: ({ signedBytes }) =>
        signedBytes.length === signedInput.length && signedBytes.every((b, i) => b === signedInput[i])
          ? 'verified'
          : 'invalid',
    })
    expect(downgradeCheck.status).toBe('invalid')

    // Wrong namespace replay fails before parsing
    const wrongNs = await unwrapVerifiedEnvelope(env, {
      expectedNamespace: ENV_NS.checkpoint,
      requiredSuites: suites,
      verify: () => 'verified',
    })
    expect(wrongNs.status).toBe('invalid')

    // Unknown suite fails closed as cannot-verify
    const unknownSuite = await unwrapVerifiedEnvelope(env, {
      expectedNamespace: ENV_NS.release,
      requiredSuites: suites,
      verify: ({ suite }) => (suite === 'ml-dsa-87@1' ? 'cannot-verify' : 'verified'),
    })
    expect(unknownSuite.status).toBe('cannot-verify')
  })

  it('3. Defeats oversized release DoS, no-touch/no-UV hardware bypass, threshold-0, and PQ strip on unified verifyRelease', async () => {
    const hw = testKey('sk-ed25519')
    const hybrid = await hybridKey()
    expect(hybrid).toBeDefined()
    const paper = testKey('sk-ed25519')
    const entryBytes = encodeEntry({
      v: 1,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [hw.publicKey, hybrid!.publicKey],
      next: [await commitment(paper.publicKey)],
      reveal: null,
      retain: [],
      suites: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519@openssh.com'],
    })
    const verifiedLog = await verifyLog([
      {
        bytes: entryBytes,
        signatures: [hw.sign(entryBytes, KEYLOG_NAMESPACE), await hybrid!.sign(entryBytes, KEYLOG_NAMESPACE)],
      },
    ])
    expect(verifiedLog.status).toBe('valid')
    if (verifiedLog.status !== 'valid') throw new Error(verifiedLog.reason)
    const alice = verifiedLog.state
    const logs = new Map([[alice.person, alice]])
    const policy = {
      id: 'policy1:pq-owner',
      version: 2,
      owners: [alice.person],
      threshold: 1,
      requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519@openssh.com'],
    }
    const rel: Release = {
      v: 1,
      kind: 'release',
      project: 'project1:xpscapes',
      branch: 'branch1:aurora',
      commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
      manifest: 'sha256:' + '1'.repeat(64),
      previous: null,
      sequence: 0,
      policy: policy.id,
      policyVersion: 2,
      signers: [{ person: alice.person, keylog: alice.head }],
    }
    const bytes = encodeRelease(rel)
    const sigHw = (flags?: number): ReleaseSignature => ({
      person: alice.person,
      key: hw.publicKey,
      signature: hw.sign(bytes, RELEASE_NAMESPACE, flags),
    })
    const sigPq: ReleaseSignature = {
      person: alice.person,
      key: hybrid!.publicKey,
      signature: await hybrid!.sign(bytes, RELEASE_NAMESPACE),
    }

    // Oversized > 64 KiB payload refused immediately before signature check
    const huge = new Uint8Array(MAX_RELEASE_BYTES + 1)
    expect((await verifyRelease(huge, [sigHw(), sigPq], { logs, policy })).status).toBe('invalid')

    // Valid dual hardware + hybrid PQ passes
    expect((await verifyRelease(bytes, [sigHw(), sigPq], { logs, policy })).status).toBe('verified')

    // Stripping PQ signature fails
    expect((await verifyRelease(bytes, [sigHw()], { logs, policy })).status).toBe('invalid')

    // Hardware flags=0x00 (no touch) or flags=0x01 (touch without PIN/UV) fails
    expect((await verifyRelease(bytes, [sigHw(0x00), sigPq], { logs, policy })).status).toBe('invalid')
    expect((await verifyRelease(bytes, [sigHw(0x01), sigPq], { logs, policy })).status).toBe('invalid')

    // threshold: 0 or unknown requiredSuites refused fail-closed
    expect((await verifyRelease(bytes, [], { logs, policy: { ...policy, threshold: 0 } })).status).toBe('invalid')
    expect(
      (await verifyRelease(bytes, [sigHw(), sigPq], { logs, policy: { ...policy, requiredSuites: ['ssh-rsa'] } }))
        .status,
    ).toBe('invalid')

    // Tampered garbage bytes signed by nobody rejected before decode
    const garbage = enc.encode('NOT_CANONICAL_CSEXP_GARBAGE{{{')
    expect((await verifyRelease(garbage, [], { logs, policy })).status).toBe('invalid')
  })

  it('4. Defeats Hybrid PQ Vault chunk truncation, reordering, 0-chunk blobs, single-half key attacks & plaintext leaks', () => {
    const alice = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    const bob = generateVaultKeyPair('hybrid-mlkem768-x25519@1')
    const decoys = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')

    // 4-chunk (> 200 KiB) STREAM payload
    const plain = new Uint8Array(220_000)
    for (let i = 0; i < plain.length; i++) plain[i] = (i * 17 + 3) & 0xff
    const sealed = sealVaultObject(plain, [alice.publicKey, bob.publicKey])
    expect(openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, alice)).toEqual(plain)
    expect(openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, bob)).toEqual(plain)

    // Both halves required: swapping ONLY Alice's X25519 private key OR ONLY ML-KEM private key MUST fail!
    const badX25519Half: VaultKeyPair = {
      publicKey: alice.publicKey,
      x25519Pkcs8: decoys.x25519Pkcs8,
      mlkemPkcs8: alice.mlkemPkcs8,
    }
    const badPqHalf: VaultKeyPair = {
      publicKey: alice.publicKey,
      x25519Pkcs8: alice.x25519Pkcs8,
      mlkemPkcs8: decoys.mlkemPkcs8,
    }
    expect(() => openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, badX25519Half)).toThrow()
    expect(() => openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, badPqHalf)).toThrow()

    // Zero-chunk 36-byte blob rejected
    const zeroChunk = sealed.ciphertextBlob.subarray(0, 36)
    expect(() => openVaultObject(zeroChunk, sealed.keyEnvelope, alice)).toThrow()

    // Chunk truncation (drop last 1000 bytes) & 1-bit flip in chunk 0, middle, and final chunk
    expect(() =>
      openVaultObject(
        sealed.ciphertextBlob.subarray(0, sealed.ciphertextBlob.length - 1000),
        sealed.keyEnvelope,
        alice,
      ),
    ).toThrow()
    for (const pos of [40, 100_000, sealed.ciphertextBlob.length - 1]) {
      const flipped = sealed.ciphertextBlob.slice()
      flipped[pos] = flipped[pos]! ^ 0x80
      expect(() => openVaultObject(flipped, sealed.keyEnvelope, alice)).toThrow()
    }

    // Rewrap bob (768) -> aliceNew (1024) preserves exact cipher1: ID across 4 chunks & locks out bob
    const aliceNew = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    const rewrapped = rewrapVaultEnvelope(sealed.keyEnvelope, bob, [aliceNew.publicKey])
    expect(rewrapped.ciphertextId).toBe(sealed.ciphertextId)
    expect(() => openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, bob)).toThrow()
    expect(openVaultObject(sealed.ciphertextBlob, rewrapped.keyEnvelope, aliceNew)).toEqual(plain)

    // Private manifest holds zero plaintext/filenames
    const secret = 'TOP_SECRET_UNPUBLISHED_LYRICS_9981'
    const s2 = sealVaultObject(enc.encode(secret), [aliceNew.publicKey])
    const manifest = buildPrivateCasManifest([
      {
        scope: 'draft:private',
        ciphertextId: s2.ciphertextId,
        envelopeId: s2.envelopeId,
        cipherBytes: s2.ciphertextBlob.length,
      },
    ])
    expect(new TextDecoder('latin1').decode(manifest)).not.toContain(secret)
    expect(new TextDecoder('latin1').decode(s2.ciphertextBlob)).not.toContain(secret)
  })

  it('5. Rejects forged Merkle inclusion proofs, non-hex siblings, and malformed witnessed checkpoints', async () => {
    const ids = ['stmt1:0', 'stmt1:1', 'stmt1:2', 'stmt1:3', 'stmt1:4']
    const root = await merkleRoot(ids)
    const proof = await inclusionProof(ids, 2)
    expect(await verifyInclusion(root, ids.length, 2, ids[2]!, proof)).toBe(true)

    // Non-hex & wrong-length sibling forgery attempts must fail cleanly
    expect(
      await verifyInclusion(
        root,
        ids.length,
        2,
        ids[2]!,
        proof.map(() => 'z'.repeat(64)),
      ),
    ).toBe(false)
    expect(
      await verifyInclusion(
        root,
        ids.length,
        2,
        ids[2]!,
        proof.map(() => 'deadbeef'),
      ),
    ).toBe(false)
    // Flipped 1 bit in sibling hash fails
    const badSibling = proof.slice()
    badSibling[0] = (badSibling[0]![0] === '0' ? '1' : '0') + badSibling[0]!.slice(1)
    expect(await verifyInclusion(root, ids.length, 2, ids[2]!, badSibling)).toBe(false)
    // Wrong tree size crossing split boundary or wrong index fails
    expect(await verifyInclusion(root, 9, 2, ids[2]!, proof)).toBe(false)
    expect(await verifyInclusion(root, ids.length, 3, ids[2]!, proof)).toBe(false)

    // Malformed checkpoint fields (bad root, negative size, unparseable claimed date) rejected
    const authorKey = testKey('sk-ed25519')
    const { log: author } = await makePerson([authorKey], ['sk-ssh-ed25519@openssh.com'])
    const badCp: Checkpoint = {
      v: 1,
      kind: 'checkpoint',
      subject: 'branch1:aurora',
      sequence: 0,
      previous: null,
      size: -1,
      root: 'sha256:not-hex',
      claimed: 'not-a-date',
    }
    const badBytes = encodeCheckpoint(badCp)
    const res = await verifyCheckpoint(
      badBytes,
      [
        {
          person: author.person,
          keylog: author.head,
          key: authorKey.publicKey,
          signature: authorKey.sign(badBytes, CHECKPOINT_NAMESPACE),
        },
      ],
      { logs: new Map([[author.person, author]]), author: author.person },
    )
    expect(res.status).toBe('invalid')
  })

  it('6. Blocks Q5 agent privilege escalation, slot equivocation, online-met spoofing & 1,000-draft Sybil flood', async () => {
    const dev = testKey('sk-ed25519')
    const bobDev = testKey('sk-ed25519')
    const agent = testKey()
    const { log: alice } = await makePerson([dev], ['sk-ssh-ed25519@openssh.com'])
    const { log: bob } = await makePerson([bobDev], ['sk-ssh-ed25519@openssh.com'])
    const now = new Date('2026-12-17T10:00:00Z')
    const salt = 'a'.repeat(32)

    // Every forbidden kind in NEVER_FOR_AGENTS must be blocked even if listed in delegation
    for (const forbidden of NEVER_FOR_AGENTS) {
      const badGrant: Delegate = {
        v: 1,
        kind: 'delegate',
        person: alice.person,
        agent: agent.publicKey,
        kinds: [forbidden],
        count: 5,
        expires: '2026-12-25T00:00:00Z',
      }
      const grantBytes = encodePeople(badGrant)
      const body = enc.encode('hostile')
      const input = await delegatedInput(grantBytes, { kind: forbidden, number: 1, bytes: body })
      const check = await verifyDelegated(
        {
          bytes: body,
          kind: forbidden,
          number: 1,
          namespace: `xpscapes-${forbidden}@1`,
          agentSignature: agent.sign(input, `xpscapes-${forbidden}@1`),
        },
        {
          bytes: grantBytes,
          signer: { key: dev.publicKey, keylog: alice.head, signature: dev.sign(grantBytes, PEOPLE_NS.delegate) },
        },
        { person: alice, now, accepted: new Map() },
      )
      expect(check.status).toBe('invalid')
    }

    // Valid grant: slot equivocation (2 different drafts on slot #1) & cross-slot replay MUST fail
    const grant: Delegate = {
      v: 1,
      kind: 'delegate',
      person: alice.person,
      agent: agent.publicKey,
      kinds: ['draft'],
      count: 2,
      expires: '2026-12-25T00:00:00Z',
    }
    const grantBytes = encodePeople(grant)
    const signer = { key: dev.publicKey, keylog: alice.head, signature: dev.sign(grantBytes, PEOPLE_NS.delegate) }
    const accepted = new Map<string, string>()

    const draft1 = enc.encode('draft one')
    const in1 = await delegatedInput(grantBytes, { kind: 'draft', number: 1, bytes: draft1 })
    const sig1 = agent.sign(in1, 'xpscapes-draft@1')
    expect(
      (
        await verifyDelegated(
          { bytes: draft1, kind: 'draft', number: 1, namespace: 'xpscapes-draft@1', agentSignature: sig1 },
          { bytes: grantBytes, signer },
          { person: alice, now, accepted },
        )
      ).status,
    ).toBe('valid')

    // Equivocation: second different draft claiming slot #1 rejected!
    const draft1Alt = enc.encode('draft one equivocated')
    const in1Alt = await delegatedInput(grantBytes, { kind: 'draft', number: 1, bytes: draft1Alt })
    const sig1Alt = agent.sign(in1Alt, 'xpscapes-draft@1')
    expect(
      (
        await verifyDelegated(
          { bytes: draft1Alt, kind: 'draft', number: 1, namespace: 'xpscapes-draft@1', agentSignature: sig1Alt },
          { bytes: grantBytes, signer },
          { person: alice, now, accepted },
        )
      ).status,
    ).toBe('invalid')

    // Cross-slot replay: presenting sig1 (signed for slot #1) as slot #2 rejected!
    expect(
      (
        await verifyDelegated(
          { bytes: draft1, kind: 'draft', number: 2, namespace: 'xpscapes-draft@1', agentSignature: sig1 },
          { bytes: grantBytes, signer },
          { person: alice, now, accepted },
        )
      ).status,
    ).toBe('invalid')

    // Self-vouch met, expired online met (> 30d), and salted withdrawal + named exclusion in isPath
    const badMet: Met = {
      v: 1,
      kind: 'met',
      issuer: alice.person,
      subject: alice.person,
      channel: 'in-person',
      issued: '2026-12-01T00:00:00Z',
      expires: '2027-01-01T00:00:00Z',
      salt,
    }
    const badMetBytes = encodePeople(badMet)
    expect(
      (
        await verifyMet(
          badMetBytes,
          { key: dev.publicKey, keylog: alice.head, signature: dev.sign(badMetBytes, PEOPLE_NS.met) },
          { issuer: alice, now },
        )
      ).status,
    ).toBe('invalid')

    // Online-only met NEVER counts toward sharedFriends
    expect(
      sharedFriends('stranger', new Set([alice.person]), [
        { issuer: alice.person, subject: 'stranger', channel: 'online' },
      ]),
    ).toEqual([])

    // Salted withdrawal & named-person exclusion in 2-hop discovery
    const okMet: Met = {
      v: 1,
      kind: 'met',
      issuer: alice.person,
      subject: bob.person,
      channel: 'in-person',
      issued: '2026-12-01T00:00:00Z',
      expires: '2027-02-01T00:00:00Z',
      salt,
    }
    const okMetBytes = encodePeople(okMet)
    const okMetId = await recordId('stmt1', okMetBytes)
    const wd: Withdraw = {
      v: 1,
      kind: 'withdraw',
      issuer: alice.person,
      sequence: 0,
      previous: null,
      withdrawn: [await saltedId(salt, okMetId)],
    }
    const wdBytes = encodePeople(wd)
    const wdCheck = await verifyWithdraw(
      wdBytes,
      { key: dev.publicKey, keylog: alice.head, signature: dev.sign(wdBytes, PEOPLE_NS.withdraw) },
      alice,
    )
    expect(wdCheck.status).toBe('valid')
    const metAfterWd = await verifyMet(
      okMetBytes,
      { key: dev.publicKey, keylog: alice.head, signature: dev.sign(okMetBytes, PEOPLE_NS.met) },
      { issuer: alice, now, withdrawn: wdCheck.withdrawn },
    )
    expect(metAfterWd.status).toBe('withdrawn')

    const stalker = 'person:stalker'
    const dAB: Discovery = {
      v: 1,
      kind: 'discovery',
      person: alice.person,
      peer: bob.person,
      exclude: [],
      salt,
      expires: '2027-01-01T00:00:00Z',
    }
    const dBA: Discovery = {
      v: 1,
      kind: 'discovery',
      person: bob.person,
      peer: alice.person,
      exclude: [await saltedId(salt, stalker)],
      salt,
      expires: '2027-01-01T00:00:00Z',
    }
    const dABBytes = encodePeople(dAB)
    expect(
      (
        await verifyDiscovery(
          dABBytes,
          { key: dev.publicKey, keylog: alice.head, signature: dev.sign(dABBytes, PEOPLE_NS.discovery) },
          { person: alice, now },
        )
      ).status,
    ).toBe('valid')
    expect(await isPath(alice.person, bob.person, stalker, { consents: [dAB, dBA], metInPerson: () => true })).toBe(
      false,
    )
    expect(
      await isPath(alice.person, bob.person, 'person:friend', { consents: [dAB, dBA], metInPerson: () => true }),
    ).toBe(true)

    // 1,000-draft Sybil flood vs 1 quiet human friend: flooder gets <= 1 slot, quiet friend is NOT starved!
    const offers: Offer[] = []
    for (let i = 0; i < 1000; i++) {
      offers.push({ id: `flood-${i}`, author: 'sybil-spammer', route: 'introducer-noisy', at: 10_000 + i })
    }
    offers.push({ id: 'quiet-art', author: 'quiet-artist', route: 'introducer-quiet', at: 500 })
    offers.push({ id: 'debut-1', author: 'newcomer-1', route: 'showcase', at: 100 })
    const view = choose(offers, {
      perIntroducer: 2,
      slots: 6,
      showcase: 2,
      mutedAuthors: new Set(),
      mutedRoutes: new Set(),
    })
    expect(view.introduced.filter((o) => o.author === 'sybil-spammer').length).toBe(1)
    expect(view.introduced.some((o) => o.id === 'quiet-art')).toBe(true)
    expect(view.showcase.map((o) => o.id)).toEqual(['debut-1'])
  })

  it('7. Neutralizes packaged SVG script XSS, foreign screen script injection & constrained grammar injection', async () => {
    // SVG with embedded <script> becomes opaque data: URL, never a blob: URL
    const xssSvg = enc.encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>window.pwn=1</script><rect width="10" height="10"/></svg>',
    )
    const pkg = await pack(
      new Map([
        ['scape.pal', enc.encode('(scape "SVG Test" :language 2)')],
        ['content/icon.svg', xssSvg],
      ]),
    )
    const view = playback(await unpack(pkg.data, pkg.id))
    try {
      expect(view.snapshot.media.icon?.url).toMatch(/^data:image\/svg\+xml;base64,/)
      expect(view.snapshot.media.icon?.url).not.toMatch(/^blob:/)
    } finally {
      view.close()
    }

    // Foreign screen rejects inline <script>, unreviewed external module, and path traversal
    await expect(
      screenFrame(
        'public/screens/demo/index.html',
        new Map([['public/screens/demo/index.html', enc.encode('<script>alert(1)</script>')]]),
        new Set(),
      ),
    ).rejects.toThrow()
    await expect(
      screenFrame(
        'public/screens/demo/index.html',
        new Map([
          ['public/screens/demo/index.html', enc.encode('<script type="module" src="./app.js"></script>')],
          ['public/screens/demo/app.js', enc.encode('console.log("unreviewed")')],
        ]),
        new Set(),
      ),
    ).rejects.toThrow(/reviewed/i)
    await expect(screenFrame('public/screens/../escape/index.html', new Map(), new Set())).rejects.toThrow()

    // Constrained grammar rejects oversized payloads, unknown ops, extra fields, and non-finite outputs
    expect(() => checkGrammar(' '.repeat(40_000), 'number', 2)).toThrow(/size/i)
    expect(() => checkGrammar(JSON.stringify(['eval', 'process.exit(1)']), 'number', 2)).toThrow(/grammar/i)
    expect(() => checkGrammar(JSON.stringify([{ layer: 'glow', evilExtra: 1 }]), 'picture', 2)).toThrow(/grammar/i)
    expect(() => checkGrammar(JSON.stringify(['/', 1, 0]), 'number', 2)).toThrow(/finite/i)
  })

  it('8. Meets performance budgets across 386-blob corpus codec, 2,000-offer attention ranking, and 256 KiB PQ vault', () => {
    // 1. All 386 real .pal blobs encode/decode round-trip in < 500 ms
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as { blobs: Record<string, string> }
    const t0 = performance.now()
    for (const src of Object.values(corpus.blobs)) {
      const bytes = encodeCanonical(astToCanonical(parse(src, { language: 1 })))
      decodeCanonical(bytes)
    }
    expect(performance.now() - t0).toBeLessThan(500)

    // 2. 2,000 offers across 50 introducers ranked by choose() in < 100 ms
    const offers: Offer[] = Array.from({ length: 2000 }, (_, i) => ({
      id: `work-${i}`,
      author: `author-${i % 200}`,
      route: i < 1000 ? 'flood-hub' : `friend-${i % 50}`,
      at: i,
    }))
    const t1 = performance.now()
    const ranked = choose(offers, {
      perIntroducer: 2,
      slots: 20,
      showcase: 4,
      mutedAuthors: new Set(),
      mutedRoutes: new Set(),
    })
    expect(performance.now() - t1).toBeLessThan(100)
    expect(ranked.introduced.length).toBe(20)

    // 3. 256 KiB hybrid ML-KEM-1024 + X25519 STREAM seal + open in < 250 ms
    const kp = generateVaultKeyPair('hybrid-mlkem1024-x25519@1')
    const buf = new Uint8Array(256 * 1024)
    const t2 = performance.now()
    const sealed = sealVaultObject(buf, [kp.publicKey])
    const opened = openVaultObject(sealed.ciphertextBlob, sealed.keyEnvelope, kp)
    expect(performance.now() - t2).toBeLessThan(250)
    expect(opened.byteLength).toBe(buf.byteLength)
  })
})
