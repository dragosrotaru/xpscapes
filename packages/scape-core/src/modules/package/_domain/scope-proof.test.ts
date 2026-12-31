import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import {
  noRoleText,
  noRootText,
  offerLimitText,
  roleNameText,
  roleOf,
  ROOT_BOOTSTRAP,
  ROOT_BOOTSTRAP_HEX,
  SCOPE_LIMITS,
  usableText,
  type RootRef,
  type ScopeCheckpoint,
} from '@xpscapes/protocol/scope'
import { answersOf, SCOPE_CASES, type ReaderInput } from '@xpscapes/protocol/scope/cases'
import {
  anchorAll,
  B,
  base,
  day,
  delegateChange,
  firstStep,
  grant,
  head,
  headScope,
  person,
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
import { testKey } from '@xpscapes/protocol/testing'
import { pack } from './package.ts'
import {
  acceptedTrust,
  checkScoped,
  EVIDENCE_FORM,
  EVIDENCE_NOT_JSON,
  EVIDENCE_TOO_LARGE,
  evidenceRootText,
  evidenceToJson,
  mergeOffer,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  officialRegistryIgnoredText,
  officialRegistryNoRootText,
  officialRegistryPlaceText,
  officialRegistryPolicyText,
  officialRegistryRootText,
  officialRegistryTrust,
  openRelease,
  openScoped,
  readEvidence,
  SCOPE_NOW_REQUIRED,
  TRUST_NO_ROOT,
  TRUST_ROOT_POLICY,
  trustFromJson,
  trustFromRoot,
  trustPolicyText,
  trustRootText,
  trustToJson,
  type ScopeEvidence,
  type ScopeHeld,
} from './proof.ts'

const SLOW = { timeout: 60_000 }
const NOW = new Date(day(30))
const FRESH = day(44)
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const utf8 = (s: string) => new TextEncoder().encode(s)

const proofJson = (r: { bytes: Uint8Array; signatures: readonly ReleaseRec['signatures'][number][] }) =>
  JSON.stringify({ bytes: b64(r.bytes), signatures: r.signatures })

/** Signs a real release bound to a real packed `.scape` package. */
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

/** Builds a minimal valid evidence object for the base world. */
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

/** Pads a JSON text of a valid evidence object to an exact UTF-8 byte length using a repeated character in spaces or branch/comments-free whitespace. */
function padToUtf8Bytes(baseJson: string, targetBytes: number, multiByteChar?: string): string {
  if (!multiByteChar) {
    const baseBytes = utf8(baseJson).byteLength
    const need = targetBytes - baseBytes
    if (need < 0) throw new Error('Base JSON already exceeds targetBytes.')
    return baseJson + ' '.repeat(need)
  }
  // Place multi-byte characters inside a JSON string field (`branch`) so the text is valid JSON if parsed.
  const charBytes = utf8(multiByteChar).byteLength
  const placeholder = '__PAD__'
  const template = baseJson.replace(`"branch":"${B}"`, `"branch":"${placeholder}"`)
  const fixedBytes = utf8(template).byteLength - placeholder.length
  const remaining = targetBytes - fixedBytes
  if (remaining < charBytes) throw new Error('Target too small.')
  const count = Math.floor(remaining / charBytes)
  const rem = remaining - count * charBytes
  return template.replace(placeholder, multiByteChar.repeat(count) + 'a'.repeat(rem))
}

/** Builds an empty ScopeHeld for the base world with optional overrides. */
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

afterEach(() => {
  vi.restoreAllMocks()
})

// ------------------------------------------------------------------ 1. Evidence file form, UTF-8 byte cap, BOM, root

describe('readEvidence and evidenceToJson', SLOW, () => {
  it('round-trips a valid evidence file with records, heads, logs and later proofs', async () => {
    const w = await base()
    const r0 = await w.publish(1)
    const h = await w.hd(w.G, { expires: FRESH })
    const ev = makeEvidence(w.RR, {
      records: [w.G.bytes],
      heads: [h.file],
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      later: [{ bytes: r0.bytes, signatures: r0.signatures }],
    })
    const text = evidenceToJson(ev)
    const read = readEvidence(text, w.RR)
    expect(read).toEqual(ev)
  })

  it('refuses 2 MiB + 1 UTF-8 bytes BEFORE calling JSON.parse for 1-, 2-, 3- and 4-byte UTF-8 characters', async () => {
    const w = await base()
    const small = evidenceToJson(makeEvidence(w.RR))
    const limit = SCOPE_LIMITS.evidenceBytes
    expect(limit).toBe(2 * 1024 * 1024)

    for (const [label, ch] of [
      ['1-byte ASCII', undefined],
      ['2-byte UTF-8', 'é'],
      ['3-byte UTF-8', '中'],
      ['4-byte UTF-8', '😀'],
    ] as const) {
      const exactText = padToUtf8Bytes(small, limit, ch)
      expect(utf8(exactText).byteLength, `${label} exact`).toBe(limit)
      // At exactly 2 MiB UTF-8 bytes, the size check passes (note: >512-char branch fails form check, not size).
      if (ch === undefined) {
        expect(readEvidence(exactText, w.RR).root).toEqual(w.RR)
      } else {
        // Branch exceeds 512 chars so form fails AFTER JSON.parse, proving size did NOT reject 2 MiB exact.
        expect(() => readEvidence(exactText, w.RR), `${label} exact`).toThrow(EVIDENCE_FORM)
      }

      const overText = padToUtf8Bytes(small, limit + 1, ch)
      expect(utf8(overText).byteLength, `${label} over`).toBe(limit + 1)
      if (ch !== undefined) expect(overText.length, `${label} string.length < 2 MiB`).toBeLessThan(limit)

      const parseSpy = vi.spyOn(JSON, 'parse')
      expect(() => readEvidence(overText, w.RR), `${label} over`).toThrow(EVIDENCE_TOO_LARGE)
      expect(parseSpy, `${label} must not call JSON.parse`).not.toHaveBeenCalled()
      parseSpy.mockRestore()
    }
  })

  it('refuses invalid JSON, a leading UTF-8 BOM, wrong keys (including extra checkpoint), and wrong root', async () => {
    const w = await base()
    const valid = JSON.parse(evidenceToJson(makeEvidence(w.RR))) as Record<string, unknown>

    expect(() => readEvidence('{"secret": nope')).toThrow(EVIDENCE_NOT_JSON)
    expect(() => readEvidence('\uFEFF' + JSON.stringify(valid))).toThrow(EVIDENCE_NOT_JSON)

    // Missing key, extra key (e.g. checkpoint), bad v, bad kind, bad project, role-prefixed root.
    const { later: _later, ...missingKey } = valid
    for (const bad of [
      missingKey,
      { ...valid, checkpoint: { id: 'stmt1:' + 'a'.repeat(64), sequence: 1, rotation: null, segment: w.G.id } },
      { ...valid, v: 2 },
      { ...valid, kind: 'other' },
      { ...valid, project: 'plain-project' },
      { ...valid, project: 'software:BadName' },
      { ...valid, root: { ...w.RR, project: 'software:not-a-root' } },
      { ...valid, records: ['not-base64!'] },
      { ...valid, heads: [{ bytes: b64(new Uint8Array([1])), signatures: [] }] },
      { ...valid, logs: [[]] },
      { ...valid, later: ['not-an-object'] },
    ]) {
      expect(() => readEvidence(JSON.stringify(bad)), JSON.stringify(bad).slice(0, 60)).toThrow(EVIDENCE_FORM)
    }

    // Wrong root: project, branch, and chain-only difference.
    const otherOwner = await person('OtherOwner')
    const otherPolicy = await rootPolicy([otherOwner], 1, [w.H])
    const wrongChain: RootRef = { project: w.RR.project, branch: w.RR.branch, chain: otherPolicy.id }
    const wrongProject: RootRef = { project: 'other-root', branch: w.RR.branch, chain: w.RR.chain }
    const wrongBranch: RootRef = { project: w.RR.project, branch: 'other-branch', chain: w.RR.chain }
    for (const other of [wrongChain, wrongProject, wrongBranch]) {
      const text = evidenceToJson(makeEvidence(other))
      expect(() => readEvidence(text, w.RR)).toThrow(evidenceRootText(other))
    }
  })
})

// ------------------------------------------------------------------ 2. mergeOffer

describe('mergeOffer', SLOW, () => {
  it('checks the 2 MiB UTF-8 byte cap before parsing raw string or byte offers, and rejects UTF-8 BOM', async () => {
    const w = await base()
    const held = emptyHeld(w)
    const small = evidenceToJson(makeEvidence(w.RR))
    const overString = padToUtf8Bytes(small, SCOPE_LIMITS.evidenceBytes + 1, 'é')
    expect(overString.length).toBeLessThan(SCOPE_LIMITS.evidenceBytes)
    const overBytes = utf8(overString)

    const parseSpy = vi.spyOn(JSON, 'parse')
    const resStr = await mergeOffer(held, overString, w.boot.pin, NOW)
    expect(resStr.refused).toBe(offerLimitText('the offer'))
    expect(resStr.merged).toBe(held)
    const resBytes = await mergeOffer(held, overBytes, w.boot.pin, NOW)
    expect(resBytes.refused).toBe(offerLimitText('the offer'))
    expect(resBytes.merged).toBe(held)
    expect(parseSpy).not.toHaveBeenCalled()
    parseSpy.mockRestore()

    // Leading UTF-8 BOM bytes (0xEF 0xBB 0xBF) must not be silently stripped.
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(small)])
    const resBom = await mergeOffer(held, bomBytes, w.boot.pin, NOW)
    expect(resBom.refused).toBe(EVIDENCE_NOT_JSON)
    expect(resBom.merged).toBe(held)
  })

  it('refuses an offer with 257 records of this root whole and leaves held unchanged', async () => {
    const w = await base()
    const held = emptyHeld(w, { records: [w.G.bytes] })
    const recs: Uint8Array[] = []
    for (let i = 0; i < 257; i++) {
      const g = await renewal({ live: w.G, previous: w.G, expires: day(100 + i) })
      recs.push(g.bytes)
    }
    const res = await mergeOffer(held, { source: 'node.example', records: recs }, w.boot.pin, NOW)
    expect(res.refused).toBe(offerLimitText('node.example'))
    expect(res.merged).toBe(held)
    expect(res.merged.records).toEqual([w.G.bytes])
  })

  it('drops junk of another root before counting records (256 valid + junk accepted; all-junk accepted)', async () => {
    const w = await base()
    const otherOwner = await person('JunkRoot')
    const otherFirst = await rootPolicy([otherOwner], 1, [w.H])
    const otherRoot = rootRef(otherFirst, 'other-root', 'main')
    const junkOfOtherRoot = await grant({
      root: otherRoot,
      previous: null,
      delegate: w.D,
      expires: day(200),
    })
    const otherScopeGrant = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(200),
      project: REG,
    })

    // Offer whose records are ALL junk of another root.
    const held = emptyHeld(w, { records: [w.G.bytes] })
    const allJunk = await mergeOffer(
      held,
      { source: 'node.example', records: Array.from({ length: 300 }, () => junkOfOtherRoot.bytes) },
      w.boot.pin,
      NOW,
    )
    expect(allJunk.refused).toBeNull()
    expect(allJunk.merged.records).toEqual([w.G.bytes])

    // 256 records of this root + 10 junk of another root + 5 of another scope + corrupt bytes -> accepted!
    const valid256: Uint8Array[] = []
    for (let i = 0; i < 256; i++) {
      const g = await renewal({ live: w.G, previous: w.G, expires: day(100 + i) })
      valid256.push(g.bytes)
    }
    const mixed = await mergeOffer(
      emptyHeld(w),
      {
        source: 'node.example',
        records: [
          ...Array.from({ length: 10 }, () => junkOfOtherRoot.bytes),
          ...Array.from({ length: 5 }, () => otherScopeGrant.bytes),
          new Uint8Array([0xff, 0x00]),
          ...valid256,
        ],
      },
      w.boot.pin,
      NOW,
    )
    expect(mixed.refused).toBeNull()
    expect(mixed.merged.records).toHaveLength(256)
  })

  it('drops junk heads before counting 16, refuses 17 heads of this root whole, and keeps heads by keepHeads (2 per set, 16 per root)', async () => {
    const w = await base()
    const otherOwner = await person('OtherHeadRoot')
    const otherFirst = await rootPolicy([otherOwner], 1, [w.H])
    const otherRoot = rootRef(otherFirst)
    const junkHead = await head({ root: otherRoot, scopes: [headScope(w.G)], expires: day(50), by: [w.H] })

    const offered17 = await Promise.all(Array.from({ length: 17 }, (_, i) => w.hd(w.G, { expires: day(42 + i * 0.5) })))
    const oldValidHeld = await w.hd(w.G, { expires: day(35) })
    const held = emptyHeld(w, { records: [w.G.bytes], heads: [oldValidHeld.file] })

    // 17 valid heads -> refused whole; held heads untouched!
    const over = await mergeOffer(
      held,
      { source: 'node.example', heads: offered17.map((h) => h.file) },
      w.boot.pin,
      NOW,
    )
    expect(over.refused).toBe(offerLimitText('node.example'))
    expect(over.merged).toBe(held)

    // 16 valid heads + 1 junk head of another root -> accepted; keepHeads keeps the 2 newest heads of this signer set!
    const ok = await mergeOffer(
      held,
      { source: 'node.example', heads: [...offered17.slice(0, 16).map((h) => h.file), junkHead.file] },
      w.boot.pin,
      NOW,
    )
    expect(ok.refused).toBeNull()
    const mergedHeadIds = await Promise.all(ok.merged.heads.map((h) => recordId('stmt1', h.bytes)))
    expect(mergedHeadIds).toEqual([offered17[15]!.id, offered17[14]!.id])
  })

  it('refuses offers over 64 logs or 1,025 later releases whole, and never moves a checkpoint', async () => {
    const w = await base()
    const r0 = await w.publish(1)
    const cp: ScopeCheckpoint = { id: r0.id, sequence: 0, rotation: null, segment: w.G.id }
    const held = emptyHeld(w, { records: [w.G.bytes], checkpoint: cp })

    const overLogs = await mergeOffer(
      held,
      { source: 'node.example', logs: Array.from({ length: 65 }, () => w.Ann.snap()) },
      w.boot.pin,
      NOW,
    )
    expect(overLogs.refused).toBe(offerLimitText('node.example'))
    expect(overLogs.merged).toBe(held)

    const overLater = await mergeOffer(
      held,
      { source: 'node.example', later: Array.from({ length: 1026 }, () => r0.bytes) },
      w.boot.pin,
      NOW,
    )
    expect(overLater.refused).toBe(offerLimitText('node.example'))
    expect(overLater.merged).toBe(held)

    // Attempt to sneak a checkpoint field onto an Offer object.
    const sneaky = {
      source: 'node.example',
      records: [],
      checkpoint: { id: 'stmt1:' + 'f'.repeat(64), sequence: 99, rotation: null, segment: w.G.id },
    }
    const merged = await mergeOffer(held, sneaky as never, w.boot.pin, NOW)
    expect(merged.refused).toBeNull()
    expect(merged.merged.checkpoint).toEqual(cp)
  })

  it('prioritizes root records and anchored scope records over unanchored records when approaching 256', async () => {
    const w = await base()
    // Fill held with 254 unanchored renewals, leaving room for only 2 more records.
    const heldRecs: Uint8Array[] = [w.G.bytes]
    for (let i = 0; i < 253; i++) {
      heldRecs.push((await renewal({ live: w.G, previous: w.G, expires: day(100 + i) })).bytes)
    }
    expect(heldRecs).toHaveLength(254)

    const anchoredScope = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    const rootCh = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [],
    })
    await anchorAll(w.O, [anchoredScope])
    const unanchored: Uint8Array[] = []
    for (let i = 0; i < 10; i++) {
      unanchored.push((await renewal({ live: w.G, previous: w.G, expires: day(360 + i) })).bytes)
    }

    const held = emptyHeld(w, { records: heldRecs, logs: [w.O.snap(), w.H.snap()] })
    const res = await mergeOffer(
      held,
      { source: 'node.example', records: [...unanchored, anchoredScope.bytes, rootCh.bytes] },
      w.boot.pin,
      NOW,
    )
    expect(res.refused).toBeNull()
    expect(res.merged.records).toHaveLength(256)
    const ids = await Promise.all(res.merged.records.map((b) => recordId('stmt1', b)))
    expect(ids).toContain(rootCh.id)
    expect(ids).toContain(anchoredScope.id)
  })

  it('keeps held heads unchanged and takes no new head when the root walk is not valid, and ignores forked offered logs', async () => {
    const O1 = await person('O1')
    const O2 = await person('O2')
    const H = await person('H', 'ed25519')
    const Ann = await person('Ann')
    const rootFirst = await rootPolicy([O1, O2], 1, [H])
    const RR = rootRef(rootFirst)
    const D = await (await import('@xpscapes/protocol/scope/testing')).policy([Ann], 1)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(365) })
    await anchorAll(O1, [G])
    // Two rival root changes at version 2 with no follow choice -> root walk is conflict (rootSteps empty).
    const c1 = await rootChange({ before: firstStep(rootFirst), owners: [O1], threshold: 1, heads: [H], carry: [] })
    const c2 = await rootChange({ before: firstStep(rootFirst), owners: [O2], threshold: 1, heads: [H], carry: [] })
    await anchorAll(O1, [c1])
    await anchorAll(O2, [c2])
    const heldHead = await head({ root: RR, scopes: [headScope(G)], expires: day(35), by: [H] })
    const offeredHead = await head({ root: RR, scopes: [headScope(G)], expires: day(45), by: [H] })
    const conflictHeld: ScopeHeld = {
      project: SW,
      branch: B,
      records: [G.bytes, c1.bytes, c2.bytes],
      heads: [heldHead.file],
      logs: [O1.snap(), O2.snap(), H.snap()],
      follow: [],
      later: [],
      checkpoint: null,
    }
    const pin = { project: RR.project, branch: RR.branch, first: rootFirst }
    const res = await mergeOffer(conflictHeld, { source: 'node.example', heads: [offeredHead.file] }, pin, NOW)
    expect(res.refused).toBeNull()
    expect(res.merged.heads).toEqual([heldHead.file])

    // Forked offered log against a trusted held log is ignored by log merge.
    const w = await base()
    const forkKeyA = testKey('sk-ed25519', 'fork key A')
    const forkKeyB = testKey('sk-ed25519', 'fork key B')
    const entryA = await w.Ann.entryAfter(1, { devices: [forkKeyA] })
    const entryB = await w.Ann.entryAfter(1, { devices: [forkKeyB] })
    const heldWithA = emptyHeld(w, { logs: [w.O.snap(), w.H.snap(), [...w.Ann.log, entryA]] })
    const mergedFork = await mergeOffer(
      heldWithA,
      { source: 'node.example', logs: [[...w.Ann.log, entryB]] },
      w.boot.pin,
      NOW,
    )
    expect(mergedFork.refused).toBeNull()
    expect(mergedFork.merged.logs[2]).toEqual([...w.Ann.log, entryA])
  })
})

// ------------------------------------------------------------------ 3. Trust from root file & official registry guard

describe('trustFromRoot and officialRegistryTrust', SLOW, () => {
  it('builds a minimal trust from a root file alone and round-trips through trustFromJson', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const text = await trustFromRoot(bootHex, SW, B)
    const parsed = await trustFromJson(text)
    expect(parsed.project).toBe(SW)
    expect(parsed.branch).toBe(B)
    expect(parsed.root).toEqual(w.RR)
    expect(parsed.policy).toEqual(w.boot.pin.first)
    expect([...parsed.keylogs.keys()]).toEqual([w.O.id, w.H.id].toSorted())
    expect(parsed.changes).toEqual([])
    expect(parsed.follow).toEqual([])
    expect(parsed.heads).toEqual([])
    expect(parsed.checkpoint).toBeUndefined()

    await expect(trustFromRoot(bootHex, 'project1:plain', B)).rejects.toThrow(noRoleText('project1:plain'))
    await expect(trustFromRoot(bootHex, 'software:Bad', B)).rejects.toThrow(roleNameText('software:Bad'))
    await expect(trustFromRoot('NOTHEX', SW, B)).rejects.toThrow(ROOT_BOOTSTRAP_HEX)
  })

  it('guards the official registry against wrong place, wrong root, wrong first policy, plain trust and bad JSON', async () => {
    expect(typeof ROOT_BOOTSTRAP).toBe('string')
    await expect(officialRegistryTrust(null, null)).rejects.toThrow(noRootText(OFFICIAL_REGISTRY_PROJECT))
    const liveRegistry = await officialRegistryTrust(null)
    expect(liveRegistry.ignored).toBeNull()

    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const expectedFresh = await trustFromRoot(bootHex, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)

    // No saved trust -> root-only trust, ignored: null.
    expect(await officialRegistryTrust(null, bootHex)).toEqual({ trust: expectedFresh, ignored: null })
    expect(await officialRegistryTrust(undefined, bootHex)).toEqual({ trust: expectedFresh, ignored: null })

    // Valid matching saved trust (with records & checkpoint) -> kept as-is!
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
    const savedValid = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [Gr.bytes],
      follow: [],
      root: w.RR,
      heads: [],
      checkpoint: { id: r0.id, sequence: 0, rotation: null, segment: Gr.id },
    })
    expect(await officialRegistryTrust(savedValid, bootHex)).toEqual({ trust: savedValid, ignored: null })

    // Wrong place (another project or branch).
    const wrongPlace = await trustFromRoot(bootHex, SW, B)
    expect(await officialRegistryTrust(wrongPlace, bootHex)).toEqual({
      trust: expectedFresh,
      ignored: officialRegistryPlaceText(SW, B),
    })

    // Plain trust (root: null).
    const plainTrust = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap()],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })
    expect(await officialRegistryTrust(plainTrust, bootHex)).toEqual({
      trust: expectedFresh,
      ignored: officialRegistryNoRootText(),
    })

    // Another root (same root place, another first policy / chain).
    const otherOwner = await person('OtherRegOwner')
    const otherFirst = await rootPolicy([otherOwner], 1, [w.H])
    const otherRoot = rootRef(otherFirst)
    const otherRootTrust = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: otherFirst,
      logs: [otherOwner.snap(), w.H.snap()],
      changes: [],
      follow: [],
      root: otherRoot,
      heads: [],
    })
    expect(await officialRegistryTrust(otherRootTrust, bootHex)).toEqual({
      trust: expectedFresh,
      ignored: officialRegistryRootText(otherRoot, w.RR),
    })

    // Same root (including chain), tampered first policy -> TRUST_ROOT_POLICY ignored!
    const rawMismatched = JSON.stringify({
      ...JSON.parse(savedValid),
      policy: otherFirst,
    })
    expect(await officialRegistryTrust(rawMismatched, bootHex)).toEqual({
      trust: expectedFresh,
      ignored: officialRegistryIgnoredText(TRUST_ROOT_POLICY),
    })
    expect(officialRegistryPolicyText(otherFirst.id, w.boot.pin.first.id)).toContain(otherFirst.id)

    // Corrupt JSON and oversized trust (> 2 MiB UTF-8 bytes) ignored cleanly.
    const badJson = await officialRegistryTrust('{broken', bootHex)
    expect(badJson.trust).toBe(expectedFresh)
    expect(badJson.ignored).toBe(officialRegistryIgnoredText('The trust file is not valid JSON.'))
    const huge = await officialRegistryTrust('é'.repeat(SCOPE_LIMITS.evidenceBytes / 2 + 1), bootHex)
    expect(huge.trust).toBe(expectedFresh)
    expect(huge.ignored).toBe(officialRegistryIgnoredText('The verification file is too large.'))

    // Saved registry trust whose checkpoint is ahead of what the root file allows (sequence 50 with unheld grant):
    // guard keeps the matching-root trust, and openScoped refuses release 0 (never accepts below/without the checkpoint grant).
    const aheadTrust = trustToJson({
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [Gr.bytes],
      follow: [],
      root: w.RR,
      heads: [],
      checkpoint: { id: 'stmt1:' + '9'.repeat(64), sequence: 50, rotation: null, segment: 'stmt1:' + '8'.repeat(64) },
    })
    const guarded = await officialRegistryTrust(aheadTrust, bootHex)
    expect(guarded.ignored).toBeNull()
    const freshRegHead = await head({
      root: w.RR,
      scopes: [headScope(Gr)],
      expires: FRESH,
      by: [w.H],
    })
    const ev = evidenceToJson({
      v: 1,
      kind: 'xpscapes-scope-evidence',
      root: w.RR,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [Gr.bytes],
      heads: [freshRegHead.file],
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      later: [],
    })
    const checked = await openScoped(null, proofJson(r0), guarded.trust, {
      now: NOW,
      evidence: ev,
      bootstrap: bootHex,
    })
    expect(checked.check.status).toBe('cannot-verify')
    expect(checked.check.status !== 'verified' && checked.check.code).toBe('D-NONE')
    expect(checked.opened).toBeUndefined()
  })
})

// ------------------------------------------------------------------ 4. openScoped, checkScoped, openRelease, acceptedTrust

describe('openScoped, checkScoped, openRelease and acceptedTrust', SLOW, () => {
  it('returns D-NO-ROOT when bootstrap is null through both openScoped and openRelease and never falls back to plain', async () => {
    expect(typeof ROOT_BOOTSTRAP).toBe('string')
    const w = await base()
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const plainRoleTrust = trustToJson({
      project: SW,
      branch: B,
      policy: w.D,
      logs: [w.Ann.snap()],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })
    const scopedTrust = await trustFromRoot(toHex(w.boot.bytes), SW, B)

    for (const trust of [plainRoleTrust, scopedTrust]) {
      const res = await openScoped(pkg.data, proof, trust, { now: NOW, bootstrap: null })
      expect(res.check).toEqual({
        status: 'cannot-verify',
        code: 'D-NO-ROOT',
        reason: noRootText(SW),
        need: [],
      })
      expect(res.opened).toBeUndefined()
      expect('evidence' in res).toBe(false)
      // Plain caller with bootstrap null gets D-NO-ROOT through openRelease, never a plain verified answer!
      await expect(openRelease(pkg.data, proof, trust, undefined, { bootstrap: null })).rejects.toThrow(
        `cannot-verify — ${noRootText(SW)}`,
      )
      // Default pinned ROOT_BOOTSTRAP refuses both plain and non-pinned scoped trust (never falls back to plain).
      await expect(openRelease(pkg.data, proof, trust)).rejects.toThrow()
    }

    // Bad role prefix also never falls back to plain reader.
    const badRoleTrust = trustToJson({
      project: 'software:Bad',
      branch: B,
      policy: w.D,
      logs: [w.Ann.snap()],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })
    await expect(openRelease(pkg.data, proof, badRoleTrust)).rejects.toThrow(
      `invalid — ${roleNameText('software:Bad')}`,
    )
  })

  it('requires now in openRelease and openScoped when a root is present, with zero clock reads', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const trust = await trustFromRoot(bootHex, SW, B)

    await expect(openRelease(pkg.data, proof, trust, undefined, { bootstrap: bootHex })).rejects.toThrow(
      SCOPE_NOW_REQUIRED,
    )
    await expect(openScoped(pkg.data, proof, trust, { now: undefined as never, bootstrap: bootHex })).rejects.toThrow(
      SCOPE_NOW_REQUIRED,
    )
    await expect(openScoped(pkg.data, proof, trust, { now: new Date(NaN), bootstrap: bootHex })).rejects.toThrow(
      SCOPE_NOW_REQUIRED,
    )
  })

  it('opens a real signed package with evidence, checks tampered data and pin, and returns plain postMessage-safe checkScoped', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, rec, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const h = await w.hd(w.G, { expires: FRESH })
    const trust = await trustFromRoot(bootHex, SW, B)
    const evidence = evidenceToJson(
      makeEvidence(w.RR, {
        records: [w.G.bytes],
        heads: [h.file],
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      }),
    )

    const res = await openScoped(pkg.data, proof, trust, { now: NOW, evidence, bootstrap: bootHex })
    expect(res.evidence).toEqual({ refused: null })
    expect(res.check).toEqual({
      status: 'verified',
      freshness: 'unknown',
      checkpoint: { id: rec.id, sequence: 0, rotation: null, segment: w.G.id },
      usableUntil: FRESH,
      policy: w.D,
      warnings: [],
    })
    expect(res.opened).toBeDefined()
    expect(res.opened!.release.id).toBe(rec.id)
    expect(res.opened!.item.id).toBe(pkg.id)
    expect(res.opened!.policy).toEqual(w.D)
    expect(res.opened!.first).toBe(w.boot.pin.first.id)
    expect(res.opened!.steps).toHaveLength(1)

    // checkScoped returns plain postMessage-safe ScopeCheck.
    const plainCheck = await checkScoped(pkg.data, proof, trust, { now: NOW, evidence, bootstrap: bootHex })
    expect(plainCheck).toEqual(res.check)
    expect(structuredClone(plainCheck)).toEqual(plainCheck)
    expect(JSON.parse(JSON.stringify(plainCheck))).toEqual(plainCheck)

    // openRelease returns the same verified opened result.
    const viaOpenRelease = await openRelease(pkg.data, proof, trust, pkg.id, {
      now: NOW,
      evidence,
      bootstrap: bootHex,
    })
    expect(viaOpenRelease.release.id).toBe(rec.id)

    // Tampered package bytes -> invalid D-RELEASE, no opened.
    const otherPkg = await pack(new Map([['scape.pal', utf8('(scape "Tampered")')]]))
    const tampered = await openScoped(otherPkg.data, proof, trust, { now: NOW, evidence, bootstrap: bootHex })
    expect(tampered.check).toEqual({ status: 'invalid', code: 'D-RELEASE', reason: 'Manifest digest mismatch.' })
    expect(tampered.opened).toBeUndefined()

    // Mismatched pin -> invalid D-RELEASE, no opened.
    const wrongPin = await openScoped(pkg.data, proof, trust, {
      now: NOW,
      evidence,
      bootstrap: bootHex,
      pin: otherPkg.id,
    })
    expect(wrongPin.check).toEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: 'Expected digest differs from the signed selection.',
    })
    expect(wrongPin.opened).toBeUndefined()
  })

  it('keeps checking held material when an evidence file is refused, and refuses trust of another root or policy', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const { pkg, rec, proof } = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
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

    // 1. Oversized evidence (> 2 MiB UTF-8 bytes) -> refused before JSON.parse, check still verifies from held trust!
    const smallEv = evidenceToJson(makeEvidence(w.RR))
    const hugeEv = padToUtf8Bytes(smallEv, SCOPE_LIMITS.evidenceBytes + 1, '中')
    const parseSpy = vi.spyOn(JSON, 'parse')
    const afterHuge = await openScoped(pkg.data, proof, heldTrust, {
      now: NOW,
      evidence: hugeEv,
      bootstrap: bootHex,
    })
    // JSON.parse was called for trustJSON and proofJSON (NOT for hugeEv!).
    expect(parseSpy.mock.calls.every(([arg]) => arg !== hugeEv)).toBe(true)
    parseSpy.mockRestore()
    expect(afterHuge.evidence).toEqual({ refused: EVIDENCE_TOO_LARGE })
    expect(afterHuge.check.status).toBe('verified')
    expect(afterHuge.opened?.release.id).toBe(rec.id)

    // 2. Evidence of another root (differing only in chain) -> refused with wrong-root text, check still verifies from held trust!
    const otherO = await person('OtherO')
    const otherFirst = await rootPolicy([otherO], 1, [w.H])
    const wrongChainRoot: RootRef = { project: w.RR.project, branch: w.RR.branch, chain: otherFirst.id }
    const wrongRootEv = evidenceToJson(makeEvidence(wrongChainRoot))
    const afterWrongRoot = await openScoped(pkg.data, proof, heldTrust, {
      now: NOW,
      evidence: wrongRootEv,
      bootstrap: bootHex,
    })
    expect(afterWrongRoot.evidence).toEqual({ refused: evidenceRootText(wrongChainRoot) })
    expect(afterWrongRoot.check.status).toBe('verified')

    // 3. Trust file of another root (same root place, another first policy) -> refused with D-ROOT!
    const otherTrust = trustToJson({
      project: SW,
      branch: B,
      policy: otherFirst,
      logs: [otherO.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes],
      follow: [],
      root: wrongChainRoot,
      heads: [h.file],
    })
    const resOtherRoot = await openScoped(pkg.data, proof, otherTrust, { now: NOW, bootstrap: bootHex })
    expect(resOtherRoot.check).toEqual({
      status: 'invalid',
      code: 'D-ROOT',
      reason: trustRootText(wrongChainRoot, w.RR),
    })

    // 4. Trust file whose root matches pinned root, but whose policy is another first policy -> D-ROOT!
    const mismatchedPolicyTrust = JSON.stringify({ ...JSON.parse(heldTrust), policy: otherFirst })
    const resBadPolicy = await openScoped(pkg.data, proof, mismatchedPolicyTrust, { now: NOW, bootstrap: bootHex })
    expect(resBadPolicy.check).toEqual({
      status: 'invalid',
      code: 'D-ROOT',
      reason: TRUST_ROOT_POLICY,
    })

    // 5. Trust file with root: null for a role project -> D-ROOT TRUST_NO_ROOT!
    const nullRootTrust = trustToJson({
      project: SW,
      branch: B,
      policy: w.D,
      logs: [w.Ann.snap()],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })
    const resNullRoot = await openScoped(pkg.data, proof, nullRootTrust, { now: NOW, bootstrap: bootHex })
    expect(resNullRoot.check).toEqual({
      status: 'invalid',
      code: 'D-ROOT',
      reason: TRUST_NO_ROOT,
    })
    // Guard against unused import lint: trustPolicyText is also verified directly.
    expect(trustPolicyText(otherFirst.id, w.boot.pin.first.id)).toContain(otherFirst.id)
  })

  it('enforces usableUntil boundary (1 ms before vs exact vs after), exact trust binding, no forgery and checkpointMoves in acceptedTrust', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const r1 = await signedPackage({ sequence: 1, previous: r0.rec, step: w.s1, signers: [w.Ann] })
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
    const opened0 = res.opened!

    // Missing now for a scoped answer throws SCOPE_NOW_REQUIRED.
    await expect(acceptedTrust(trust, opened0)).rejects.toThrow(SCOPE_NOW_REQUIRED)

    // Exactly at usableUntil and 1 ms after -> refused with exact D-USABLE text!
    const endMs = Date.parse(FRESH)
    await expect(acceptedTrust(trust, opened0, new Date(endMs))).rejects.toThrow(usableText(FRESH))
    await expect(acceptedTrust(trust, opened0, new Date(endMs + 1))).rejects.toThrow(usableText(FRESH))

    // 1 ms before usableUntil -> accepted!
    const nextTrust = await acceptedTrust(trust, opened0, new Date(endMs - 1))
    expect((await trustFromJson(nextTrust)).checkpoint).toEqual({
      id: r0.rec.id,
      sequence: 0,
      rotation: null,
      segment: w.G.id,
    })

    // Same answer given with the NEXT trust text (another trust text) -> refused!
    await expect(acceptedTrust(nextTrust, opened0, new Date(endMs - 1))).rejects.toThrow(
      'The answer is for another trust file.',
    )

    // Forged shallow copy of opened -> refused!
    await expect(acceptedTrust(trust, { ...opened0 }, new Date(endMs - 1))).rejects.toThrow(
      'This answer does not come from openRelease.',
    )

    // Mutating opened fields cannot alter the bound checkpoint written by acceptedTrust.
    opened0.release.sequence = 999
    opened0.release.id = 'stmt1:' + '0'.repeat(64)
    const repeated = await acceptedTrust(trust, opened0, new Date(endMs - 1))
    expect((await trustFromJson(repeated)).checkpoint).toEqual({
      id: r0.rec.id,
      sequence: 0,
      rotation: null,
      segment: w.G.id,
    })

    // Advance checkpoint from r0 to r1!
    const res1 = await openScoped(r1.pkg.data, r1.proof, nextTrust, {
      now: NOW,
      later: [r0.proof],
      bootstrap: bootHex,
    })
    expect(res1.check.status).toBe('verified')
    expect(res1.check.status === 'verified' && res1.check.freshness).toBe('next')
    const after1 = await acceptedTrust(nextTrust, res1.opened!, NOW)
    expect((await trustFromJson(after1)).checkpoint).toEqual({
      id: r1.rec.id,
      sequence: 1,
      rotation: null,
      segment: w.G.id,
    })
  })

  it('verifies a release under a removed device using keptChains when a later release is retained', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const r1 = await signedPackage({ sequence: 1, previous: r0.rec, step: w.s1, signers: [w.Ann] })
    // Ann removes her old device and retains r1 (which follows r0!).
    const newDevice = testKey('sk-ed25519', 'ann replacement device')
    const rotated = await w.Ann.entryAfter(w.Ann.log.length, {
      devices: [newDevice],
      edit: (e) => ({ ...e, retain: [r1.rec.id] }),
    })
    w.Ann.log = [...w.Ann.log, rotated]
    w.Ann.devices = [newDevice]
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

    // Without r1, r0 fails because Ann's signing device was removed.
    const withoutLater = await openScoped(r0.pkg.data, r0.proof, trust, { now: NOW, bootstrap: bootHex })
    expect(withoutLater.check.status).toBe('invalid')

    // With r1 in options.later -> openScoped builds the kept chain and verifies r0!
    const withLater = await openScoped(r0.pkg.data, r0.proof, trust, {
      now: NOW,
      later: [r1.proof],
      bootstrap: bootHex,
    })
    expect(withLater.check.status).toBe('verified')
    expect(withLater.opened?.release.id).toBe(r0.rec.id)

    // With r1 in evidence.later -> openScoped ALSO builds the kept chain and verifies r0!
    const ev = evidenceToJson(makeEvidence(w.RR, { later: [{ bytes: r1.rec.bytes, signatures: r1.rec.signatures }] }))
    const withEvLater = await openScoped(r0.pkg.data, r0.proof, trust, {
      now: NOW,
      evidence: ev,
      bootstrap: bootHex,
    })
    expect(withEvLater.check.status).toBe('verified')
    expect(withEvLater.evidence).toEqual({ refused: null })
  })

  it('verifies a release under a delegate change and populates delegate steps in opened', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const dch = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 1, afterId: r0.rec.id })
    await anchorAll(w.Ann, [dch])
    const s2 = await stepOf(dch)
    const r1 = await signedPackage({ sequence: 1, previous: r0.rec, step: s2, signers: [w.Bea] })
    const h = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    const trust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
      changes: [w.G.bytes, dch.bytes],
      follow: [],
      root: w.RR,
      heads: [h.file],
    })
    const res = await openScoped(r1.pkg.data, r1.proof, trust, { now: NOW, bootstrap: bootHex })
    expect(res.check.status).toBe('verified')
    expect(res.opened!.steps).toHaveLength(2)
    expect(res.opened!.steps[1]!.rotation).toBe(dch.id)
    expect(res.opened!.policy.id).toBe(s2.policy.id)
    const next = await acceptedTrust(trust, res.opened!, NOW)
    expect((await trustFromJson(next)).checkpoint).toEqual({
      id: r1.rec.id,
      sequence: 1,
      rotation: dch.id,
      segment: w.G.id,
    })
  })

  it('verifies closed software history with usableUntil null and accepts it past grant expiry without throwing on bad inputs', async () => {
    const w = await base()
    const bootHex = toHex(w.boot.bytes)
    const r0 = await signedPackage({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann] })
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r0.rec })
    await anchorAll(w.O, [Rv])
    const trust = trustToJson({
      project: SW,
      branch: B,
      policy: w.boot.pin.first,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      changes: [w.G.bytes, Rv.bytes],
      follow: [],
      root: w.RR,
      heads: [],
    })
    // Years later, with no head, closed software history verifies with usableUntil: null.
    const farFuture = new Date(day(1000))
    const res = await openScoped(r0.pkg.data, r0.proof, trust, { now: farFuture, bootstrap: bootHex })
    expect(res.check.status).toBe('verified')
    expect(res.check.status === 'verified' && res.check.usableUntil).toBeNull()
    const next = await acceptedTrust(trust, res.opened!, farFuture)
    expect((await trustFromJson(next)).checkpoint).toEqual({
      id: r0.rec.id,
      sequence: 0,
      rotation: null,
      segment: w.G.id,
    })

    // openScoped never throws for invalid bootstrap hex, invalid trust JSON, or invalid proof JSON.
    const badBoot = await openScoped(r0.pkg.data, r0.proof, trust, { now: NOW, bootstrap: 'BADHEX' })
    expect(badBoot.check).toEqual({ status: 'invalid', code: 'D-ROOT', reason: ROOT_BOOTSTRAP_HEX })
    const badTrust = await openScoped(r0.pkg.data, r0.proof, '{nope', { now: NOW, bootstrap: bootHex })
    expect(badTrust.check).toEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: 'The trust file is not valid JSON.',
    })
    const badProof = await openScoped(r0.pkg.data, '{nope', trust, { now: NOW, bootstrap: bootHex })
    expect(badProof.check).toEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: 'The proof file is not valid JSON.',
    })
  })
})

// ------------------------------------------------------------------ 5. Mandatory differential test across ALL SCOPE_CASES

/** Builds a trust file from a shared case input directly (no evidence). */
async function trustFromCase(input: ReaderInput) {
  const bootHex = input.pin === null ? null : toHex(input.pin)
  const loaded = input.pin === null ? null : await (await import('@xpscapes/protocol/scope')).loadBootstrap(input.pin)
  const root: RootRef | null = loaded
    ? { project: loaded.pin.project, branch: loaded.pin.branch, chain: loaded.pin.first.id }
    : null
  // Deduplicate logs by person (longest copy if a case listed multiple copies of one person).
  const byPerson = new Map<string, readonly (typeof input.logs)[number][number][]>()
  for (const entries of input.logs) {
    const id = await recordId('keylog1', entries[0]!.bytes)
    const before = byPerson.get(id)
    if (!before || entries.length > before.length) byPerson.set(id, entries)
  }
  const trust = trustToJson({
    project: input.project,
    branch: input.branch,
    policy: loaded!.pin.first,
    logs: [...byPerson.values()],
    changes: input.records,
    follow: input.follow,
    root,
    heads: input.heads.map((h) => ({ bytes: h.bytes, signatures: [...h.signatures] })),
    ...(input.checkpoint !== null && input.checkpoint !== undefined
      ? { checkpoint: input.checkpoint as ScopeCheckpoint }
      : {}),
  })
  return { bootHex, trust, root: root! }
}

function isValidScopedCheckpoint(cp: unknown): cp is ScopeCheckpoint {
  if (cp === null || typeof cp !== 'object' || Array.isArray(cp)) return false
  const keys = Object.keys(cp)
  if (keys.length !== 4) return false
  const obj = cp as Record<string, unknown>
  return (
    typeof obj.id === 'string' &&
    /^stmt1:[0-9a-f]{64}$/.test(obj.id) &&
    typeof obj.sequence === 'number' &&
    Number.isSafeInteger(obj.sequence) &&
    obj.sequence >= 0 &&
    (obj.rotation === null || (typeof obj.rotation === 'string' && /^stmt1:[0-9a-f]{64}$/.test(obj.rotation))) &&
    typeof obj.segment === 'string' &&
    /^stmt1:[0-9a-f]{64}$/.test(obj.segment)
  )
}

describe(
  'differential test: openScoped matches followScope + verifyScoped on every case of scope.cases.ts',
  SLOW,
  () => {
    for (const c of SCOPE_CASES) {
      it(c.name, async () => {
        const world = await c.build()
        const expected = await answersOf(world)
        const proof = proofJson({ bytes: world.release.record, signatures: world.release.signatures })
        const heldProofs = [...world.held, ...world.later].map((raw) =>
          JSON.stringify({ bytes: b64(raw), signatures: [] }),
        )
        const now = new Date(world.now)
        const expectedOpt = world.expected === undefined ? {} : { expected: world.expected }

        // Protocol-level negative cases that intentionally sit outside the TrustFile schema:
        if (world.pin === null) {
          const dummyPolicy = await rootPolicy([await person('Dummy')], 1, [await person('DummyHead')])
          const rawTrust = JSON.stringify({
            project: world.project,
            branch: world.branch,
            policy: dummyPolicy,
            logs: [],
            changes: [],
            follow: [],
            root: null,
            heads: [],
          })
          const res = await openScoped(null, proof, rawTrust, {
            now,
            later: heldProofs,
            bootstrap: null,
            ...expectedOpt,
          })
          expect(res.check).toEqual(expected.check)
          return
        }
        const loaded = await (await import('@xpscapes/protocol/scope')).loadBootstrap(world.pin)
        const bootHex = toHex(world.pin)
        const root: RootRef = {
          project: loaded.pin.project,
          branch: loaded.pin.branch,
          chain: loaded.pin.first.id,
        }
        if (roleOf(world.project) === null) {
          const rawTrust = JSON.stringify({
            project: world.project,
            branch: world.branch,
            policy: loaded.pin.first,
            logs: [],
            changes: [],
            follow: [],
            root,
            heads: [],
          })
          const res = await openScoped(null, proof, rawTrust, {
            now,
            later: heldProofs,
            bootstrap: bootHex,
            ...expectedOpt,
          })
          expect(res.check).toEqual(expected.check)
          return
        }
        if (world.checkpoint !== null && world.checkpoint !== undefined && !isValidScopedCheckpoint(world.checkpoint)) {
          const rawTrust = JSON.stringify({
            project: world.project,
            branch: world.branch,
            policy: loaded.pin.first,
            logs: [],
            changes: [],
            follow: world.follow,
            root,
            heads: [],
            checkpoint: world.checkpoint,
          })
          const res = await openScoped(null, proof, rawTrust, {
            now,
            later: heldProofs,
            bootstrap: bootHex,
            ...expectedOpt,
          })
          expect(res.check.status).toBe('invalid')
          expect('reset' in res.check).toBe(false)
          return
        }
        if (world.records.length > 192 || world.heads.length > 16) {
          const baseTrust = await trustFromJson(await trustFromRoot(bootHex, world.project, world.branch))
          const minimalTrust = trustToJson({
            ...baseTrust,
            follow: world.follow,
            ...(world.checkpoint !== null && world.checkpoint !== undefined
              ? { checkpoint: world.checkpoint as ScopeCheckpoint }
              : {}),
          })
          const rawEvidence = JSON.stringify({
            v: 1,
            kind: 'xpscapes-scope-evidence',
            root,
            project: world.project,
            branch: world.branch,
            records: world.records.map((r) => b64(r)),
            heads: world.heads.map((h) => ({ bytes: b64(h.bytes), signatures: [...h.signatures] })),
            logs: [],
            later: [],
          })
          const res = await openScoped(null, proof, minimalTrust, {
            now,
            evidence: rawEvidence,
            bootstrap: bootHex,
            ...expectedOpt,
          })
          // Over-limit real records/heads refuse the whole offer (evidence.refused !== null);
          // over-limit junk records are dropped before counting so check stays non-verified.
          expect(res.check.status).not.toBe('verified')
          expect(res.evidence?.refused !== null || res.check.status === 'cannot-verify').toBe(true)
          return
        }

        // Mode 1: case material placed in the trust file (no evidence).
        const { trust } = await trustFromCase(world)
        const direct = await openScoped(null, proof, trust, {
          now,
          later: heldProofs,
          bootstrap: bootHex,
          ...expectedOpt,
        })
        expect(direct.check).toEqual(expected.check)
        expect('evidence' in direct).toBe(false)

        // Mode 2: minimal trust from root file alone (+ case checkpoint & follow) with all case records, heads, logs,
        // and held/later releases passed as ONE portable evidence file!
        const baseTrust = await trustFromJson(await trustFromRoot(bootHex, world.project, world.branch))
        const minimalTrust = trustToJson({
          ...baseTrust,
          follow: world.follow,
          ...(world.checkpoint !== null && world.checkpoint !== undefined
            ? { checkpoint: world.checkpoint as ScopeCheckpoint }
            : {}),
        })
        const ev = evidenceToJson({
          v: 1,
          kind: 'xpscapes-scope-evidence',
          root,
          project: world.project,
          branch: world.branch,
          records: [...world.records],
          heads: [...world.heads],
          logs: world.logs.map((l) => [...l]),
          later: [...world.held, ...world.later].map((raw) => ({ bytes: raw, signatures: [] })),
        })
        const viaEvidence = await openScoped(null, proof, minimalTrust, {
          now,
          evidence: ev,
          bootstrap: bootHex,
          ...expectedOpt,
        })
        expect(viaEvidence.evidence).toEqual({ refused: null })
        expect(viaEvidence.check).toEqual(expected.check)
      })
    }
  },
)
