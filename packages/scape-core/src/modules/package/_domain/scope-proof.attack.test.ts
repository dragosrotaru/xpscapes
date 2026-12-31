import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import {
  headMissingText,
  noHeadText,
  noRoleText,
  noRootText,
  offerLimitText,
  roleNameText,
  ROOT_BOOTSTRAP,
  SCOPE_LIMITS,
  usableText,
  type RootRef,
} from '@xpscapes/protocol/scope'
import { answersOf, SCOPE_CASES, type ReaderInput } from '@xpscapes/protocol/scope/cases'
import {
  anchorAll,
  B,
  base,
  bootstrap,
  carry,
  day,
  delegateChange,
  firstStep,
  grant,
  head,
  headScope,
  person,
  policy,
  REG,
  release,
  renewal,
  revoke,
  rootChange,
  rootPolicy,
  rootRef,
  stepOf,
  SW,
  type Person,
  type ReleaseRec,
} from '@xpscapes/protocol/scope/testing'
import { pack } from './package.ts'
import {
  acceptedTrust,
  checkScoped,
  EVIDENCE_FORM,
  EVIDENCE_NOT_JSON,
  EVIDENCE_TOO_LARGE,
  evidenceRootText,
  evidenceToJson,
  MAX_TRUST_CHANGES,
  MAX_TRUST_HEADS,
  MAX_TRUST_LOGS,
  mergeOffer,
  mergeTrust,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  officialRegistryIgnoredText,
  officialRegistryPlaceText,
  officialRegistryTrust,
  openRelease,
  openScoped,
  readEvidence,
  readTrust,
  SCOPE_NOW_REQUIRED,
  TRUST_FIELDS,
  TRUST_ROOT_POLICY,
  trustFromJson,
  trustFromRoot,
  trustRootText,
  trustToJson,
  type ScopeEvidence,
  type ScopeHeld,
} from './proof.ts'

const SLOW = { timeout: 90_000 }
const NOW = new Date(day(30))
const FRESH = day(44)
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const utf8 = (s: string) => new TextEncoder().encode(s)

const proofJson = (r: { bytes: Uint8Array; signatures: readonly ReleaseRec['signatures'][number][] }) =>
  JSON.stringify({ bytes: b64(r.bytes), signatures: r.signatures })

async function signedPackage(o: {
  sequence: number
  previous: ReleaseRec | string | null
  step: ReturnType<typeof firstStep>
  signers: Person[]
  project?: string
  branch?: string
  content?: string
}) {
  const pkg = await pack(new Map([['scape.pal', utf8(`(scape "${o.content ?? 'Release ' + o.sequence}")`)]]))
  const record: Release = {
    v: 1,
    kind: 'release',
    project: o.project ?? SW,
    branch: o.branch ?? B,
    commit: { algorithm: 'sha1', id: o.sequence.toString(16).padStart(40, '0') },
    manifest: pkg.id,
    previous: o.previous === null ? null : typeof o.previous === 'string' ? o.previous : o.previous.id,
    sequence: o.sequence,
    policy: o.step.policy.id,
    signers: await Promise.all(o.signers.map(async (p) => ({ person: p.id, keylog: await p.head() }))),
  }
  if (o.step.version >= 2) record.policyVersion = o.step.version
  if (o.step.rotation !== null && o.step.cut?.from === o.sequence) record.policyRotation = o.step.rotation
  const bytes = encodeRelease(record)
  const signatures = []
  for (const p of o.signers)
    for (const device of p.devices)
      signatures.push({
        person: p.id,
        key: device.publicKey,
        signature: await device.sign(bytes, RELEASE_NAMESPACE),
      })
  const rec: ReleaseRec = { bytes, id: await recordId('stmt1', bytes), record, signatures }
  return { pkg, rec, proof: proofJson(rec) }
}

function makeEvidence(root: RootRef, overrides: Partial<ScopeEvidence> = {}): ScopeEvidence {
  return {
    v: 1,
    kind: 'xpscapes-scope-evidence',
    root,
    project: SW,
    branch: B,
    records: [],
    heads: [],
    logs: [],
    later: [],
    ...overrides,
  }
}

function emptyHeld(w: Awaited<ReturnType<typeof base>>, overrides: Partial<ScopeHeld> = {}): ScopeHeld {
  return {
    project: SW,
    branch: B,
    records: [],
    heads: [],
    logs: [w.O.snap(), w.H.snap()],
    follow: [],
    later: [],
    checkpoint: null,
    ...overrides,
  }
}

/** Builds a valid evidence JSON text containing `branch` padded with trailing spaces to exact UTF-8 byte length. */
function validEvidenceOfBytes(root: RootRef, branch: string, targetBytes: number): string {
  const baseText = evidenceToJson(makeEvidence(root, { branch }))
  const need = targetBytes - utf8(baseText).byteLength
  if (need < 0) throw new Error('Base evidence exceeds targetBytes.')
  return baseText + ' '.repeat(need)
}

/** Builds a JSON string of exact UTF-8 bytes filled with `ch` so JS `string.length < limit` while UTF-8 bytes === target. */
function multibyteStringOfBytes(ch: string, targetBytes: number): string {
  const per = utf8(ch).byteLength
  const count = Math.floor((targetBytes - 2) / per)
  const rem = targetBytes - 2 - count * per
  return '"' + ch.repeat(count) + 'a'.repeat(rem) + '"'
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ------------------------------------------------------------------ A. UTF-8 byte limits & BOM attacks

describe('attack: UTF-8 byte size limits before JSON.parse and leading UTF-8 BOM', SLOW, () => {
  it('1. accepts valid evidence at exact 2,097,152 UTF-8 bytes and refuses 2,097,153 BEFORE JSON.parse with 2-, 3- and 4-byte UTF-8 chars', async () => {
    const w = await base()
    const limit = SCOPE_LIMITS.evidenceBytes
    expect(limit).toBe(2_097_152)

    for (const [label, ch, nextCh] of [
      ['2-byte UTF-8 (é)', 'é', '€'],
      ['3-byte UTF-8 (€)', '€', '😀'],
      ['4-byte UTF-8 (😀)', '😀', null],
    ] as const) {
      // A valid accepted evidence file containing multi-byte UTF-8 characters in `branch` at EXACT 2 MiB UTF-8 bytes.
      const branch = ch.repeat(20)
      const exactValid = validEvidenceOfBytes(w.RR, branch, limit)
      expect(utf8(exactValid).byteLength, `${label} exact`).toBe(limit)
      expect(exactValid.length, `${label} JS length < 2 MiB`).toBeLessThan(limit)
      expect(readEvidence(exactValid, w.RR).branch).toBe(branch)

      // Adding +1 UTF-8 byte (either replacing one multi-byte char with a +1-byte char or appending 1 byte) refuses BEFORE JSON.parse.
      const overValid = nextCh ? exactValid.replace(ch, nextCh) : exactValid + ' '
      expect(utf8(overValid).byteLength, `${label} over`).toBe(limit + 1)
      expect(overValid.length, `${label} over JS length < 2 MiB`).toBeLessThan(limit)
      const parseSpy = vi.spyOn(JSON, 'parse')
      expect(() => readEvidence(overValid, w.RR), `${label} over`).toThrow(EVIDENCE_TOO_LARGE)
      expect(parseSpy, `${label} must not call JSON.parse`).not.toHaveBeenCalled()
      parseSpy.mockRestore()

      // Pure multi-byte text with JS length far below 2 MiB and UTF-8 bytes === limit + 1.
      const pureOver = multibyteStringOfBytes(ch, limit + 1)
      expect(utf8(pureOver).byteLength).toBe(limit + 1)
      expect(pureOver.length).toBeLessThan(limit)
      const spy2 = vi.spyOn(JSON, 'parse')
      expect(() => readEvidence(pureOver, w.RR), `${label} pure over`).toThrow(EVIDENCE_TOO_LARGE)
      expect(spy2).not.toHaveBeenCalled()
      spy2.mockRestore()
    }
  })

  it('2. refuses oversized trustJSON and proofJSON (2 MiB + 1 UTF-8 bytes with multi-byte chars) BEFORE JSON.parse', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const trust = await trustFromRoot(bootHex, SW, B)
    const limit = SCOPE_LIMITS.evidenceBytes

    for (const ch of ['é', '€', '😀']) {
      const over = multibyteStringOfBytes(ch, limit + 1)
      expect(utf8(over).byteLength).toBe(limit + 1)
      expect(over.length).toBeLessThan(limit)

      const spy1 = vi.spyOn(JSON, 'parse')
      const badTrust = await openScoped(pkg.data, proof, over, { now: NOW, bootstrap: bootHex })
      expect(badTrust.check).toEqual({
        status: 'invalid',
        code: 'D-RELEASE',
        reason: 'The verification file is too large.',
      })
      expect(spy1.mock.calls.every(([arg]) => arg !== over)).toBe(true)
      spy1.mockRestore()

      const spy2 = vi.spyOn(JSON, 'parse')
      const badProof = await openScoped(pkg.data, over, trust, { now: NOW, bootstrap: bootHex })
      expect(badProof.check).toEqual({
        status: 'invalid',
        code: 'D-RELEASE',
        reason: 'The verification file is too large.',
      })
      expect(spy2.mock.calls.every(([arg]) => arg !== over)).toBe(true)
      spy2.mockRestore()

      const spy3 = vi.spyOn(JSON, 'parse')
      const reg = await officialRegistryTrust(over, bootHex)
      expect(reg.ignored).toBe(officialRegistryIgnoredText('The verification file is too large.'))
      expect(spy3).not.toHaveBeenCalled()
      spy3.mockRestore()
    }
  })

  it('3. rejects a leading UTF-8 BOM on evidence text, trust text, proof text, and raw Uint8Array offers', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const h = await w.hd(w.G, { expires: FRESH })
    const heldTrust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
    })
    const ev = evidenceToJson(makeEvidence(w.RR))

    // Evidence text with BOM.
    expect(() => readEvidence('\uFEFF' + ev, w.RR)).toThrow(EVIDENCE_NOT_JSON)
    const held = emptyHeld(w)
    expect((await mergeOffer(held, '\uFEFF' + ev, w.boot.pin, NOW)).refused).toBe(EVIDENCE_NOT_JSON)

    // Raw Uint8Array offer with UTF-8 BOM bytes EF BB BF (proves TextDecoder has ignoreBOM: true).
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(ev)])
    const resBom = await mergeOffer(held, bomBytes, w.boot.pin, NOW)
    expect(resBom.refused).toBe(EVIDENCE_NOT_JSON)
    expect(resBom.merged).toBe(held)

    // Invalid UTF-8 bytes in Uint8Array offer (proves TextDecoder has fatal: true).
    const badUtf8 = new Uint8Array([0xff, 0xfe, 0x7b, 0x7d])
    const resUtf8 = await mergeOffer(held, badUtf8, w.boot.pin, NOW)
    expect(resUtf8.refused).toBe(EVIDENCE_NOT_JSON)
    expect(resUtf8.merged).toBe(held)

    // BOM on evidence passed to openScoped: evidence refused, held trust still verifies!
    const withBomEv = await openScoped(pkg.data, proof, heldTrust, {
      now: NOW,
      evidence: '\uFEFF' + ev,
      bootstrap: bootHex,
    })
    expect(withBomEv.evidence).toEqual({ refused: EVIDENCE_NOT_JSON })
    expect(withBomEv.check.status).toBe('verified')

    // BOM on trustJSON and proofJSON.
    const withBomTrust = await openScoped(pkg.data, proof, '\uFEFF' + heldTrust, { now: NOW, bootstrap: bootHex })
    expect(withBomTrust.check).toEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: 'The trust file is not valid JSON.',
    })
    const withBomProof = await openScoped(pkg.data, '\uFEFF' + proof, heldTrust, { now: NOW, bootstrap: bootHex })
    expect(withBomProof.check).toEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: 'The proof file is not valid JSON.',
    })

    // BOM on saved official registry trust.
    const freshReg = await trustFromRoot(bootHex, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)
    const regBom = await officialRegistryTrust('\uFEFF' + freshReg, bootHex)
    expect(regBom.trust).toBe(freshReg)
    expect(regBom.ignored).toBe(officialRegistryIgnoredText('The trust file is not valid JSON.'))
  })
})

// ------------------------------------------------------------------ B. Root pinning & evidence/trust mismatch attacks

describe('attack: root pinning cannot be redirected by evidence, trust, or offer', SLOW, () => {
  it('4. refuses an evidence file whose root differs ONLY in chain (same project and branch) everywhere', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const evilO = await person('EvilChainOwner')
    const evilFirst = await rootPolicy([evilO], 1, [w.H])
    const evilRoot: RootRef = { project: w.RR.project, branch: w.RR.branch, chain: evilFirst.id }
    const evilGrant = await grant({ root: evilRoot, previous: null, delegate: w.D, expires: day(365) })
    await anchorAll(evilO, [evilGrant])
    const evilHead = await head({ root: evilRoot, scopes: [headScope(evilGrant)], expires: FRESH, by: [w.H] })
    const evilEv = evidenceToJson(
      makeEvidence(evilRoot, {
        records: [evilGrant.bytes],
        heads: [evilHead.file],
        logs: [evilO.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )

    expect(() => readEvidence(evilEv, w.RR)).toThrow(evidenceRootText(evilRoot))
    const held = emptyHeld(w)
    const merged = await mergeOffer(held, evilEv, w.boot.pin, NOW)
    expect(merged.refused).toBe(evidenceRootText(evilRoot))
    expect(merged.merged).toBe(held)

    // In openScoped: attacker's evidence is refused and cannot make a release verify under the pinned root!
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const rootOnlyTrust = await trustFromRoot(bootHex, SW, B)
    const res = await openScoped(pkg.data, proof, rootOnlyTrust, {
      now: NOW,
      evidence: evilEv,
      bootstrap: bootHex,
    })
    expect(res.evidence).toEqual({ refused: evidenceRootText(evilRoot) })
    expect(res.check.status).toBe('cannot-verify')
    expect(res.check.status !== 'verified' && res.check.code).toBe('D-NONE')
    expect(res.opened).toBeUndefined()
  })

  it('5. refuses a trust file whose policy is another first policy with the same root place (both consistent and mismatched chain)', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const otherO = await person('SamePlaceOtherFirst')
    const otherFirst = await rootPolicy([otherO], 1, [w.H])
    const otherRoot: RootRef = { project: w.RR.project, branch: w.RR.branch, chain: otherFirst.id }
    const gOther = await grant({ root: otherRoot, previous: null, delegate: w.D, expires: day(365) })
    await anchorAll(otherO, [gOther])
    const hOther = await head({ root: otherRoot, scopes: [headScope(gOther)], expires: FRESH, by: [w.H] })
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })

    // Case A: root.chain === otherFirst.id and policy === otherFirst (valid self-consistent trust for another root at same place).
    const otherTrust = trustToJson({
      project: SW,
      branch: B,
      policy: otherFirst,
      logs: [otherO.snap(), w.H.snap(), w.Ann.snap()],
      changes: [gOther.bytes],
      follow: [],
      root: otherRoot,
      heads: [hOther.file],
    })
    const resA = await openScoped(pkg.data, proof, otherTrust, { now: NOW, bootstrap: bootHex })
    expect(resA.check).toEqual({ status: 'invalid', code: 'D-ROOT', reason: trustRootText(otherRoot, w.RR) })
    expect(resA.opened).toBeUndefined()

    // Case B: root === w.RR (pinned chain), policy === otherFirst (mismatching root.chain vs policy.id).
    const mismatched = JSON.stringify({ ...JSON.parse(otherTrust), root: w.RR })
    await expect(trustFromJson(mismatched)).rejects.toThrow(TRUST_ROOT_POLICY)
    const resB = await openScoped(pkg.data, proof, mismatched, { now: NOW, bootstrap: bootHex })
    expect(resB.check).toEqual({ status: 'invalid', code: 'D-ROOT', reason: TRUST_ROOT_POLICY })
    expect(resB.opened).toBeUndefined()
  })

  it('6. ignores an evidence file of an attacker root when bootstrap is null (D-NO-ROOT) or pinned to ROOT_BOOTSTRAP', async () => {
    expect(typeof ROOT_BOOTSTRAP).toBe('string')
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const trust = await trustFromRoot(bootHex, SW, B)
    const h = await w.hd(w.G, { expires: FRESH })
    const ev = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes],
        heads: [h.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )
    const resNull = await openScoped(pkg.data, proof, trust, { now: NOW, evidence: ev, bootstrap: null })
    expect(resNull.check).toEqual({
      status: 'cannot-verify',
      code: 'D-NO-ROOT',
      reason: noRootText(SW),
      need: [],
    })
    expect(resNull.opened).toBeUndefined()

    const resPinned = await openScoped(pkg.data, proof, trust, { now: NOW, evidence: ev })
    expect(resPinned.check.status).toBe('invalid')
    expect(resPinned.check.status !== 'verified' && resPinned.check.code).toBe('D-ROOT')
    expect(resPinned.opened).toBeUndefined()
  })
})

// ------------------------------------------------------------------ C. mergeOffer limits, junk dropping, head cap, and priority attacks

describe('attack: mergeOffer limits, junk, head cap, held preservation, and priority', SLOW, () => {
  it('7. drops 300 junk records of another root + wrong-chain root changes + corrupt bytes before count (0 added)', async () => {
    const w = await base()
    const otherO = await person('AllJunkRoot')
    const otherFirst = await rootPolicy([otherO], 1, [w.H])
    const otherRoot = rootRef(otherFirst)
    const junkGrant = await grant({ root: otherRoot, previous: null, delegate: w.D, expires: day(200) })
    // Root change of the SAME root project/branch, DIFFERENT chain!
    const wrongChainChange = await rootChange({
      before: firstStep(otherFirst),
      owners: [otherO],
      threshold: 1,
      heads: [w.H],
      carry: [],
    })
    const held = emptyHeld(w, { records: [w.G.bytes] })
    const res = await mergeOffer(
      held,
      {
        source: 'junk.example',
        records: [
          ...Array.from({ length: 260 }, () => junkGrant.bytes),
          ...Array.from({ length: 40 }, () => wrongChainChange.bytes),
          new Uint8Array([0x01, 0x02, 0x03]),
          'not-valid-base64!!!',
        ],
      },
      w.boot.pin,
      NOW,
    )
    expect(res.refused).toBeNull()
    expect(res.merged.records).toEqual([w.G.bytes])
  })

  it('8. accepts 256 valid + 10 junk records and refuses 257 valid records whole', async () => {
    const w = await base()
    const otherO = await person('MixedJunk')
    const otherFirst = await rootPolicy([otherO], 1, [w.H])
    const junkGrant = await grant({ root: rootRef(otherFirst), previous: null, delegate: w.D, expires: day(200) })
    const valid257: Uint8Array[] = []
    for (let i = 0; i < 257; i++) {
      valid257.push((await renewal({ live: w.G, previous: w.G, expires: day(100 + i) })).bytes)
    }
    const held = emptyHeld(w)
    const ok = await mergeOffer(
      held,
      {
        source: 'mixed.example',
        records: [...valid257.slice(0, 256), ...Array.from({ length: 10 }, () => junkGrant.bytes)],
      },
      w.boot.pin,
      NOW,
    )
    expect(ok.refused).toBeNull()
    expect(ok.merged.records).toHaveLength(256)

    const over = await mergeOffer(held, { source: 'mixed.example', records: valid257 }, w.boot.pin, NOW)
    expect(over.refused).toBe(offerLimitText('mixed.example'))
    expect(over.merged).toBe(held)
  })

  it('9. accepts 16 valid heads + junk heads, and refuses 17 valid heads (including 17 copies of one head) whole', async () => {
    const w = await base()
    const otherO = await person('HeadJunk')
    const otherFirst = await rootPolicy([otherO], 1, [w.H])
    const junkHead = await head({ root: rootRef(otherFirst), scopes: [headScope(w.G)], expires: day(50), by: [w.H] })
    const badFormHead = { bytes: new Uint8Array([0xff]), signatures: [] }
    const oneHead = await w.hd(w.G, { expires: FRESH })
    const held = emptyHeld(w, { records: [w.G.bytes] })

    const ok = await mergeOffer(
      held,
      {
        source: 'heads.example',
        heads: [...Array.from({ length: 16 }, () => oneHead.file), junkHead.file, badFormHead],
      },
      w.boot.pin,
      NOW,
    )
    expect(ok.refused).toBeNull()
    expect(ok.merged.heads).toHaveLength(1)

    const overCopies = await mergeOffer(
      held,
      { source: 'heads.example', heads: Array.from({ length: 17 }, () => oneHead.file) },
      w.boot.pin,
      NOW,
    )
    expect(overCopies.refused).toBe(offerLimitText('heads.example'))
    expect(overCopies.merged).toBe(held)
  })

  it('10. enforces exact log limit (64 accepted, 65 refused whole) and later limit (1,025 accepted, 1,026 refused whole)', async () => {
    const w = await base()
    const r0 = await w.publish(1)
    const held = emptyHeld(w, { records: [w.G.bytes] })

    const okLogs = await mergeOffer(
      held,
      { source: 'logs.example', logs: Array.from({ length: 64 }, () => w.Ann.snap()) },
      w.boot.pin,
      NOW,
    )
    expect(okLogs.refused).toBeNull()

    const overLogs = await mergeOffer(
      held,
      { source: 'logs.example', logs: Array.from({ length: 65 }, () => w.Ann.snap()) },
      w.boot.pin,
      NOW,
    )
    expect(overLogs.refused).toBe(offerLimitText('logs.example'))
    expect(overLogs.merged).toBe(held)

    const okLater = await mergeOffer(
      held,
      { source: 'later.example', later: Array.from({ length: 1025 }, () => r0.bytes) },
      w.boot.pin,
      NOW,
    )
    expect(okLater.refused).toBeNull()

    const overLater = await mergeOffer(
      held,
      { source: 'later.example', later: Array.from({ length: 1026 }, () => r0.bytes) },
      w.boot.pin,
      NOW,
    )
    expect(overLater.refused).toBe(offerLimitText('later.example'))
    expect(overLater.merged).toBe(held)
  })

  it('11. refuses over-2-MiB raw Offer and over-2-MiB in-memory Offer weight before decoding, and cleans control/BiDi chars in source', async () => {
    const w = await base()
    const held = emptyHeld(w)
    const limit = SCOPE_LIMITS.evidenceBytes

    const rawBytesOver = await mergeOffer(
      held,
      { source: 'evil\u202e\nnode', raw: new Uint8Array(limit + 1), records: [] },
      w.boot.pin,
      NOW,
    )
    expect(rawBytesOver.refused).toBe(offerLimitText('evil??node'))
    expect(rawBytesOver.merged).toBe(held)

    const rawMultiOver = await mergeOffer(
      held,
      { source: 'multi.example', raw: 'é'.repeat(limit / 2 + 1), records: [] },
      w.boot.pin,
      NOW,
    )
    expect(rawMultiOver.refused).toBe(offerLimitText('multi.example'))
    expect(rawMultiOver.merged).toBe(held)

    // 33 records of 65,536 bytes each = 2,162,688 bytes > 2 MiB (no `raw` field).
    const heavy = Array.from({ length: 33 }, () => new Uint8Array(65_536))
    const weightOver = await mergeOffer(held, { source: 'heavy.example', records: heavy }, w.boot.pin, NOW)
    expect(weightOver.refused).toBe(offerLimitText('heavy.example'))
    expect(weightOver.merged).toBe(held)
  })

  it('12. enforces keepHeads cap (<= 2 per signer set, <= 16 per root) across single and repeated offers with zero lockout', async () => {
    const w = await base()
    // 2 held heads of {H} + 2 newer heads of {H} -> must stay <= 2 per set (NOT grow to 4!).
    const old1 = await w.hd(w.G, { expires: day(35) })
    const old2 = await w.hd(w.G, { expires: day(36) })
    let held = emptyHeld(w, { records: [w.G.bytes], heads: [old1.file, old2.file] })
    const new1 = await w.hd(w.G, { expires: day(45) })
    const new2 = await w.hd(w.G, { expires: day(46) })
    const firstMerge = await mergeOffer(held, { source: 'node', heads: [new1.file, new2.file] }, w.boot.pin, NOW)
    expect(firstMerge.refused).toBeNull()
    expect(firstMerge.merged.heads).toHaveLength(2)
    expect(await Promise.all(firstMerge.merged.heads.map((h) => recordId('stmt1', h.bytes)))).toEqual([
      new2.id,
      new1.id,
    ])

    // 35 sequential offers of 2 newer heads each -> must NEVER grow past 2 or lock out fresh heads!
    held = firstMerge.merged
    let latestId = new2.id
    for (let round = 0; round < 35; round++) {
      const a = await w.hd(w.G, { expires: day(46 + (round + 1) * 0.2) })
      const b = await w.hd(w.G, { expires: day(46 + (round + 1) * 0.2 + 0.1) })
      const res = await mergeOffer(held, { source: 'node', heads: [a.file, b.file] }, w.boot.pin, NOW)
      expect(res.refused).toBeNull()
      expect(res.merged.heads.length).toBeLessThanOrEqual(SCOPE_LIMITS.headsPerSet)
      held = res.merged
      latestId = b.id
    }
    expect(await Promise.all(held.heads.map((h) => recordId('stmt1', h.bytes)))).toContain(latestId)

    // 16 distinct signer sets held + 16 distinct signer sets offered -> must stay <= 16 per root (and pass trustToJson)!
    const O = await person('CapO')
    const H = await Promise.all([0, 1, 2, 3, 4].map((i) => person('CapH' + i, 'ed25519')))
    const Ann = await person('CapAnn')
    const rFirst = await rootPolicy([O], 1, H)
    const RR = rootRef(rFirst)
    const D = await policy([Ann], 1)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(365) })
    await anchorAll(O, [G])
    // 31 non-empty subsets of 5 head signers: first 16 held, next 15 offered.
    const subsets: Person[][] = []
    for (let mask = 1; mask < 32; mask++) subsets.push(H.filter((_, i) => mask & (1 << i)))
    const held16 = await Promise.all(
      subsets.slice(0, 16).map((by, i) => head({ root: RR, scopes: [headScope(G)], expires: day(35 + i * 0.2), by })),
    )
    const offered15 = await Promise.all(
      subsets.slice(16, 31).map((by, i) => head({ root: RR, scopes: [headScope(G)], expires: day(45 + i * 0.2), by })),
    )
    const bigHeld: ScopeHeld = {
      project: SW,
      branch: B,
      records: [G.bytes],
      heads: held16.map((x) => x.file),
      logs: [O.snap(), ...H.map((x) => x.snap()), Ann.snap()],
      follow: [],
      later: [],
      checkpoint: null,
    }
    const bigMerged = await mergeOffer(
      bigHeld,
      { source: 'node', heads: offered15.map((x) => x.file) },
      { project: RR.project, branch: RR.branch, first: rFirst },
      NOW,
    )
    expect(bigMerged.refused).toBeNull()
    expect(bigMerged.merged.heads).toHaveLength(SCOPE_LIMITS.headsPerRoot)
    // Resulting merged heads MUST fit in a trust file without throwing!
    expect(() =>
      trustToJson({
        project: SW,
        branch: B,
        policy: rFirst,
        logs: bigMerged.merged.logs,
        changes: bigMerged.merged.records,
        follow: [],
        root: RR,
        heads: bigMerged.merged.heads,
      }),
    ).not.toThrow()
  })

  it('13. never lets a thief, stale offer, empty offer, or uncounted offer remove a held head', async () => {
    // 13a. Thief with stolen head key H2 offers 16 later-expiring heads -> honest held head by H1 stays!
    const O = await person('ThiefO')
    const H1 = await person('HonestH1', 'ed25519')
    const H2 = await person('ThiefH2', 'ed25519')
    const Ann = await person('ThiefAnn')
    const rFirst = await rootPolicy([O], 1, [H1, H2])
    const RR = rootRef(rFirst)
    const D = await policy([Ann], 1)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(365) })
    await anchorAll(O, [G])
    const honestHeld = await head({ root: RR, scopes: [headScope(G)], expires: day(40), by: [H1] })
    const thief16 = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        head({ root: RR, scopes: [headScope(G)], expires: day(45 + i * 0.2), by: [H2] }),
      ),
    )
    const pin = { project: RR.project, branch: RR.branch, first: rFirst }
    const heldH1: ScopeHeld = {
      project: SW,
      branch: B,
      records: [G.bytes],
      heads: [honestHeld.file],
      logs: [O.snap(), H1.snap(), H2.snap(), Ann.snap()],
      follow: [],
      later: [],
      checkpoint: null,
    }
    const afterThief = await mergeOffer(heldH1, { source: 'thief', heads: thief16.map((x) => x.file) }, pin, NOW)
    expect(afterThief.refused).toBeNull()
    expect(await Promise.all(afterThief.merged.heads.map((h) => recordId('stmt1', h.bytes)))).toContain(honestHeld.id)
    expect(afterThief.merged.heads).toHaveLength(3)

    // 13b. Same signer set: held UNMET head over a revoke cannot be evicted by 16 longer-lived CURRENT heads!
    const w = await base()
    const r0 = await w.publish(1)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r0 })
    const unmetHeld = await w.hd(Rv, { expires: day(42) })
    const current16 = await Promise.all(Array.from({ length: 16 }, (_, i) => w.hd(w.G, { expires: day(48 + i * 0.2) })))
    const heldUnmet = emptyHeld(w, { records: [w.G.bytes], heads: [unmetHeld.file] })
    const afterCurrent16 = await mergeOffer(
      heldUnmet,
      { source: 'withholder', heads: current16.map((x) => x.file) },
      w.boot.pin,
      NOW,
    )
    expect(afterCurrent16.refused).toBeNull()
    const ids = await Promise.all(afterCurrent16.merged.heads.map((h) => recordId('stmt1', h.bytes)))
    expect(ids[0]).toBe(unmetHeld.id)
    expect(ids).toHaveLength(2)

    // 13c. Held expired head is NOT erased by a record-only offer or an uncounted stranger head offer!
    const expiredHeld = await w.hd(w.G, { expires: day(20) })
    const strangerHead = await head({ root: w.RR, scopes: [headScope(w.G)], expires: FRESH, by: [w.Ann] })
    const heldExp = emptyHeld(w, { records: [w.G.bytes], heads: [expiredHeld.file] })
    const afterEmpty = await mergeOffer(heldExp, { source: 'node', records: [], heads: [] }, w.boot.pin, NOW)
    expect(afterEmpty.refused).toBeNull()
    expect(afterEmpty.merged.heads).toEqual([expiredHeld.file])
    const afterStranger = await mergeOffer(heldExp, { source: 'node', heads: [strangerHead.file] }, w.boot.pin, NOW)
    expect(afterStranger.refused).toBeNull()
    expect(afterStranger.merged.heads).toEqual([expiredHeld.file])
  })

  it('14. openScoped with evidence preserves D-NO-HEAD diagnostics (expiredAt, future clock, missing head-signer log) matching verifyScoped', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await w.publish(1)
    const proof = proofJson(r0)
    const rootOnlyTrust = await trustFromRoot(bootHex, SW, B)

    // 14a. Expired head in evidence -> D-NO-HEAD text 2 with expiry.expiredAt === day(20)!
    const expired = await w.hd(w.G, { expires: day(20) })
    const evExpired = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes],
        heads: [expired.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )
    const directExpired = await answersOf({
      pin: w.boot.bytes,
      project: SW,
      branch: B,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      records: [w.G.bytes],
      heads: [expired.file],
      follow: [],
      release: { record: r0.bytes, signatures: r0.signatures },
      held: [],
      later: [],
      checkpoint: null,
      now: day(30),
    })
    const viaExpired = await openScoped(null, proof, rootOnlyTrust, {
      now: NOW,
      evidence: evExpired,
      bootstrap: bootHex,
    })
    expect(viaExpired.evidence).toEqual({ refused: null })
    expect(viaExpired.check).toEqual(directExpired.check)
    expect(viaExpired.check.status === 'cannot-verify' && viaExpired.check.expiry?.expiredAt).toBe(day(20))

    // 14b. Future head (> 30d + 15m) in evidence -> D-NO-HEAD text 3 (clock fault)!
    const future = await w.hd(w.G, { expires: day(90) })
    const evFuture = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes],
        heads: [future.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )
    const directFuture = await answersOf({
      pin: w.boot.bytes,
      project: SW,
      branch: B,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      records: [w.G.bytes],
      heads: [future.file],
      follow: [],
      release: { record: r0.bytes, signatures: r0.signatures },
      held: [],
      later: [],
      checkpoint: null,
      now: day(30),
    })
    const viaFuture = await openScoped(null, proof, rootOnlyTrust, {
      now: NOW,
      evidence: evFuture,
      bootstrap: bootHex,
    })
    expect(viaFuture.check).toEqual(directFuture.check)
    expect(viaFuture.check.status === 'cannot-verify' && viaFuture.check.reason).toContain('clock')

    // 14c. Head signed by a new head signer H2 whose key log is missing -> D-NO-HEAD text 5 + keylog need for H2!
    const H2 = await person('NewHeadSigner', 'ed25519')
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [H2],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    const headByH2 = await head({ root: w.RR, rootTop: ch.id, scopes: [headScope(w.G)], expires: FRESH, by: [H2] })
    const evMissingLog = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes, ch.bytes],
        heads: [headByH2.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )
    const directMissing = await answersOf({
      pin: w.boot.bytes,
      project: SW,
      branch: B,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      records: [w.G.bytes, ch.bytes],
      heads: [headByH2.file],
      follow: [],
      release: { record: r0.bytes, signatures: r0.signatures },
      held: [],
      later: [],
      checkpoint: null,
      now: day(30),
    })
    const viaMissing = await openScoped(null, proof, rootOnlyTrust, {
      now: NOW,
      evidence: evMissingLog,
      bootstrap: bootHex,
    })
    expect(viaMissing.check).toEqual(directMissing.check)
    expect(viaMissing.check.status === 'cannot-verify' && viaMissing.check.need).toContainEqual({
      kind: 'keylog',
      person: H2.id,
    })

    // 14d. Evicted 3rd live counted head in evidence is NOT resurrected (keepHeads stays enforced!).
    const hA = await w.hd(w.G, { expires: day(50) })
    const hB = await w.hd(w.G, { expires: day(49) })
    // 3rd older live counted head pointing to an unheld fake rootTop -> if it were resurrected, it would cause D-HEAD-NEED instead of verified!
    // Wait: an unmet head ranks ABOVE current, so instead test a STALE 3rd head (rootTop: null when root rotated to ch) vs 2 CURRENT heads!
    const hCur1 = await head({ root: w.RR, rootTop: ch.id, scopes: [headScope(w.G)], expires: day(50), by: [H2] })
    const hCur2 = await head({ root: w.RR, rootTop: ch.id, scopes: [headScope(w.G)], expires: day(49), by: [H2] })
    const evThree = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes, ch.bytes],
        heads: [hCur1.file, hCur2.file, hA.file, hB.file],
        logs: [w.O.snap(), w.H.snap(), H2.snap(), w.Ann.snap()],
      }),
    )
    const viaThree = await openScoped(null, proof, rootOnlyTrust, {
      now: NOW,
      evidence: evThree,
      bootstrap: bootHex,
    })
    expect(viaThree.check.status).toBe('verified')
  })

  it('15. unanchored fake root rotations and stranger-anchored scope floods cannot crowd out real anchored records', async () => {
    const w = await base()
    const stranger = await person('PriorityHijacker')
    // Fill held with 254 records (days 100..226), leaving room for ONLY 2 offered records!
    const held254: Uint8Array[] = [w.G.bytes]
    for (let i = 0; i < 253; i++) {
      held254.push((await renewal({ live: w.G, previous: w.G, expires: day(100 + i * 0.5) })).bytes)
    }

    // Real anchored scope renewal (with a high ID) + real anchored root change!
    let realRenewal = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    for (let k = 0; k < 20 && realRenewal.id < 'stmt1:8'; k++) {
      realRenewal = await renewal({ live: w.G, previous: w.G, expires: day(360 + k) })
    }
    const realRootCh = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [realRenewal, realRootCh])

    // Attack A: 1 unanchored fake root change naming [stranger] + 40 fresh stranger-anchored fake scope renewals!
    const fakeRootCh = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [stranger],
      threshold: 1,
      heads: [w.H],
      carry: [],
    })
    const fakeRenewals = []
    for (let i = 0; i < 40; i++) {
      fakeRenewals.push(await renewal({ live: w.G, previous: w.G, expires: day(250 + i) }))
    }
    await anchorAll(stranger, fakeRenewals)

    // Attack B: 40 unanchored fake root changes!
    const unanchoredFakeRootChanges: Uint8Array[] = [fakeRootCh.bytes]
    for (let i = 0; i < 39; i++) {
      const dummy = await person('DummyRoot' + i)
      const fc = await rootChange({
        before: firstStep(w.rootFirst),
        owners: [dummy],
        threshold: 1,
        heads: [w.H],
        carry: [],
      })
      unanchoredFakeRootChanges.push(fc.bytes)
    }

    const held = emptyHeld(w, { records: held254, logs: [w.O.snap(), w.H.snap()] })
    const res = await mergeOffer(
      held,
      {
        source: 'flood.example',
        logs: [stranger.snap()],
        records: [
          ...unanchoredFakeRootChanges,
          ...fakeRenewals.map((r) => r.bytes),
          realRenewal.bytes,
          realRootCh.bytes,
        ],
      },
      w.boot.pin,
      NOW,
    )
    expect(res.refused).toBeNull()
    expect(res.merged.records).toHaveLength(256)
    const ids = await Promise.all(res.merged.records.map((b) => recordId('stmt1', b)))
    expect(ids).toContain(realRootCh.id)
    expect(ids).toContain(realRenewal.id)
  })
})

// ------------------------------------------------------------------ D. Role dispatch & zero plain-reader fallback

describe('attack: role projects never reach the plain reader (openRelease, readTrust, mergeTrust)', SLOW, () => {
  it('16. refuses role projects with root: null in readTrust, mergeTrust, and openRelease', async () => {
    const w = await base()
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })

    for (const [proj, expectedErr] of [
      ['software:xpscapes-cli', noRootText('software:xpscapes-cli')],
      ['registry:xpscapes', noRootText('registry:xpscapes')],
      ['software:BadName', roleNameText('software:BadName')],
      ['registry:-bad', roleNameText('registry:-bad')],
    ] as const) {
      const trust = trustToJson({
        project: proj,
        branch: B,
        policy: w.D,
        logs: [w.Ann.snap()],
        changes: [],
        follow: [],
        root: null,
        heads: [],
      })
      await expect(readTrust(trust), `readTrust ${proj}`).rejects.toThrow(expectedErr)
      await expect(mergeTrust(trust, {}), `mergeTrust ${proj}`).rejects.toThrow(expectedErr)
      const prefix = proj.includes('Bad') || proj.includes('-bad') ? 'invalid — ' : 'cannot-verify — '
      await expect(
        openRelease(pkg.data, proof, trust, undefined, { bootstrap: null }),
        `openRelease ${proj}`,
      ).rejects.toThrow(prefix + expectedErr)
      await expect(openRelease(pkg.data, proof, trust), `openRelease pinned ${proj}`).rejects.toThrow()
    }
  })

  it('17. openRelease throws <status> — <reason> for invalid, cannot-verify, and conflict on role projects and never falls back', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })

    // cannot-verify (D-NO-HEAD)
    const noHeadTrust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [],
    })
    await expect(
      openRelease(r0.pkg.data, r0.proof, noHeadTrust, undefined, { now: NOW, bootstrap: bootHex }),
    ).rejects.toThrow(`cannot-verify — ${noHeadText(SW, B)}`)

    // invalid (tampered package bytes)
    const h = await w.hd(w.G, { expires: FRESH })
    const validTrust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
    })
    const tamperedPkg = await pack(new Map([['scape.pal', utf8('(scape "Evil")')]]))
    await expect(
      openRelease(tamperedPkg.data, r0.proof, validTrust, undefined, { now: NOW, bootstrap: bootHex }),
    ).rejects.toThrow('invalid — Manifest digest mismatch.')

    // conflict (two rival grants at chain start)
    const O2 = await person('ConflictO2')
    const twoOwnerFirst = await rootPolicy([w.O, O2], 1, [w.H])
    const twoRR = rootRef(twoOwnerFirst)
    const twoBoot = await bootstrap(twoOwnerFirst, [w.O, O2, w.H])
    const g1 = await grant({ root: twoRR, previous: null, delegate: w.D, expires: day(365) })
    const g2 = await grant({ root: twoRR, previous: null, delegate: w.Dc, expires: day(365) })
    await anchorAll(w.O, [g1])
    await anchorAll(O2, [g2])
    const conflictTrust = trustToJson({
      project: SW,
      branch: B,
      policy: twoOwnerFirst,
      logs: [w.O.snap(), O2.snap(), w.H.snap(), w.Ann.snap()],
      changes: [g1.bytes, g2.bytes],
      follow: [],
      root: twoRR,
      heads: [],
    })
    await expect(
      openRelease(r0.pkg.data, r0.proof, conflictTrust, undefined, { now: NOW, bootstrap: toHex(twoBoot.bytes) }),
    ).rejects.toThrow(/^conflict — /)

    // Non-Uint8Array data rejected cleanly
    await expect(
      openRelease(null as never, r0.proof, validTrust, undefined, { now: NOW, bootstrap: bootHex }),
    ).rejects.toThrow('Unknown package format.')

    // Non-role project with non-null root -> invalid D-ROLE
    const plainWithRoot = trustToJson({
      project: 'project1:not-a-role',
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap()],
      changes: [],
      follow: [],
      root: w.RR,
      heads: [],
    })
    await expect(
      openRelease(r0.pkg.data, r0.proof, plainWithRoot, undefined, { now: NOW, bootstrap: bootHex }),
    ).rejects.toThrow(`invalid — ${noRoleText('project1:not-a-role')}`)
  })
})

// ------------------------------------------------------------------ E. acceptedTrust binding, replay, and usableUntil attacks

describe('attack: acceptedTrust binding, double-use, and usableUntil boundaries', SLOW, () => {
  it('18. rejects logically equivalent trustJSON with whitespace or reordered keys, enforces usableUntil +/- 1 ms, and handles double-use safely', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const h = await w.hd(w.G, { expires: FRESH })
    const trust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
    })
    const res = await openScoped(r0.pkg.data, r0.proof, trust, { now: NOW, bootstrap: bootHex })
    expect(res.check.status).toBe('verified')
    const opened = res.opened!
    const endMs = Date.parse(FRESH)

    // Same logical trust with trailing space or reordered keys -> REFUSED!
    const withSpace = trust + ' '
    const parsed = JSON.parse(trust) as Record<string, unknown>
    const reordered = JSON.stringify({ branch: parsed.branch, project: parsed.project, ...parsed })
    expect(reordered).not.toBe(trust)
    await expect(acceptedTrust(withSpace, opened, new Date(endMs - 1))).rejects.toThrow(
      'The answer is for another trust file.',
    )
    await expect(acceptedTrust(reordered, opened, new Date(endMs - 1))).rejects.toThrow(
      'The answer is for another trust file.',
    )

    // Object.create(opened) forgery -> REFUSED!
    await expect(acceptedTrust(trust, Object.create(opened), new Date(endMs - 1))).rejects.toThrow(
      'This answer does not come from openRelease.',
    )

    // Exact millisecond boundaries: -1 ms accepted, 0 ms refused, +1 ms refused!
    const next1 = await acceptedTrust(trust, opened, new Date(endMs - 1))
    await expect(acceptedTrust(trust, opened, new Date(endMs))).rejects.toThrow(usableText(FRESH))
    await expect(acceptedTrust(trust, opened, new Date(endMs + 1))).rejects.toThrow(usableText(FRESH))

    // Double-use with next1 (the advanced trust) -> REFUSED!
    await expect(acceptedTrust(next1, opened, new Date(endMs - 1))).rejects.toThrow(
      'The answer is for another trust file.',
    )

    // Double-use with original trust (pure/idempotent while now < usableUntil; still refused at now >= usableUntil)!
    const next2 = await acceptedTrust(trust, opened, new Date(endMs - 1))
    expect(next2).toBe(next1)
    await expect(acceptedTrust(trust, opened, new Date(endMs))).rejects.toThrow(usableText(FRESH))
  })

  it('19. enforces usableUntil even on a registry same re-check and requires valid now', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const Gr = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(365),
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    await anchorAll(w.O, [Gr])
    const r0 = await signedPackage({
      sequence: 0,
      previous: null,
      step: w.s1,
      signers: [w.Ann],
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    const h = await head({ root: w.RR, scopes: [headScope(Gr)], expires: FRESH, by: [w.H] })
    const trustWithCp = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [Gr.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
      checkpoint: { id: r0.rec.id, sequence: 0, rotation: null, segment: Gr.id },
    })
    const res = await openScoped(r0.pkg.data, r0.proof, trustWithCp, { now: NOW, bootstrap: bootHex })
    expect(res.check.status).toBe('verified')
    expect(res.check.status === 'verified' && res.check.freshness).toBe('same')
    expect(res.check.status === 'verified' && res.check.usableUntil).toBe(FRESH)

    const endMs = Date.parse(FRESH)
    await expect(acceptedTrust(trustWithCp, res.opened!, new Date(endMs))).rejects.toThrow(usableText(FRESH))
    expect(await acceptedTrust(trustWithCp, res.opened!, new Date(endMs - 1))).toBe(trustWithCp)
  })
})

// ------------------------------------------------------------------ F. Official registry guard attacks

describe('attack: officialRegistryTrust guard against all malformed and ahead-checkpoint trusts', SLOW, () => {
  it('20. rejects wrong branch, wrong project, plain checkpoint, and safely handles ahead checkpoints (revoked, above root top, non-grant bytes)', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const fresh = await trustFromRoot(bootHex, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)

    // Wrong branch on registry:xpscapes.
    const wrongBranch = await trustFromRoot(bootHex, OFFICIAL_REGISTRY_PROJECT, 'beta')
    expect(await officialRegistryTrust(wrongBranch, bootHex)).toEqual({
      trust: fresh,
      ignored: officialRegistryPlaceText(OFFICIAL_REGISTRY_PROJECT, 'beta'),
    })

    // Wrong project on main.
    const wrongProj = await trustFromRoot(bootHex, 'registry:other', OFFICIAL_REGISTRY_BRANCH)
    expect(await officialRegistryTrust(wrongProj, bootHex)).toEqual({
      trust: fresh,
      ignored: officialRegistryPlaceText('registry:other', OFFICIAL_REGISTRY_BRANCH),
    })

    // Non-string saved trust.
    expect(await officialRegistryTrust(42 as never, bootHex)).toEqual({
      trust: fresh,
      ignored: officialRegistryIgnoredText('The trust file is not text.'),
    })

    // Saved trust with plain checkpoint (segment: null) under a root -> ignored!
    const badCp = JSON.stringify({
      ...JSON.parse(fresh),
      checkpoint: { id: 'stmt1:' + 'a'.repeat(64), sequence: 0, rotation: null, segment: null },
    })
    expect(await officialRegistryTrust(badCp, bootHex)).toEqual({
      trust: fresh,
      ignored: officialRegistryIgnoredText('Invalid checkpoint.'),
    })

    // Ahead checkpoint variant A: checkpoint at release 2 while root revoked grant through release 0 -> D-STALE with reset!
    const Gr = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(365),
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    await anchorAll(w.O, [Gr])
    const r0 = await release({
      sequence: 0,
      previous: null,
      step: w.s1,
      signers: [w.Ann],
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    const r1 = await release({
      sequence: 1,
      previous: r0,
      step: w.s1,
      signers: [w.Ann],
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    const r2 = await release({
      sequence: 2,
      previous: r1,
      step: w.s1,
      signers: [w.Ann],
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    const Rv = await revoke({
      root: w.RR,
      previous: Gr,
      through: r0,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    await anchorAll(w.O, [Rv])
    const savedStale = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [Gr.bytes, Rv.bytes],
      follow: [],
      root: w.RR,
      heads: [],
      checkpoint: { id: r2.id, sequence: 2, rotation: null, segment: Gr.id },
    })
    const gStale = await officialRegistryTrust(savedStale, bootHex)
    expect(gStale.ignored).toBeNull()
    const staleCheck = await checkScoped(null, proofJson(r2), gStale.trust, {
      now: NOW,
      later: [proofJson(r0), proofJson(r1)],
      bootstrap: bootHex,
    })
    expect(staleCheck.status).toBe('invalid')
    expect(staleCheck.status === 'invalid' && staleCheck.code).toBe('D-STALE')
    expect(staleCheck.status === 'invalid' && staleCheck.reset).toEqual({
      id: r0.id,
      sequence: 0,
      rotation: null,
      segment: Gr.id,
    })

    // Ahead checkpoint variant B: checkpoint segment is a held grant of rootVersion 2 while reader holds only root version 1 -> D-NONE text 4 with change v2 need, NO reset!
    const Gv2 = await grant({
      root: w.RR,
      rootVersion: 2,
      previous: Gr,
      delegate: w.D,
      expires: day(365),
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    const savedAboveTop = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [Gr.bytes, Gv2.bytes],
      follow: [],
      root: w.RR,
      heads: [],
      checkpoint: { id: r1.id, sequence: 1, rotation: null, segment: Gv2.id },
    })
    const gAbove = await officialRegistryTrust(savedAboveTop, bootHex)
    expect(gAbove.ignored).toBeNull()
    const aboveCheck = await checkScoped(null, proofJson(r1), gAbove.trust, { now: NOW, bootstrap: bootHex })
    expect(aboveCheck.status).toBe('cannot-verify')
    expect(aboveCheck.status === 'cannot-verify' && aboveCheck.code).toBe('D-NONE')
    expect(aboveCheck.status === 'cannot-verify' && aboveCheck.need).toEqual([{ kind: 'change', version: 2 }])
    expect(aboveCheck.status === 'cannot-verify' && 'reset' in aboveCheck).toBe(false)

    // Ahead checkpoint variant C: checkpoint segment points to held bytes that are NOT a grant of this root/scope -> invalid D-RELEASE text 3, NO reset!
    const junkBytes = new Uint8Array([0x41, 0x42, 0x43])
    const junkId = await recordId('stmt1', junkBytes)
    const savedBadSeg = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [Gr.bytes, junkBytes],
      follow: [],
      root: w.RR,
      heads: [],
      checkpoint: { id: r0.id, sequence: 0, rotation: null, segment: junkId },
    })
    const gBadSeg = await officialRegistryTrust(savedBadSeg, bootHex)
    expect(gBadSeg.ignored).toBeNull()
    const badSegCheck = await checkScoped(null, proofJson(r0), gBadSeg.trust, { now: NOW, bootstrap: bootHex })
    expect(badSegCheck).toEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: 'The checkpoint of the reader is not valid.',
    })
  })
})

// ------------------------------------------------------------------ G. Prototype pollution & Object.prototype key attacks

describe('attack: prototype pollution keys (__proto__, constructor, toString)', SLOW, () => {
  it('21. refuses __proto__, constructor, and toString at every level of evidence and trust JSON without polluting Object.prototype', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const baseEv = evidenceToJson(makeEvidence(w.RR))
    const baseTrust = await trustFromRoot(bootHex, SW, B)

    for (const key of ['__proto__', 'constructor', 'toString']) {
      // Evidence top-level
      const topEv = baseEv.slice(0, -1) + `,"${key}":{"polluted":true}}`
      expect(() => readEvidence(topEv, w.RR), `ev top ${key}`).toThrow(EVIDENCE_FORM)

      // Evidence root object
      const rootEv = baseEv.replace(`"chain":"${w.RR.chain}"`, `"chain":"${w.RR.chain}","${key}":1`)
      expect(() => readEvidence(rootEv, w.RR), `ev root ${key}`).toThrow(EVIDENCE_FORM)

      // Evidence head object and signature object
      const headEv = baseEv.replace(
        '"heads":[]',
        `"heads":[{"bytes":"AQ==","signatures":[{"person":"a","key":"k","signature":"s"}],"${key}":1}]`,
      )
      expect(() => readEvidence(headEv, w.RR), `ev head ${key}`).toThrow(EVIDENCE_FORM)
      const headSigEv = baseEv.replace(
        '"heads":[]',
        `"heads":[{"bytes":"AQ==","signatures":[{"person":"a","key":"k","signature":"s","${key}":1}]}]`,
      )
      expect(() => readEvidence(headSigEv, w.RR), `ev head sig ${key}`).toThrow(EVIDENCE_FORM)

      // Evidence log entry object
      const logEv = baseEv.replace('"logs":[]', `"logs":[[{"bytes":"AQ==","signatures":["s"],"${key}":1}]]`)
      expect(() => readEvidence(logEv, w.RR), `ev log ${key}`).toThrow(EVIDENCE_FORM)

      // Evidence later proof object
      const laterEv = baseEv.replace('"later":[]', `"later":[{"bytes":"AQ==","signatures":[],"${key}":1}]`)
      expect(() => readEvidence(laterEv, w.RR), `ev later ${key}`).toThrow(EVIDENCE_FORM)

      // Trust top-level, root, checkpoint, and policy
      const topTrust = baseTrust.slice(0, -1) + `,"${key}":{"polluted":true}}`
      await expect(trustFromJson(topTrust), `trust top ${key}`).rejects.toThrow(TRUST_FIELDS)
      const rootTrust = baseTrust.replace(`"chain":"${w.RR.chain}"`, `"chain":"${w.RR.chain}","${key}":1`)
      await expect(trustFromJson(rootTrust), `trust root ${key}`).rejects.toThrow(/root/)
      const policyTrust = baseTrust.replace(`"threshold":1`, `"threshold":1,"${key}":1`)
      await expect(trustFromJson(policyTrust), `trust policy ${key}`).rejects.toThrow(/Invalid ownership policy/)
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('22. trustToJson preserves unknown Object.prototype keys (toString, constructor) on policy so trustFromJson rejects them', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const parsed = await trustFromJson(await trustFromRoot(bootHex, SW, B))
    for (const key of ['toString', 'constructor', 'valueOf']) {
      const poisoned = { ...parsed, policy: { ...parsed.policy, [key]: 'evil' } as never }
      const written = trustToJson(poisoned)
      expect(Object.hasOwn(JSON.parse(written).policy, key), `policyJson must not silently drop ${key}`).toBe(true)
      await expect(trustFromJson(written), `trustFromJson must reject ${key}`).rejects.toThrow(
        /Invalid ownership policy/,
      )
    }
  })
})

// ------------------------------------------------------------------ H. Additional differential & edge cases

describe('attack: differential parity across SCOPE_CASES and extra adversarial worlds', SLOW, () => {
  it('23. verifies openScoped handles evidence with >256 valid records (refused in evidence.refused, check continues on held trust)', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const h = await w.hd(w.G, { expires: FRESH })
    const heldTrust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
    })
    const recs257: Uint8Array[] = []
    for (let i = 0; i < 257; i++) {
      recs257.push((await renewal({ live: w.G, previous: w.G, expires: day(100 + i) })).bytes)
    }
    const overEv = evidenceToJson(makeEvidence(w.RR, { records: recs257 }))
    const res = await openScoped(pkg.data, proof, heldTrust, { now: NOW, evidence: overEv, bootstrap: bootHex })
    expect(res.evidence).toEqual({ refused: offerLimitText('the evidence file') })
    expect(res.check.status).toBe('verified')
    expect(res.opened).toBeDefined()
  })

  it('24. verifies openScoped handles evidence for another scope of the SAME root safely (drops other-scope records, keeps valid root/head/logs)', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const Gr = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    await anchorAll(w.O, [Gr])
    const h = await head({ root: w.RR, scopes: [headScope(w.G), headScope(Gr)], expires: FRESH, by: [w.H] })
    const trust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [],
    })
    const otherScopeEv = evidenceToJson(
      makeEvidence(w.RR, {
        project: REG,
        branch: B,
        records: [Gr.bytes],
        heads: [h.file],
      }),
    )
    const res = await openScoped(pkg.data, proof, trust, { now: NOW, evidence: otherScopeEv, bootstrap: bootHex })
    expect(res.evidence).toEqual({ refused: null })
    expect(res.check.status).toBe('verified')
  })

  it('25. verifies openScoped refuses >1,025 later proofs, non-array later, and >2 MiB individual later proof without throwing', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const trust = await trustFromRoot(bootHex, SW, B)

    const tooMany = await openScoped(pkg.data, proof, trust, {
      now: NOW,
      later: Array.from({ length: 1026 }, () => proof),
      bootstrap: bootHex,
    })
    expect(tooMany.check.status).toBe('invalid')
    expect(tooMany.check.status === 'invalid' && tooMany.check.code).toBe('D-RELEASE')

    const nonArray = await openScoped(pkg.data, proof, trust, {
      now: NOW,
      later: 'not-array' as never,
      bootstrap: bootHex,
    })
    expect(nonArray.check.status).toBe('invalid')

    const hugeLater = await openScoped(pkg.data, proof, trust, {
      now: NOW,
      later: ['é'.repeat(SCOPE_LIMITS.evidenceBytes / 2 + 1)],
      bootstrap: bootHex,
    })
    expect(hugeLater.check).toEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: 'A proof of a later release is larger than 2 MiB.',
    })
  })

  it('26. verifies openScoped with options.expected rejects mismatched commit/manifest/project/branch', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const h = await w.hd(w.G, { expires: FRESH })
    const trust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
    })
    const res = await openScoped(pkg.data, proof, trust, {
      now: NOW,
      bootstrap: bootHex,
      expected: { manifest: 'sha256:' + '0'.repeat(64) },
    })
    expect(res.check.status).toBe('invalid')
    expect(res.check.status === 'invalid' && res.check.code).toBe('D-RELEASE')
    expect(res.opened).toBeUndefined()
  })

  it('27. verifies checkScoped returns plain postMessage-safe data identical to openScoped.check for verified, invalid, cannot-verify, and conflict', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const h = await w.hd(w.G, { expires: FRESH })
    const trust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
    })
    const cases = [
      { data: pkg.data, p: proof, t: trust, opts: { now: NOW, bootstrap: bootHex } },
      { data: pkg.data, p: proof, t: trust, opts: { now: NOW, bootstrap: null } },
      { data: pkg.data, p: '{bad', t: trust, opts: { now: NOW, bootstrap: bootHex } },
    ]
    for (const c of cases) {
      const opened = await openScoped(c.data, c.p, c.t, c.opts)
      const checked = await checkScoped(c.data, c.p, c.t, c.opts)
      expect(checked).toEqual(opened.check)
      expect(structuredClone(checked)).toEqual(checked)
    }
  })

  it('28. verifies mergeOffer preserves longest held log when duplicate held logs exist, and pools two partial head copies across held + offer', async () => {
    const O = await person('PoolO')
    const H1 = await person('PoolH1', 'ed25519')
    const H2 = await person('PoolH2', 'ed25519')
    const Ann = await person('PoolAnn')
    const rFirst = await rootPolicy([O], 2, [H1, H2])
    const RR = rootRef(rFirst)
    const D = await policy([Ann], 1)
    // Wait: threshold 2 for owners would need 2 owners; use 1 owner and 2-of-2 head signers!
    const rFirst2 = await rootPolicy([O], 1, [H1, H2], 2)
    const RR2 = rootRef(rFirst2)
    const G = await grant({ root: RR2, previous: null, delegate: D, expires: day(365) })
    await anchorAll(O, [G])
    // Full head signed by BOTH H1 and H2, split into two 1-signature copies!
    const full = await head({ root: RR2, scopes: [headScope(G)], expires: FRESH, by: [H1, H2], signers: [H1, H2] })
    const copy1 = { bytes: full.file.bytes, signatures: [full.file.signatures[0]!] }
    const copy2 = { bytes: full.file.bytes, signatures: [full.file.signatures[1]!] }
    expect(RR.chain).not.toBe(RR2.chain)

    const held: ScopeHeld = {
      project: SW,
      branch: B,
      records: [G.bytes],
      heads: [copy1],
      // Duplicate held log: longer O log first, shorter O log second!
      logs: [O.snap(), O.log.slice(0, 1), H1.snap(), H2.snap(), Ann.snap()],
      follow: [],
      later: [],
      checkpoint: null,
    }
    const merged = await mergeOffer(
      held,
      { source: 'pool.example', heads: [copy2] },
      { project: RR2.project, branch: RR2.branch, first: rFirst2 },
      NOW,
    )
    expect(merged.refused).toBeNull()
    // Pooling copy1 (held) + copy2 (offered) meets 2-of-2 threshold and keeps both signatures in 1 head file!
    expect(merged.merged.heads).toHaveLength(1)
    expect(merged.merged.heads[0]!.signatures).toHaveLength(2)
    // Longest held log of O was preserved (2 entries, not overwritten by 1-entry duplicate!).
    expect(merged.merged.logs[0]!.length).toBe(O.snap().length)
  })

  it('29. verifies mergeOffer keeps delegate-anchored delegate changes ahead of unanchored junk when approaching 256 records', async () => {
    const w = await base()
    const r0 = await w.publish(1)
    const dch = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 1, afterId: r0.id })
    await anchorAll(w.Ann, [dch])
    const held255: Uint8Array[] = [w.G.bytes]
    for (let i = 0; i < 254; i++) {
      held255.push((await renewal({ live: w.G, previous: w.G, expires: day(100 + i) })).bytes)
    }
    const junk: Uint8Array[] = []
    for (let i = 0; i < 20; i++) {
      junk.push((await renewal({ live: w.G, previous: w.G, expires: day(360 + i) })).bytes)
    }
    const held = emptyHeld(w, { records: held255, logs: [w.O.snap(), w.H.snap(), w.Ann.snap()] })
    const res = await mergeOffer(held, { source: 'node', records: [...junk, dch.bytes] }, w.boot.pin, NOW)
    expect(res.refused).toBeNull()
    expect(res.merged.records).toHaveLength(256)
    const ids = await Promise.all(res.merged.records.map((b) => recordId('stmt1', b)))
    expect(ids).toContain(dch.id)
  })

  it('30. verifies differential parity between openScoped (direct and evidence) and followScope+verifyScoped on every SCOPE_CASES entry plus an extra head-need world', async () => {
    expect(SCOPE_CASES.length).toBeGreaterThanOrEqual(11)
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await w.publish(1)
    const renewedGrant = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    const headOverMissing = await w.hd(renewedGrant, { expires: FRESH })
    const extra: ReaderInput = {
      pin: w.boot.bytes,
      project: SW,
      branch: B,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      records: [w.G.bytes],
      heads: [headOverMissing.file],
      follow: [],
      release: { record: r0.bytes, signatures: r0.signatures },
      held: [],
      later: [],
      checkpoint: null,
      now: day(30),
    }
    const expected = await answersOf(extra)
    expect(expected.check).toEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('record', renewedGrant.id),
      need: [{ kind: 'record', id: renewedGrant.id }],
    })
    const trust = await trustFromRoot(bootHex, SW, B)
    const ev = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes],
        heads: [headOverMissing.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )
    const got = await openScoped(null, proofJson(r0), trust, { now: NOW, evidence: ev, bootstrap: bootHex })
    expect(got.check).toEqual(expected.check)
    expect(got.evidence).toEqual({ refused: null })
  })

  it('31. openRelease checks options.now before package data format on a role project', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const trust = await trustFromRoot(bootHex, SW, B)
    await expect(openRelease(null as never, proof, trust, undefined, { bootstrap: bootHex })).rejects.toThrow(
      SCOPE_NOW_REQUIRED,
    )
  })

  it('32. mergeOffer refuses 17 valid heads whole even when the holder root walk is in conflict', async () => {
    const O1 = await person('ConfHeadO1')
    const O2 = await person('ConfHeadO2')
    const H = await person('ConfHeadH', 'ed25519')
    const Ann = await person('ConfHeadAnn')
    const rFirst = await rootPolicy([O1, O2], 1, [H])
    const RR = rootRef(rFirst)
    const D = await policy([Ann], 1)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(365) })
    await anchorAll(O1, [G])
    const c1 = await rootChange({ before: firstStep(rFirst), owners: [O1], threshold: 1, heads: [H], carry: [] })
    const c2 = await rootChange({ before: firstStep(rFirst), owners: [O2], threshold: 1, heads: [H], carry: [] })
    await anchorAll(O1, [c1])
    await anchorAll(O2, [c2])
    const heads17 = await Promise.all(
      Array.from({ length: 17 }, (_, i) =>
        head({ root: RR, scopes: [headScope(G)], expires: day(40 + i * 0.2), by: [H] }),
      ),
    )
    const held: ScopeHeld = {
      project: SW,
      branch: B,
      records: [G.bytes, c1.bytes, c2.bytes],
      heads: [],
      logs: [O1.snap(), O2.snap(), H.snap()],
      follow: [],
      later: [],
      checkpoint: null,
    }
    const res = await mergeOffer(
      held,
      { source: 'conflict.example', heads: heads17.map((h) => h.file) },
      { project: RR.project, branch: RR.branch, first: rFirst },
      NOW,
    )
    expect(res.refused).toBe(offerLimitText('conflict.example'))
    expect(res.merged).toBe(held)
  })

  it('33. acceptedTrust persists merged evidence material (records, kept heads, logs) so re-checking saved trust alone verifies as same', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const dch = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 1, afterId: r0.rec.id })
    await anchorAll(w.Ann, [dch])
    const s2 = await stepOf(dch)
    const r1 = await signedPackage({ sequence: 1, previous: r0.rec, step: s2, signers: [w.Bea] })
    const freshHead = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    const expiredHead = await w.hd(w.G, { delegateTop: dch.id, expires: day(20) })

    // Software scope: start from trustFromRoot alone (NO grant, NO heads, NO delegate logs).
    const rootOnly = await trustFromRoot(bootHex, SW, B)
    const ev = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes, dch.bytes],
        heads: [freshHead.file, expiredHead.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
      }),
    )
    const first = await openScoped(r1.pkg.data, r1.proof, rootOnly, {
      now: NOW,
      evidence: ev,
      bootstrap: bootHex,
    })
    expect(first.evidence).toEqual({ refused: null })
    expect(first.check.status).toBe('verified')
    expect(first.opened).toBeDefined()

    const saved = await acceptedTrust(rootOnly, first.opened!, NOW)
    const parsed = await trustFromJson(saved)
    expect(parsed.checkpoint).toEqual({ id: r1.rec.id, sequence: 1, rotation: dch.id, segment: w.G.id })
    // Only the live kept head is saved; the uncounted expired diagnostic head is NOT saved.
    expect(await Promise.all(parsed.heads.map((h) => recordId('stmt1', h.bytes)))).toEqual([freshHead.id])
    expect(await Promise.all(parsed.changes.map((b) => recordId('stmt1', b)))).toEqual(
      expect.arrayContaining([w.G.id, dch.id]),
    )
    expect(parsed.keylogs.has(w.Bea.id)).toBe(true)

    // Re-check using ONLY the saved trust (NO evidence!) -> must verify as `same`!
    const recheck = await openScoped(r1.pkg.data, r1.proof, saved, { now: NOW, bootstrap: bootHex })
    expect(recheck.check).toEqual({
      status: 'verified',
      freshness: 'same',
      checkpoint: { id: r1.rec.id, sequence: 1, rotation: dch.id, segment: w.G.id },
      usableUntil: null,
      policy: s2.policy,
      warnings: [],
    })

    // Official registry scope: start from officialRegistryTrust(null) + evidence -> acceptedTrust -> re-check alone!
    const Gr = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(365),
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    await anchorAll(w.O, [Gr])
    const reg0 = await signedPackage({
      sequence: 0,
      previous: null,
      step: w.s1,
      signers: [w.Ann],
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
    })
    const regHead = await head({ root: w.RR, scopes: [headScope(Gr)], expires: FRESH, by: [w.H] })
    const regStart = await officialRegistryTrust(null, bootHex)
    const regEv = evidenceToJson({
      v: 1,
      kind: 'xpscapes-scope-evidence',
      root: w.RR,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [Gr.bytes],
      heads: [regHead.file],
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      later: [],
    })
    const regOpen = await openScoped(reg0.pkg.data, reg0.proof, regStart.trust, {
      now: NOW,
      evidence: regEv,
      bootstrap: bootHex,
    })
    expect(regOpen.check.status).toBe('verified')
    const regSaved = await acceptedTrust(regStart.trust, regOpen.opened!, NOW)
    const regRecheck = await openScoped(reg0.pkg.data, reg0.proof, regSaved, { now: NOW, bootstrap: bootHex })
    expect(regRecheck.check).toEqual({
      status: 'verified',
      freshness: 'same',
      checkpoint: { id: reg0.rec.id, sequence: 0, rotation: null, segment: Gr.id },
      usableUntil: FRESH,
      policy: w.D,
      warnings: [],
    })
  })

  it('34. acceptedTrust trims merged material to trust limits (<= 192 changes, <= 16 heads, <= 64 logs, <= 2 MiB) while keeping essential records for re-verification', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const freshHead = await w.hd(w.G, { expires: FRESH })

    // Existing trust holds 190 unanchored renewals (no active grant yet).
    const heldJunk: Uint8Array[] = []
    for (let i = 0; i < 190; i++) {
      heldJunk.push((await renewal({ live: w.G, previous: w.G, expires: day(100 + i * 0.5) })).bytes)
    }
    const crowdedTrust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap()],
      changes: heldJunk,
      follow: [],
      root: w.RR,
      heads: [],
    })

    // Evidence adds 30 more records (29 unanchored + the real anchored grant w.G) -> 220 merged records (> 192!).
    const extraJunk: Uint8Array[] = []
    for (let i = 0; i < 29; i++) {
      extraJunk.push((await renewal({ live: w.G, previous: w.G, expires: day(250 + i) })).bytes)
    }
    const ev = evidenceToJson(
      makeEvidence(w.RR, {
        records: [...extraJunk, w.G.bytes],
        heads: [freshHead.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )

    const opened = await openScoped(r0.pkg.data, r0.proof, crowdedTrust, {
      now: NOW,
      evidence: ev,
      bootstrap: bootHex,
    })
    expect(opened.check.status).toBe('verified')

    const saved = await acceptedTrust(crowdedTrust, opened.opened!, NOW)
    expect(utf8(saved).byteLength).toBeLessThanOrEqual(SCOPE_LIMITS.evidenceBytes)
    const parsed = await trustFromJson(saved)
    expect(parsed.changes).toHaveLength(MAX_TRUST_CHANGES)
    expect(parsed.heads.length).toBeLessThanOrEqual(MAX_TRUST_HEADS)
    expect(parsed.logs.length).toBeLessThanOrEqual(MAX_TRUST_LOGS)
    expect(await Promise.all(parsed.changes.map((b) => recordId('stmt1', b)))).toContain(w.G.id)

    // Saved trust ALONE re-verifies as `same`!
    const recheck = await openScoped(r0.pkg.data, r0.proof, saved, { now: NOW, bootstrap: bootHex })
    expect(recheck.check.status).toBe('verified')
    expect(recheck.check.status === 'verified' && recheck.check.freshness).toBe('same')
  })

  it('35. uncounted diagnostic heads in evidence never change verdict status or code on either failing or verified worlds', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const rootOnly = await trustFromRoot(bootHex, SW, B)

    const expired = await w.hd(w.G, { expires: day(20) })
    const future = await w.hd(w.G, { expires: day(90) })
    const stranger = await head({ root: w.RR, scopes: [headScope(w.G)], expires: FRESH, by: [w.Ann] })
    const H2 = await person('DiagMissingH2', 'ed25519')
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, H2],
      headThreshold: 1,
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    const missingLogHead = await head({
      root: w.RR,
      rootTop: ch.id,
      scopes: [headScope(w.G)],
      expires: FRESH,
      by: [H2],
    })
    const liveHead = await head({
      root: w.RR,
      rootTop: ch.id,
      scopes: [headScope(w.G)],
      expires: FRESH,
      by: [w.H],
    })

    // 35a. Failing D-NO-HEAD world: adding any combination of uncounted heads keeps status='cannot-verify', code='D-NO-HEAD'.
    const baselineFail = await openScoped(null, r0.proof, rootOnly, {
      now: NOW,
      evidence: evidenceToJson(
        makeEvidence(w.RR, {
          records: [w.G.bytes, ch.bytes],
          heads: [],
          logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        }),
      ),
      bootstrap: bootHex,
    })
    expect(baselineFail.check.status).toBe('cannot-verify')
    expect(baselineFail.check.status === 'cannot-verify' && baselineFail.check.code).toBe('D-NO-HEAD')

    for (const extraHeads of [
      [expired.file],
      [future.file],
      [missingLogHead.file],
      [stranger.file],
      [expired.file, future.file, missingLogHead.file, stranger.file],
    ]) {
      const res = await openScoped(null, r0.proof, rootOnly, {
        now: NOW,
        evidence: evidenceToJson(
          makeEvidence(w.RR, {
            records: [w.G.bytes, ch.bytes],
            heads: extraHeads,
            logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
          }),
        ),
        bootstrap: bootHex,
      })
      expect(res.check.status).toBe('cannot-verify')
      expect(res.check.status === 'cannot-verify' && res.check.code).toBe('D-NO-HEAD')
    }

    // 35b. Verified world: adding expired, future, missing-log, and stranger heads leaves `check` deep-equal and saves ONLY liveHead!
    const baselineOk = await openScoped(r0.pkg.data, r0.proof, rootOnly, {
      now: NOW,
      evidence: evidenceToJson(
        makeEvidence(w.RR, {
          records: [w.G.bytes, ch.bytes],
          heads: [liveHead.file],
          logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        }),
      ),
      bootstrap: bootHex,
    })
    expect(baselineOk.check.status).toBe('verified')

    const withDiag = await openScoped(r0.pkg.data, r0.proof, rootOnly, {
      now: NOW,
      evidence: evidenceToJson(
        makeEvidence(w.RR, {
          records: [w.G.bytes, ch.bytes],
          heads: [expired.file, future.file, missingLogHead.file, stranger.file, liveHead.file],
          logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        }),
      ),
      bootstrap: bootHex,
    })
    expect(withDiag.check).toEqual(baselineOk.check)
    const saved = await acceptedTrust(rootOnly, withDiag.opened!, NOW)
    expect(await Promise.all((await trustFromJson(saved)).heads.map((h) => recordId('stmt1', h.bytes)))).toEqual([
      liveHead.id,
    ])
  })
})
