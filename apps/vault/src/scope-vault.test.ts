import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { policyId, type PolicyContent } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy } from '@xpscapes/protocol/release'
import {
  CHECKPOINT_GRANT,
  CHECKPOINT_ROTATION,
  checkpointConflict,
  checkpointOlder,
  effectiveRegistryDeadline,
  folderName,
  noRootText,
  ROOT_BOOTSTRAP,
} from '@xpscapes/protocol/scope'
import {
  anchorAll,
  bootstrap as makeRootBootstrap,
  day,
  grant as makeScopeGrant,
  head as makeScopeHead,
  headScope,
  person as makeScopePerson,
  renewal as makeScopeRenewal,
  revoke as makeScopeRevoke,
  rootPolicy,
  rootRef,
  type Person,
} from '@xpscapes/protocol/scope/testing'
import { pack } from '@xpscapes/scape-core/package'
import { evidenceToJson, OFFICIAL_REGISTRY_BRANCH, OFFICIAL_REGISTRY_PROJECT } from '@xpscapes/scape-core/proof'
import { afterEach, describe, expect, it } from 'vitest'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { encodeB64 } from './lib/store.ts'
import { VAULT_ROOT_BOOTSTRAP } from './modules/nodes/_domain/registry.ts'
import { NodesRepo } from './modules/nodes/_repo/nodes-repo.ts'
import { NodesService } from './modules/nodes/_services/nodes-service.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { ROOT_MISMATCH_MESSAGE, ScopeFilesRepo } from './modules/scapes/_repo/scope-files-repo.ts'
import { ScapesService } from './modules/scapes/_services/scapes-service.ts'

const encodeHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const utf8 = (s: string) => new TextEncoder().encode(s)
const scopeIso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

const tempDirs: string[] = []
const runningApps: RunningVaultApp[] = []

function makeHome(prefix = 'xps-scope-vault-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (runningApps.length) {
    await runningApps
      .pop()!
      .stop()
      .catch(() => {})
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeDelegatePolicy(owner: Person): Promise<OwnerPolicy> {
  const body: PolicyContent = { owners: [owner.id], threshold: 1 }
  return { id: await policyId(body), ...body }
}

type RegistryNodeInput = {
  nodeKey: string
  originHint: string
  operator: string
  operatorStatement?: string
  roles?: string[]
  region?: string
  since: string
  expires: string
}

async function buildSignedRegistryPackage(options: {
  signer: Person
  policy: OwnerPolicy
  project?: string
  branch?: string
  sequence: number
  previous: string | null
  issued: string
  expires: string
  innerSequence?: number
  nodes: readonly RegistryNodeInput[]
}) {
  const project = options.project ?? OFFICIAL_REGISTRY_PROJECT
  const branch = options.branch ?? OFFICIAL_REGISTRY_BRANCH
  const doc = {
    v: 1,
    kind: 'node-registry',
    sequence: options.innerSequence ?? options.sequence,
    issued: options.issued,
    expires: options.expires,
    nodes: options.nodes.map((n) => ({
      nodeKey: n.nodeKey,
      originHint: n.originHint,
      operator: n.operator,
      ...(n.operatorStatement !== undefined ? { operatorStatement: n.operatorStatement } : {}),
      roles: n.roles ?? ['seed', 'mirror'],
      region: n.region ?? 'us-east',
      since: n.since,
      expires: n.expires,
    })),
  }
  const pkg = await pack(
    new Map([
      ['scape.pal', utf8('(scape "Node Registry" :language 2)\n')],
      ['statements/nodes.json', utf8(JSON.stringify(doc))],
    ]),
  )
  const relBytes = encodeRelease({
    v: 1,
    kind: 'release',
    project,
    branch,
    commit: { algorithm: 'sha1', id: (options.sequence + 1).toString(16).padStart(40, '0') },
    manifest: pkg.id,
    previous: options.previous,
    sequence: options.sequence,
    policy: options.policy.id,
    signers: [{ person: options.signer.id, keylog: await options.signer.head() }],
  })
  const releaseId = await recordId('stmt1', relBytes)
  const dev = options.signer.devices[0]!
  const proof = {
    bytes: encodeB64(relBytes),
    signatures: [
      {
        person: options.signer.id,
        key: dev.publicKey,
        signature: await dev.sign(relBytes, RELEASE_NAMESPACE),
      },
    ],
  }
  return { pkg, relBytes, releaseId, proof, doc }
}

async function authedPost(app: RunningVaultApp, path: string, body: unknown) {
  return fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: { Origin: app.url, 'Content-Type': 'application/json', 'X-XP-Token': app.csrfToken },
    body: JSON.stringify(body),
  })
}

describe('Vault scoped root bootstrap pinning, registry re-verification, and checkpoint guards', () => {
  it('pins the default bootstrap directly to ROOT_BOOTSTRAP and refuses attacker-supplied trust/root/bootstrap in HTTP body', async () => {
    const home = makeHome()
    const repo = new NodesRepo(home)
    const checkpoints = new CheckpointsRepo(home)
    const defaultNodes = new NodesService({ repo, checkpoints })
    const defaultScapes = new ScapesService(checkpoints)

    // Built-in default equals protocol ROOT_BOOTSTRAP (pinned live ceremony root).
    expect(VAULT_ROOT_BOOTSTRAP).toBe(ROOT_BOOTSTRAP)
    expect(defaultNodes.rootBootstrapHex).toBe(ROOT_BOOTSTRAP)
    expect(defaultScapes.rootBootstrapHex).toBe(ROOT_BOOTSTRAP)
    expect(typeof ROOT_BOOTSTRAP).toBe('string')

    // Build an attacker root and attacker-signed registry package.
    const attackerRootOwner = await makeScopePerson('attacker-root-owner')
    const attackerHeadSigner = await makeScopePerson('attacker-head-signer')
    const attackerDelegate = await makeScopePerson('attacker-delegate')
    const attackerRootPolicy = await rootPolicy([attackerRootOwner], 1, [attackerHeadSigner], 1)
    const attackerRoot = rootRef(attackerRootPolicy, 'evil', 'root')
    const attackerBoot = await makeRootBootstrap(
      attackerRootPolicy,
      [attackerRootOwner, attackerHeadSigner],
      'evil',
      'root',
    )
    const attackerDelegatePolicy = await makeDelegatePolicy(attackerDelegate)
    const now = new Date()
    const attackerGrant = await makeScopeGrant({
      root: attackerRoot,
      delegate: attackerDelegatePolicy,
      previous: null,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expires: scopeIso(now.getTime() + 180 * 86_400_000),
    })
    await anchorAll(attackerRootOwner, [attackerGrant])
    const attackerHead = await makeScopeHead({
      root: attackerRoot,
      by: [attackerHeadSigner],
      scopes: [headScope(attackerGrant)],
      expires: scopeIso(now.getTime() + 14 * 86_400_000),
    })
    const attackerEvidence = evidenceToJson({
      v: 1,
      kind: 'xpscapes-scope-evidence',
      root: attackerRoot,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [attackerGrant.bytes],
      heads: [attackerHead.file],
      logs: [attackerRootOwner.snap(), attackerHeadSigner.snap(), attackerDelegate.snap()],
      later: [],
    })
    const attackerPkg = await buildSignedRegistryPackage({
      signer: attackerDelegate,
      policy: attackerDelegatePolicy,
      sequence: 0,
      previous: null,
      issued: now.toISOString(),
      expires: scopeIso(now.getTime() + 60 * 86_400_000),
      nodes: [
        {
          nodeKey: 'nodekey1:' + 'a'.repeat(64),
          originHint: 'https://evil-node.example',
          operator: attackerDelegate.id,
          operatorStatement: 'stmt1:' + 'a'.repeat(64),
          since: now.toISOString(),
          expires: scopeIso(now.getTime() + 60 * 86_400_000),
        },
      ],
    })

    // 1a. Vault with null bootstrap answers D-NO-ROOT even when request supplies attacker trust/root/bootstrap.
    const noRootApp = await startVaultApp({
      homeDir: makeHome(),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
      rootBootstrapHex: null,
    })
    runningApps.push(noRootApp)
    const noRootRes = await authedPost(noRootApp, '/api/nodes/registry', {
      packageBase64: encodeB64(attackerPkg.pkg.data),
      proof: attackerPkg.proof,
      evidence: attackerEvidence,
      trust: {
        policy: attackerDelegatePolicy,
        logs: [attackerDelegate.snap().map((e) => ({ bytes: encodeB64(e.bytes), signatures: [...e.signatures] }))],
      },
      root: attackerRoot,
      bootstrap: encodeHex(attackerBoot.bytes),
    })
    expect(noRootRes.status).toBe(422)
    const noRootBody = (await noRootRes.json()) as { code?: string; error?: string }
    expect(noRootBody.code).toBe('D-NO-ROOT')
    expect(noRootBody.error).toBe(noRootText(OFFICIAL_REGISTRY_PROJECT))
    expect(
      existsSync(
        join(
          noRootApp.homeDir,
          'releases',
          folderName(OFFICIAL_REGISTRY_PROJECT),
          folderName(OFFICIAL_REGISTRY_BRANCH),
          'root.json',
        ),
      ),
    ).toBe(false)

    // 1b. Default Vault (pinned to live ROOT_BOOTSTRAP) also refuses attacker trust/root/bootstrap in HTTP body.
    const defaultApp = await startVaultApp({ homeDir: makeHome(), host: '127.0.0.1', port: 0, scryptN: 1024 })
    runningApps.push(defaultApp)
    const pinnedRejectRes = await authedPost(defaultApp, '/api/nodes/registry', {
      packageBase64: encodeB64(attackerPkg.pkg.data),
      proof: attackerPkg.proof,
      evidence: attackerEvidence,
      trust: {
        policy: attackerDelegatePolicy,
        logs: [attackerDelegate.snap().map((e) => ({ bytes: encodeB64(e.bytes), signatures: [...e.signatures] }))],
      },
      root: attackerRoot,
      bootstrap: encodeHex(attackerBoot.bytes),
    })
    expect(pinnedRejectRes.status).toBe(422)
    expect(
      existsSync(
        join(
          defaultApp.homeDir,
          'releases',
          folderName(OFFICIAL_REGISTRY_PROJECT),
          folderName(OFFICIAL_REGISTRY_BRANCH),
        ),
      ),
    ).toBe(false)

    // 2. Pinned Vault ignores attacker trust/root/bootstrap and refuses attacker's release under the pinned root.
    const realOwner = await makeScopePerson('real-pin-owner')
    const realHead = await makeScopePerson('real-pin-head')
    const realRootPolicy = await rootPolicy([realOwner], 1, [realHead], 1)
    const realBoot = await makeRootBootstrap(realRootPolicy, [realOwner, realHead], 'xpscapes', 'root')
    const pinnedApp = await startVaultApp({
      homeDir: makeHome(),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
      rootBootstrapHex: encodeHex(realBoot.bytes),
    })
    runningApps.push(pinnedApp)

    const attackerRes = await authedPost(pinnedApp, '/api/nodes/registry', {
      packageBase64: encodeB64(attackerPkg.pkg.data),
      proof: attackerPkg.proof,
      evidence: attackerEvidence,
      trust: { policy: attackerDelegatePolicy, logs: [] },
      root: attackerRoot,
      bootstrap: encodeHex(attackerBoot.bytes),
    })
    expect(attackerRes.status).toBe(422)
    const attackerBody = (await attackerRes.json()) as { code?: string; evidenceRefused?: string }
    expect(attackerBody.code).toBe('D-NONE')
    expect(attackerBody.evidenceRefused).toContain('not for the root that you pinned')
    expect(
      existsSync(
        join(
          pinnedApp.homeDir,
          'releases',
          folderName(OFFICIAL_REGISTRY_PROJECT),
          folderName(OFFICIAL_REGISTRY_BRANCH),
        ),
      ),
    ).toBe(false)
  })

  it('enforces registry scope place, operatorStatement, 180-day and 15-minute rules, and root.json mismatch guard', async () => {
    const home = makeHome()
    const rootOwner = await makeScopePerson('rules-root-owner')
    const headSigner = await makeScopePerson('rules-head-signer')
    const delegate = await makeScopePerson('rules-delegate')
    const rootFirst = await rootPolicy([rootOwner], 1, [headSigner], 1)
    const root = rootRef(rootFirst, 'xpscapes', 'root')
    const boot = await makeRootBootstrap(rootFirst, [rootOwner, headSigner], 'xpscapes', 'root')
    const bootHex = encodeHex(boot.bytes)
    const delegatePolicy = await makeDelegatePolicy(delegate)

    const regGrant = await makeScopeGrant({
      root,
      delegate: delegatePolicy,
      previous: null,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expires: day(300),
    })
    const swGrant = await makeScopeGrant({
      root,
      delegate: delegatePolicy,
      previous: null,
      project: 'software:xpscapes-cli',
      branch: 'main',
      expires: day(300),
    })
    await anchorAll(rootOwner, [regGrant, swGrant])
    const freshHead = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(regGrant), headScope(swGrant)],
      expires: day(44),
    })
    const evidence = evidenceToJson({
      v: 1,
      kind: 'xpscapes-scope-evidence',
      root,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [regGrant.bytes],
      heads: [freshHead.file],
      logs: [rootOwner.snap(), headSigner.snap(), delegate.snap()],
      later: [],
    })

    const now = new Date(day(30))
    const checkpoints = new CheckpointsRepo(home)
    const service = new NodesService({ repo: new NodesRepo(home), checkpoints, rootBootstrapHex: bootHex })

    // 1. Software project release sent to registry importer -> D-PLACE (403).
    const swPkg = await buildSignedRegistryPackage({
      signer: delegate,
      policy: delegatePolicy,
      project: 'software:xpscapes-cli',
      branch: 'main',
      sequence: 0,
      previous: null,
      issued: day(30),
      expires: day(90),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://n1.example',
          operator: delegate.id,
          operatorStatement: 'stmt1:' + '1'.repeat(64),
          since: day(29),
          expires: day(90),
        },
      ],
    })
    await expect(
      service.importSignedRegistryRelease({
        packageBase64: encodeB64(swPkg.pkg.data),
        proof: swPkg.proof,
        evidence,
        now,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'D-PLACE' })

    // 2. Missing operatorStatement -> 400.
    const noOpStmt = await buildSignedRegistryPackage({
      signer: delegate,
      policy: delegatePolicy,
      sequence: 0,
      previous: null,
      issued: day(30),
      expires: day(90),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://n1.example',
          operator: delegate.id,
          since: day(29),
          expires: day(90),
        },
      ],
    })
    await expect(
      service.importSignedRegistryRelease({
        packageBase64: encodeB64(noOpStmt.pkg.data),
        proof: noOpStmt.proof,
        evidence,
        now,
      }),
    ).rejects.toMatchObject({ status: 400, message: /operatorStatement/ })

    // 3. Inner 180-day limit exceeded -> 400.
    const over180 = await buildSignedRegistryPackage({
      signer: delegate,
      policy: delegatePolicy,
      sequence: 0,
      previous: null,
      issued: day(30),
      expires: day(215),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://n1.example',
          operator: delegate.id,
          operatorStatement: 'stmt1:' + '1'.repeat(64),
          since: day(29),
          expires: day(215),
        },
      ],
    })
    await expect(
      service.importSignedRegistryRelease({
        packageBase64: encodeB64(over180.pkg.data),
        proof: over180.proof,
        evidence,
        now,
      }),
    ).rejects.toMatchObject({ status: 400, message: /180 days/ })

    // 4. Inner 15-minute future issued skew exceeded -> 400.
    const futureIssued = scopeIso(now.getTime() + 20 * 60 * 1000)
    const skewed = await buildSignedRegistryPackage({
      signer: delegate,
      policy: delegatePolicy,
      sequence: 0,
      previous: null,
      issued: futureIssued,
      expires: day(90),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://n1.example',
          operator: delegate.id,
          operatorStatement: 'stmt1:' + '1'.repeat(64),
          since: day(29),
          expires: day(90),
        },
      ],
    })
    await expect(
      service.importSignedRegistryRelease({
        packageBase64: encodeB64(skewed.pkg.data),
        proof: skewed.proof,
        evidence,
        now,
      }),
    ).rejects.toMatchObject({ status: 400, message: /future/ })

    // 5. Folder already pinned to a different root.json -> refuses with ROOT_MISMATCH_MESSAGE (409).
    const otherOwner = await makeScopePerson('other-folder-root-owner')
    const otherHead = await makeScopePerson('other-folder-head-signer')
    const otherFirst = await rootPolicy([otherOwner], 1, [otherHead], 1)
    const otherBoot = await makeRootBootstrap(otherFirst, [otherOwner, otherHead], 'other', 'root')
    const scopeRepo = new ScopeFilesRepo(checkpoints, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)
    const otherBootRecord = JSON.parse(
      JSON.stringify({
        v: 1,
        project: 'other',
        branch: 'root',
        first: {
          owners: otherFirst.owners,
          threshold: otherFirst.threshold,
          headSigners: otherFirst.headSigners,
        },
        logs: [otherOwner, otherHead]
          .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map((p) => ({
            bytes: encodeB64(p.log[0]!.bytes),
            signatures: [...p.log[0]!.signatures].toSorted(),
          })),
      }),
    )
    ;(await scopeRepo.prepareRoot(otherBootRecord))()

    const validPkg = await buildSignedRegistryPackage({
      signer: delegate,
      policy: delegatePolicy,
      sequence: 0,
      previous: null,
      issued: day(30),
      expires: day(90),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://n1.example',
          operator: delegate.id,
          operatorStatement: 'stmt1:' + '1'.repeat(64),
          since: day(29),
          expires: day(90),
        },
      ],
    })
    await expect(
      service.importSignedRegistryRelease({
        packageBase64: encodeB64(validPkg.pkg.data),
        proof: validPkg.proof,
        evidence,
        now,
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: ROOT_MISMATCH_MESSAGE('other', 'root', otherBoot.pin.first.id),
    })
  })

  it('persists scope files, re-verifies from disk at every use, drops registry nodes on D-NO-HEAD / D-EXPIRED / inner expiry / D-ENDED while keeping personal nodes, and restores on evidence refresh', async () => {
    const home = makeHome()
    const rootOwner = await makeScopePerson('lifecycle-root-owner')
    const headSigner = await makeScopePerson('lifecycle-head-signer')
    const delegate = await makeScopePerson('lifecycle-delegate')
    const rootFirst = await rootPolicy([rootOwner], 1, [headSigner], 1)
    const root = rootRef(rootFirst, 'xpscapes', 'root')
    const boot = await makeRootBootstrap(rootFirst, [rootOwner, headSigner], 'xpscapes', 'root')
    const bootHex = encodeHex(boot.bytes)
    const delegatePolicy = await makeDelegatePolicy(delegate)

    // Grant expires day(80); Head 1 expires day(44); Registry expires day(70); Node 1 expires day(35), Node 2 expires day(70).
    const grant1 = await makeScopeGrant({
      root,
      delegate: delegatePolicy,
      previous: null,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expires: day(80),
    })
    await anchorAll(rootOwner, [grant1])
    const head1 = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(grant1)],
      expires: day(44),
    })
    const evidence1 = evidenceToJson({
      v: 1,
      kind: 'xpscapes-scope-evidence',
      root,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [grant1.bytes],
      heads: [head1.file],
      logs: [rootOwner.snap(), headSigner.snap(), delegate.snap()],
      later: [],
    })

    const reg0 = await buildSignedRegistryPackage({
      signer: delegate,
      policy: delegatePolicy,
      sequence: 0,
      previous: null,
      issued: day(30),
      expires: day(70),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://reg-short.example',
          operator: delegate.id,
          operatorStatement: 'stmt1:' + '1'.repeat(64),
          since: day(29),
          expires: day(35),
        },
        {
          nodeKey: 'nodekey1:' + '2'.repeat(64),
          originHint: 'https://reg-long.example',
          operator: 'keylog1:' + '2'.repeat(64),
          operatorStatement: 'stmt1:' + '2'.repeat(64),
          since: day(29),
          expires: day(70),
        },
      ],
    })

    const checkpoints = new CheckpointsRepo(home)
    const nodesRepo = new NodesRepo(home)
    const service = new NodesService({ repo: nodesRepo, checkpoints, rootBootstrapHex: bootHex })

    // Add a personal node first.
    await service.setPersonalNodes(['https://personal.example'], new Date(day(30)))

    // Import valid signed registry at day(30).
    const imported = await service.importSignedRegistryRelease({
      packageBase64: encodeB64(reg0.pkg.data),
      proof: reg0.proof,
      evidence: evidence1,
      now: new Date(day(30)),
    })
    expect(imported.registryStatus).toBe('active')
    expect(imported.registryCode).toBeNull()
    expect(imported.registryExpiry).toBeNull()
    expect(imported.registryUsableUntil).toBe(day(44))
    expect(imported.registryEffectiveExpires).toBe(scopeIso(effectiveRegistryDeadline(day(44), { expires: day(70) })))
    expect(imported.activeNodes.map((n) => n.origin)).toEqual(
      expect.arrayContaining(['https://personal.example', 'https://reg-short.example', 'https://reg-long.example']),
    )

    // Verify all shared scope files are persisted and nodes/state.json holds no pre-parsed registry.
    const scopeDir = join(home, 'releases', folderName(OFFICIAL_REGISTRY_PROJECT), folderName(OFFICIAL_REGISTRY_BRANCH))
    for (const file of [
      'root.json',
      'records.json',
      'heads.json',
      'logs.json',
      'registry-artifact.json',
      'checkpoint.json',
    ]) {
      expect(existsSync(join(scopeDir, file))).toBe(true)
    }
    const storedCp = checkpoints.get(OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)
    expect(storedCp).toMatchObject({
      id: reg0.releaseId,
      sequence: 0,
      rotation: null,
      segment: grant1.id,
      policy: delegatePolicy.id,
    })
    const rawNodesState = JSON.parse(readFileSync(join(home, 'nodes', 'state.json'), 'utf8')) as Record<string, unknown>
    expect(rawNodesState.signedRegistry).toBeUndefined()

    // Re-verify from a fresh NodesService instance (zero in-memory state, zero network).
    const freshService = new NodesService({ repo: new NodesRepo(home), checkpoints, rootBootstrapHex: bootHex })

    // At day(36): reg-short.example expired at day(35) -> dropped; reg-long.example + personal STAY.
    const afterShort = await freshService.status(new Date(day(36)))
    expect(afterShort.registryStatus).toBe('active')
    expect(afterShort.activeNodes.map((n) => n.origin)).toEqual([
      'https://personal.example',
      'https://reg-long.example',
    ])

    // At day(45): head1 expired at day(44) -> D-NO-HEAD! Registry nodes drop out; personal node STAYS!
    const afterHead = await freshService.status(new Date(day(45)))
    expect(afterHead.registryStatus).toBe('expired')
    expect(afterHead.registryCode).toBe('D-NO-HEAD')
    expect(afterHead.registryReason).toContain(day(44))
    expect(afterHead.registryExpiry).toEqual({
      role: 'registry',
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      root,
      expiredAt: day(44),
      checkpoint: { id: reg0.releaseId, sequence: 0, rotation: null, segment: grant1.id },
    })
    expect(afterHead.signedRegistry).toBeNull()
    expect(afterHead.activeNodes).toEqual([{ origin: 'https://personal.example', source: 'personal' }])
    const poolAfterHead = await freshService.buildCandidatePool(undefined, new Date(day(45)))
    expect(poolAfterHead).toEqual([{ origin: 'https://personal.example', source: 'personal' }])

    // Refresh with a newer covering head (head2 expiring day(68)): restores registry nodes without moving checkpoint!
    const head2 = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(grant1)],
      expires: day(68),
    })
    const refreshEvidence = evidenceToJson({
      v: 1,
      kind: 'xpscapes-scope-evidence',
      root,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [],
      heads: [head2.file],
      logs: [],
      later: [],
    })
    const restored = await freshService.refreshRegistryEvidence(refreshEvidence, new Date(day(45)))
    expect(restored.registryStatus).toBe('active')
    expect(restored.registryUsableUntil).toBe(day(68))
    expect(restored.activeNodes.map((n) => n.origin)).toEqual(['https://personal.example', 'https://reg-long.example'])
    expect(checkpoints.get(OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)?.id).toBe(reg0.releaseId)

    // At day(71): refresh head3 to day(90) and renew grant to day(120) so scope is still live,
    // yet inner registry.expires = day(70) passed -> effectiveRegistryDeadline drops registry nodes!
    const grantRenewed = await makeScopeRenewal({ live: grant1, previous: grant1, expires: day(120) })
    await anchorAll(rootOwner, [grantRenewed])
    const head3 = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(grantRenewed)],
      expires: day(90),
    })
    // Apply renewal + head3 at day(65) while registry is still active.
    const renewedStatus = await freshService.refreshRegistryEvidence(
      evidenceToJson({
        v: 1,
        kind: 'xpscapes-scope-evidence',
        root,
        project: OFFICIAL_REGISTRY_PROJECT,
        branch: OFFICIAL_REGISTRY_BRANCH,
        records: [grantRenewed.bytes],
        heads: [head3.file],
        logs: [rootOwner.snap()],
        later: [],
      }),
      new Date(day(65)),
    )
    expect(renewedStatus.registryStatus).toBe('active')
    // Single deadline is min(usableUntil=day(90), registry.expires=day(70)) = day(70).
    expect(renewedStatus.registryEffectiveExpires).toBe(day(70))

    const afterInnerExpiry = await freshService.status(new Date(day(71)))
    expect(afterInnerExpiry.registryStatus).toBe('expired')
    expect(afterInnerExpiry.registryCode).toBe('D-EXPIRED')
    expect(afterInnerExpiry.registryReason).toContain(day(70))
    expect(afterInnerExpiry.registryExpiry).toMatchObject({
      role: 'registry',
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      root,
      expiredAt: day(70),
    })
    expect(afterInnerExpiry.activeNodes).toEqual([{ origin: 'https://personal.example', source: 'personal' }])

    // At day(121): grant itself expired (day(120)) -> D-EXPIRED with expiredAt === day(120)!
    const afterGrantExpiry = await freshService.status(new Date(day(121)))
    expect(afterGrantExpiry.registryStatus).toBe('expired')
    expect(afterGrantExpiry.registryCode).toBe('D-EXPIRED')
    expect(afterGrantExpiry.registryReason).toContain(day(120))
    expect(afterGrantExpiry.registryExpiry).toEqual({
      role: 'registry',
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      root,
      expiredAt: day(120),
      checkpoint: { id: reg0.releaseId, sequence: 0, rotation: null, segment: grant1.id },
    })
    expect(afterGrantExpiry.activeNodes).toEqual([{ origin: 'https://personal.example', source: 'personal' }])

    // Without personal nodes, buildCandidatePool throws 409 carrying code & expiry instead of reusing stale nodes.
    await freshService.setPersonalNodes([], new Date(day(121)))
    await expect(freshService.buildCandidatePool(undefined, new Date(day(121)))).rejects.toMatchObject({
      status: 409,
      code: 'D-EXPIRED',
      expiry: { role: 'registry', expiredAt: day(120) },
    })
    await freshService.setPersonalNodes(['https://personal.example'], new Date(day(65)))

    // Root owner revokes grant closing segment at release 0 -> D-ENDED! Registry nodes drop out; personal node STAYS!
    const revoked = await makeScopeRevoke({
      root,
      previous: grantRenewed,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      through: { sequence: 0, id: reg0.releaseId },
    })
    await anchorAll(rootOwner, [revoked])
    const headRevoked = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(revoked)],
      expires: day(90),
    })
    const afterRevoke = await freshService.refreshRegistryEvidence(
      evidenceToJson({
        v: 1,
        kind: 'xpscapes-scope-evidence',
        root,
        project: OFFICIAL_REGISTRY_PROJECT,
        branch: OFFICIAL_REGISTRY_BRANCH,
        records: [revoked.bytes],
        heads: [headRevoked.file],
        logs: [rootOwner.snap()],
        later: [],
      }),
      new Date(day(65)),
    )
    expect(afterRevoke.registryStatus).toBe('expired')
    expect(afterRevoke.registryCode).toBe('D-ENDED')
    expect(afterRevoke.registryReason).toContain('ended at release 0')
    expect(afterRevoke.registryExpiry).toEqual({
      role: 'registry',
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      root,
      expiredAt: null,
      checkpoint: { id: reg0.releaseId, sequence: 0, rotation: null, segment: grant1.id },
    })
    expect(afterRevoke.activeNodes).toEqual([{ origin: 'https://personal.example', source: 'personal' }])

    // Tampered registry-artifact.json on disk is caught at next use; personal node stays usable.
    const artifactPath = join(scopeDir, 'registry-artifact.json')
    const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as { releaseBytesBase64: string }
    const tamperedBytes = Buffer.from(artifact.releaseBytesBase64, 'base64')
    tamperedBytes[0] = tamperedBytes[0]! ^ 0xff
    writeFileSync(artifactPath, JSON.stringify({ ...artifact, releaseBytesBase64: encodeB64(tamperedBytes) }), 'utf8')
    const tamperedStatus = await freshService.status(new Date(day(65)))
    expect(tamperedStatus.registryStatus).not.toBe('active')
    expect(tamperedStatus.activeNodes).toEqual([{ origin: 'https://personal.example', source: 'personal' }])
  })

  it('supports superseding to a new delegate segment and enforces CheckpointsRepo checkpointMoves and per-segment policy rules', async () => {
    const home = makeHome()
    const rootOwner = await makeScopePerson('supersede-root-owner')
    const headSigner = await makeScopePerson('supersede-head-signer')
    const delegateA = await makeScopePerson('supersede-delegate-a')
    const delegateB = await makeScopePerson('supersede-delegate-b')
    const rootFirst = await rootPolicy([rootOwner], 1, [headSigner], 1)
    const root = rootRef(rootFirst, 'xpscapes', 'root')
    const boot = await makeRootBootstrap(rootFirst, [rootOwner, headSigner], 'xpscapes', 'root')
    const policyA = await makeDelegatePolicy(delegateA)
    const policyB = await makeDelegatePolicy(delegateB)

    const grantA = await makeScopeGrant({
      root,
      delegate: policyA,
      previous: null,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expires: day(200),
    })
    await anchorAll(rootOwner, [grantA])
    const headA = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(grantA)],
      expires: day(44),
    })
    const reg0 = await buildSignedRegistryPackage({
      signer: delegateA,
      policy: policyA,
      sequence: 0,
      previous: null,
      issued: day(30),
      expires: day(100),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://delegate-a.example',
          operator: delegateA.id,
          operatorStatement: 'stmt1:' + '1'.repeat(64),
          since: day(29),
          expires: day(100),
        },
      ],
    })

    const checkpoints = new CheckpointsRepo(home)
    const service = new NodesService({
      repo: new NodesRepo(home),
      checkpoints,
      rootBootstrapHex: encodeHex(boot.bytes),
    })

    const st0 = await service.importSignedRegistryRelease({
      packageBase64: encodeB64(reg0.pkg.data),
      proof: reg0.proof,
      evidence: evidenceToJson({
        v: 1,
        kind: 'xpscapes-scope-evidence',
        root,
        project: OFFICIAL_REGISTRY_PROJECT,
        branch: OFFICIAL_REGISTRY_BRANCH,
        records: [grantA.bytes],
        heads: [headA.file],
        logs: [rootOwner.snap(), headSigner.snap(), delegateA.snap()],
        later: [],
      }),
      now: new Date(day(30)),
    })
    expect(st0.registryStatus).toBe('active')
    expect(st0.signedRegistry?.segment).toBe(grantA.id)

    // Supersede grantA with grantB (new delegate policyB, rotation: null) through release 0.
    const grantB = await makeScopeGrant({
      root,
      previous: grantA,
      through: { sequence: 0, id: reg0.releaseId },
      delegate: policyB,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expires: day(250),
    })
    await anchorAll(rootOwner, [grantB])
    const headB = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(grantB)],
      expires: day(55),
    })
    const reg1 = await buildSignedRegistryPackage({
      signer: delegateB,
      policy: policyB,
      sequence: 1,
      previous: reg0.releaseId,
      issued: day(35),
      expires: day(120),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '2'.repeat(64),
          originHint: 'https://delegate-b.example',
          operator: delegateB.id,
          operatorStatement: 'stmt1:' + '2'.repeat(64),
          since: day(34),
          expires: day(120),
        },
      ],
    })

    const st1 = await service.importSignedRegistryRelease({
      packageBase64: encodeB64(reg1.pkg.data),
      proof: reg1.proof,
      evidence: evidenceToJson({
        v: 1,
        kind: 'xpscapes-scope-evidence',
        root,
        project: OFFICIAL_REGISTRY_PROJECT,
        branch: OFFICIAL_REGISTRY_BRANCH,
        records: [grantB.bytes],
        heads: [headB.file],
        logs: [rootOwner.snap(), delegateB.snap()],
        later: [],
      }),
      now: new Date(day(35)),
    })
    expect(st1.registryStatus).toBe('active')
    expect(st1.signedRegistry?.releaseSequence).toBe(1)
    expect(st1.signedRegistry?.segment).toBe(grantB.id)
    expect(st1.signedRegistry?.policyId).toBe(policyB.id)
    expect(st1.activeNodes.map((n) => n.origin)).toEqual(['https://delegate-b.example'])

    // Rollback to reg0 is refused (D-FORK) and does not move checkpoint backward.
    await expect(
      service.importSignedRegistryRelease({
        packageBase64: encodeB64(reg0.pkg.data),
        proof: reg0.proof,
        now: new Date(day(35)),
      }),
    ).rejects.toMatchObject({ status: 403, code: 'D-ENDED' })
    expect(checkpoints.get(OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)?.sequence).toBe(1)

    // Direct CheckpointsRepo.save verification of checkpointMoves + per-segment policy rule.
    const cpRepo = new CheckpointsRepo(makeHome())
    const p1 = 'policy1:' + '1'.repeat(64)
    const p2 = 'policy1:' + '2'.repeat(64)
    const s0 = 'stmt1:' + 'a'.repeat(64)
    const s1 = 'stmt1:' + 'b'.repeat(64)
    const sAlt = 'stmt1:' + 'c'.repeat(64)
    const rot1 = 'stmt1:' + 'd'.repeat(64)
    const seg1 = 'stmt1:' + 'e'.repeat(64)
    const seg2 = 'stmt1:' + 'f'.repeat(64)
    const manifest = 'sha256:' + '9'.repeat(64)
    const ts = '2027-02-01T00:00:00.000Z'

    cpRepo.save('registry:xpscapes', 'main', {
      project: 'registry:xpscapes',
      branch: 'main',
      policy: p1,
      id: s0,
      sequence: 1,
      rotation: rot1,
      segment: seg1,
      manifest,
      updatedAt: ts,
    })

    // Scoped -> plain refused.
    expect(() =>
      cpRepo.save('registry:xpscapes', 'main', {
        project: 'registry:xpscapes',
        branch: 'main',
        policy: p1,
        id: s1,
        sequence: 2,
        rotation: rot1,
        segment: null,
        manifest,
        updatedAt: ts,
      }),
    ).toThrow(CHECKPOINT_GRANT)

    // Older sequence refused.
    expect(() =>
      cpRepo.save('registry:xpscapes', 'main', {
        project: 'registry:xpscapes',
        branch: 'main',
        policy: p1,
        id: s1,
        sequence: 0,
        rotation: rot1,
        segment: seg1,
        manifest,
        updatedAt: ts,
      }),
    ).toThrow(checkpointOlder(1, 0))

    // Same sequence with conflicting ID refused.
    expect(() =>
      cpRepo.save('registry:xpscapes', 'main', {
        project: 'registry:xpscapes',
        branch: 'main',
        policy: p1,
        id: sAlt,
        sequence: 1,
        rotation: rot1,
        segment: seg1,
        manifest,
        updatedAt: ts,
      }),
    ).toThrow(checkpointConflict(1))

    // Inside one segment, rotation -> null is refused.
    expect(() =>
      cpRepo.save('registry:xpscapes', 'main', {
        project: 'registry:xpscapes',
        branch: 'main',
        policy: p1,
        id: s1,
        sequence: 2,
        rotation: null,
        segment: seg1,
        manifest,
        updatedAt: ts,
      }),
    ).toThrow(CHECKPOINT_ROTATION)

    // Inside one segment, policy change without rotation change is refused.
    expect(() =>
      cpRepo.save('registry:xpscapes', 'main', {
        project: 'registry:xpscapes',
        branch: 'main',
        policy: p2,
        id: s1,
        sequence: 2,
        rotation: rot1,
        segment: seg1,
        manifest,
        updatedAt: ts,
      }),
    ).toThrow('Checkpoint policy changed without an ownership change.')

    // Across a NEW segment, new delegate policy with rotation: null IS allowed.
    cpRepo.save('registry:xpscapes', 'main', {
      project: 'registry:xpscapes',
      branch: 'main',
      policy: p2,
      id: s1,
      sequence: 2,
      rotation: null,
      segment: seg2,
      manifest,
      updatedAt: ts,
    })
    expect(cpRepo.get('registry:xpscapes', 'main')).toMatchObject({
      sequence: 2,
      policy: p2,
      rotation: null,
      segment: seg2,
    })
  })

  it('refreshes registry evidence over HTTP without moving checkpoints and drops nodes when shared scope files hold a revoke', async () => {
    const rootOwner = await makeScopePerson('http-refresh-root-owner')
    const headSigner = await makeScopePerson('http-refresh-head-signer')
    const delegate = await makeScopePerson('http-refresh-delegate')
    const rootFirst = await rootPolicy([rootOwner], 1, [headSigner], 1)
    const root = rootRef(rootFirst, 'xpscapes', 'root')
    const boot = await makeRootBootstrap(rootFirst, [rootOwner, headSigner], 'xpscapes', 'root')
    const delegatePolicy = await makeDelegatePolicy(delegate)

    const now = new Date()
    const grant1 = await makeScopeGrant({
      root,
      delegate: delegatePolicy,
      previous: null,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expires: scopeIso(now.getTime() + 180 * 86_400_000),
    })
    await anchorAll(rootOwner, [grant1])
    const head1 = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(grant1)],
      expires: scopeIso(now.getTime() + 10 * 86_400_000),
    })
    const reg0 = await buildSignedRegistryPackage({
      signer: delegate,
      policy: delegatePolicy,
      sequence: 0,
      previous: null,
      issued: now.toISOString(),
      expires: scopeIso(now.getTime() + 90 * 86_400_000),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '5'.repeat(64),
          originHint: 'https://http-reg.example',
          operator: delegate.id,
          operatorStatement: 'stmt1:' + '5'.repeat(64),
          since: scopeIso(now.getTime() - 60_000),
          expires: scopeIso(now.getTime() + 90 * 86_400_000),
        },
      ],
    })

    const app = await startVaultApp({
      homeDir: makeHome(),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
      rootBootstrapHex: encodeHex(boot.bytes),
    })
    runningApps.push(app)

    expect((await authedPost(app, '/api/nodes/personal', { urls: ['https://keep-personal.example'] })).status).toBe(200)

    const impRes = await authedPost(app, '/api/nodes/registry', {
      packageBase64: encodeB64(reg0.pkg.data),
      proof: reg0.proof,
      evidence: evidenceToJson({
        v: 1,
        kind: 'xpscapes-scope-evidence',
        root,
        project: OFFICIAL_REGISTRY_PROJECT,
        branch: OFFICIAL_REGISTRY_BRANCH,
        records: [grant1.bytes],
        heads: [head1.file],
        logs: [rootOwner.snap(), headSigner.snap(), delegate.snap()],
        later: [],
      }),
    })
    expect(impRes.status).toBe(201)

    // Evidence-only HTTP refresh updates heads.json (longer head) without altering checkpoint or personal nodes.
    const head2Expiry = scopeIso(now.getTime() + 20 * 86_400_000)
    const head2 = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(grant1)],
      expires: head2Expiry,
    })
    const refreshRes = await authedPost(app, '/api/nodes/registry', {
      evidence: evidenceToJson({
        v: 1,
        kind: 'xpscapes-scope-evidence',
        root,
        project: OFFICIAL_REGISTRY_PROJECT,
        branch: OFFICIAL_REGISTRY_BRANCH,
        records: [],
        heads: [head2.file],
        logs: [],
        later: [],
      }),
    })
    expect(refreshRes.status).toBe(200)
    const refreshed = (await refreshRes.json()) as {
      registryStatus: string
      registryUsableUntil: string
      activeNodes: Array<{ origin: string }>
    }
    expect(refreshed.registryStatus).toBe('active')
    expect(refreshed.registryUsableUntil).toBe(head2Expiry)
    expect(refreshed.activeNodes.map((n) => n.origin)).toEqual([
      'https://keep-personal.example',
      'https://http-reg.example',
    ])

    // Refused evidence (invalid JSON) returns 400 and leaves held heads/nodes intact.
    expect((await authedPost(app, '/api/nodes/registry', { evidence: '{not-json' })).status).toBe(400)
    const stillActive = (await (await fetch(`${app.url}/api/nodes`)).json()) as { registryStatus: string }
    expect(stillActive.registryStatus).toBe('active')

    // Simulate an external tool (CLI sharing $XPSCAPES_HOME) writing a root-approved revoke into the shared folder.
    const rev = await makeScopeRevoke({
      root,
      previous: grant1,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      through: { sequence: 0, id: reg0.releaseId },
    })
    await anchorAll(rootOwner, [rev])
    const revHead = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(rev)],
      expires: head2Expiry,
    })
    const checkpoints = new CheckpointsRepo(app.homeDir)
    const scopeRepo = new ScopeFilesRepo(checkpoints, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH)
    scopeRepo.prepareRecords([encodeB64(grant1.bytes), encodeB64(rev.bytes)])()
    scopeRepo.prepareHeads([{ bytes: encodeB64(revHead.file.bytes), signatures: [...revHead.file.signatures] }])()
    const logsPath = join(
      app.homeDir,
      'releases',
      folderName(OFFICIAL_REGISTRY_PROJECT),
      folderName(OFFICIAL_REGISTRY_BRANCH),
      'logs.json',
    )
    writeFileSync(
      logsPath,
      JSON.stringify({
        logs: [rootOwner.snap(), headSigner.snap(), delegate.snap()].map((entries) =>
          entries.map((e) => ({ bytes: encodeB64(e.bytes), signatures: [...e.signatures] })),
        ),
      }),
      'utf8',
    )

    // Next GET /api/nodes re-verifies from disk -> D-ENDED! Registry node drops out, personal node stays!
    const endedRes = await fetch(`${app.url}/api/nodes`)
    expect(endedRes.status).toBe(200)
    const ended = (await endedRes.json()) as {
      registryStatus: string
      registryCode: string
      registryReason: string
      registryExpiry: { role: string; project: string; branch: string; expiredAt: string | null }
      activeNodes: Array<{ origin: string; source: string }>
    }
    expect(ended.registryStatus).toBe('expired')
    expect(ended.registryCode).toBe('D-ENDED')
    expect(ended.registryReason).toContain('ended at release 0')
    expect(ended.registryExpiry).toMatchObject({
      role: 'registry',
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expiredAt: null,
    })
    expect(ended.activeNodes).toEqual([{ origin: 'https://keep-personal.example', source: 'personal' }])
  })
})
