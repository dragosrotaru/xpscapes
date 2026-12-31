import { test } from 'node:test'
import assert from 'node:assert/strict'
import { directoryFiles, signedStatement } from '../../../lib/testing/statement.mjs'
import { scopedFiles } from '../../../lib/testing/scoped-statement.mjs'
import {
  effectiveRegistryDeadline,
  mayKeep,
  ROOT_BOOTSTRAP,
} from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import {
  acceptedTrust,
  checkScoped,
  officialRegistryTrust,
  openScoped,
  trustFromJson,
  trustFromRoot,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { CLI_BOOTSTRAP } from './check-cli.ts'
import { REGISTRY_BOOTSTRAP } from '../../explore/_services/recovery.ts'

const at = Date.UTC(2027, 1, 1, 14)
const ordinary = (project) => signedStatement(project, 'statements/software.json', () => ({ sequence: 0 }))

test('site built-in bootstrap pins match the protocol ROOT_BOOTSTRAP constant', () => {
  assert.equal(CLI_BOOTSTRAP, ROOT_BOOTSTRAP)
  assert.equal(REGISTRY_BOOTSTRAP, ROOT_BOOTSTRAP)
  assert.equal(typeof ROOT_BOOTSTRAP, 'string')
})

for (const project of ['software:xpscapes-cli', 'registry:xpscapes']) {
  test(project + ' verifies through openScoped and checkScoped with real grants, heads, and expiry', async () => {
    const input = project.startsWith('registry')
      ? await directoryFiles([], { expires: new Date(at + 60_000).toISOString() }, project)
      : await ordinary(project)
    const files = await scopedFiles(input, { now: at, listEnd: at + 5000 })
    const data = new Uint8Array(await files.file.arrayBuffer())
    const proof = await files.proof.text()
    const evidenceText = await files.evidence.text()

    // Start from the root file alone through trustFromRoot and merge the portable evidence file.
    const rootOnlyTrust = await trustFromRoot(files.bootstrapHex, project, 'main')
    const initial = await trustFromJson(rootOnlyTrust)
    assert.equal(initial.changes.length, 0)
    assert.equal(initial.heads.length, 0)
    assert.equal(initial.checkpoint, undefined)

    // With bootstrap: null, role projects always answer D-NO-ROOT.
    const noRoot = await checkScoped(data, proof, rootOnlyTrust, {
      now: new Date(at),
      evidence: evidenceText,
      bootstrap: null,
    })
    assert.equal(noRoot.status, 'cannot-verify')
    assert.equal(noRoot.code, 'D-NO-ROOT')

    const result = await openScoped(data, proof, rootOnlyTrust, {
      now: new Date(at),
      evidence: evidenceText,
      bootstrap: files.bootstrapHex,
    })
    assert.equal(result.evidence?.refused, null)
    assert.equal(result.check.status, 'verified')
    assert.ok(result.opened)
    assert.equal(result.check.checkpoint.segment, files.grant)
    assert.equal(result.check.usableUntil, files.expires)
    assert.ok(mayKeep(result.check, new Date(at + 4999)))
    assert.equal(mayKeep(result.check, new Date(at + 5000)), false)

    // Plain postMessage-safe checkScoped result matches.
    const plainCheck = structuredClone(
      await checkScoped(data, proof, rootOnlyTrust, {
        now: new Date(at),
        evidence: evidenceText,
        bootstrap: files.bootstrapHex,
      }),
    )
    assert.deepEqual(plainCheck, result.check)

    // Save the next trust file via acceptedTrust before expiry; blocked at or after expiry.
    const saved = await acceptedTrust(rootOnlyTrust, result.opened, new Date(at + 4999))
    await assert.rejects(acceptedTrust(rootOnlyTrust, result.opened, new Date(at + 5000)), /verify again|ended/i)

    // After head expiry: new check returns D-NO-HEAD; re-check of accepted release differs by role.
    const expired = await checkScoped(data, proof, rootOnlyTrust, {
      now: new Date(at + 5000),
      evidence: evidenceText,
      bootstrap: files.bootstrapHex,
    })
    assert.equal(expired.status, 'cannot-verify')
    assert.equal(expired.code, 'D-NO-HEAD')

    const revisit = await checkScoped(data, proof, saved, {
      now: new Date(at + 5000),
      bootstrap: files.bootstrapHex,
    })
    if (project.startsWith('registry')) {
      assert.equal(revisit.status, 'cannot-verify')
      assert.equal(revisit.code, 'D-NO-HEAD')
    } else {
      assert.equal(revisit.status, 'verified')
      assert.equal(revisit.freshness, 'same')
      assert.equal(revisit.usableUntil, null)
    }

    // Evidence file form has the exact 9 keys.
    const offer = JSON.parse(evidenceText)
    assert.equal(offer.kind, 'xpscapes-scope-evidence')
    assert.deepEqual(Object.keys(offer).toSorted(), [
      'branch',
      'heads',
      'kind',
      'later',
      'logs',
      'project',
      'records',
      'root',
      'v',
    ])

    // Another root refuses the evidence and cannot verify.
    const other = await scopedFiles(input, { now: at, issuer: 'Another test owner' })
    const otherTrust = await trustFromRoot(other.bootstrapHex, project, 'main')
    const wrongRoot = await openScoped(data, proof, otherTrust, {
      now: new Date(at),
      evidence: evidenceText,
      bootstrap: other.bootstrapHex,
    })
    assert.equal(wrongRoot.check.status, 'cannot-verify')
    assert.match(wrongRoot.evidence?.refused ?? '', /not for the root that you pinned/)

    // Earlier grant expiry bounds usableUntil and triggers D-EXPIRED.
    const earlier = await scopedFiles(input, { now: at, grantEnd: at + 3000 })
    const earlierTrust = await trustFromRoot(earlier.bootstrapHex, project, 'main')
    const earlierCheck = await checkScoped(data, proof, earlierTrust, {
      now: new Date(at),
      evidence: await earlier.evidence.text(),
      bootstrap: earlier.bootstrapHex,
    })
    assert.equal(earlierCheck.status, 'verified')
    assert.equal(Date.parse(earlierCheck.usableUntil), at + 3000)
    const afterGrant = await checkScoped(data, proof, earlierTrust, {
      now: new Date(at + 3000),
      evidence: await earlier.evidence.text(),
      bootstrap: earlier.bootstrapHex,
    })
    assert.equal(afterGrant.code, 'D-EXPIRED')

    // Revoked grant returns D-NOT-COVERED.
    const withdrawn = await scopedFiles(input, { now: at, withdrawn: true })
    const withdrawnTrust = await trustFromRoot(withdrawn.bootstrapHex, project, 'main')
    const revokedCheck = await checkScoped(data, proof, withdrawnTrust, {
      now: new Date(at),
      evidence: await withdrawn.evidence.text(),
      bootstrap: withdrawn.bootstrapHex,
    })
    assert.equal(revokedCheck.code, 'D-NOT-COVERED')

    // Official registry guard accepts matching saved trust and ignores mismatched trust.
    if (project === 'registry:xpscapes') {
      const kept = await officialRegistryTrust(saved, files.bootstrapHex)
      assert.equal(kept.ignored, null)
      assert.equal(kept.trust, saved)

      const ignoredWrongRoot = await officialRegistryTrust(saved, other.bootstrapHex)
      assert.match(ignoredWrongRoot.ignored ?? '', /not for the pinned root/)
      assert.notEqual(ignoredWrongRoot.trust, saved)

      const regDeadline = effectiveRegistryDeadline(
        result.check.usableUntil,
        { expires: new Date(at + 60_000).toISOString() },
        { expires: new Date(at + 30_000).toISOString() },
      )
      assert.equal(regDeadline, at + 5000)
    }
  })
}
