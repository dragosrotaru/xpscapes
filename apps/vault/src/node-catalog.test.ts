import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { readVaultCatalog } from './lib/node-catalog.ts'
import { InboxRepo } from './modules/inbox/_repo/inbox-repo.ts'
import { InboxService } from './modules/inbox/_services/inbox-service.ts'
import { ContactsRepo } from './modules/contacts/_repo/contacts-repo.ts'

const origin = 'https://node.example.org'
const base = '/api/v1/repos/iris.git'
const hex = '3'.repeat(64)
const manifest = '4'.repeat(64)
const author = 'keylog1:' + '5'.repeat(64)
const primary = {
  branch: 'scape/iris',
  project: 'iris',
  releaseBranch: 'main',
  policyId: 'policy1:' + '6'.repeat(64),
  isPrimary: true,
}
const release = {
  repo: 'iris.git',
  id: 'stmt1:' + hex,
  manifest: 'sha256:' + manifest,
  project: 'iris',
  branch: 'main',
  sequence: 2,
  title: 'Iris',
  packageUrl: base + '/packages/' + manifest + '.scape',
  proofUrl: base + '/proofs/' + hex + '.proof.json',
  trustUrl: base + '/trust/' + hex + '.trust.json',
}
const repo = {
  ...primary,
  name: release.repo,
  owner: author,
  branches: [primary],
  gitUrl: '/git/iris.git',
  mirrorUrl: '/mirrors/iris.git',
  latestReleaseId: release.id,
  latestManifest: release.manifest,
  latest: {
    ...release,
    expressionCount: 1,
    title: 'Misleading summary',
    scapeUrl: '//elsewhere.example',
    proofUrl: '/other',
    trustUrl: '/other',
  },
}
const directory = { protocol: 'xpscapes-node@1', identities: 1, expressions: 1, repos: [repo], releases: [release] }

it('retains the original receipt, source, title and author across a repeat and a mirror pull', async () => {
  const home = mkdtempSync(join(tmpdir(), 'xp-catalog-'))
  const inbox = new InboxRepo(home)
  const service = new InboxService({ repo: inbox, contacts: new ContactsRepo(home) })
  const mirror = {
    ...directory,
    repos: [{ ...repo, owner: 'keylog1:' + '7'.repeat(64) }],
    releases: [{ ...release, title: 'Replacement' }],
  }
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(directory))
    .mockResolvedValueOnce(Response.json(directory))
    .mockResolvedValueOnce(Response.json(mirror))
    .mockResolvedValueOnce(Response.json({ ...directory, releases: [{ ...release, proofUrl: '/elsewhere' }] }))
  try {
    expect(await service.pullFromNode(origin)).toEqual({ added: 1, total: 1 })
    const [first] = inbox.readOffers()
    expect(first).toMatchObject({
      nodeUrl: origin,
      author,
      title: 'Iris',
      id: release.id,
      same: release.manifest,
      scapeUrl: origin + release.packageUrl,
      proofUrl: origin + release.proofUrl,
      trustUrl: origin + release.trustUrl,
    })
    const prior = { ...first!, at: 1234 }
    inbox.saveOffers([prior])
    for (const url of [origin, 'https://mirror.example.org']) {
      expect(await service.pullFromNode(url)).toEqual({ added: 0, total: 1 })
      expect(inbox.readOffers()).toEqual([prior])
    }
    await expect(service.pullFromNode(origin)).rejects.toMatchObject({ status: 502 })
    expect(inbox.readOffers()).toEqual([prior])
    expect(request).toHaveBeenCalledTimes(4)
    for (const [url, options] of request.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/(node|mirror)\.example\.org\/api\/v1\/catalog$/)
      expect(options).toMatchObject({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      })
    }
  } finally {
    request.mockRestore()
    rmSync(home, { recursive: true, force: true })
  }
})

it('rejects invalid lists and both declared and streamed oversize replies before returning links', async () => {
  const request = vi.spyOn(globalThis, 'fetch')
  try {
    for (const response of [
      Response.json({ ...directory, repos: [{ ...repo, latest: { ...repo.latest, sequence: 3 } }] }),
      Response.json({ ...directory, repos: [{ ...repo, latestManifest: 'sha256:' + 'f'.repeat(64) }] }),
      Response.json({ ...directory, repos: [{ ...repo, owner: 'Jane' }] }),
      Response.json(directory, { headers: { 'content-length': String(2 ** 21 + 1) } }),
      new Response(new Uint8Array(2 ** 21 + 1)),
      new Response(null, { status: 302 }),
    ]) {
      request.mockResolvedValueOnce(response)
      await expect(readVaultCatalog(origin)).rejects.toMatchObject({ status: 502 })
    }
    request.mockResolvedValueOnce(
      Response.json({ ...directory, releases: [{ ...release, trustUrl: '/api/v1/operator' }] }),
    )
    const safe = await readVaultCatalog(origin)
    expect(safe.repos[0]!.latest!.trustUrl).toBeUndefined()
  } finally {
    request.mockRestore()
  }
})
