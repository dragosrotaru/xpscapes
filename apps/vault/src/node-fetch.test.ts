import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { fetchVaultNodeBytes, fetchVaultNodeJson } from './lib/node-fetch.ts'
import { opensshSigner } from './lib/signer.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { IdentityService } from './modules/identity/_services/identity-service.ts'
import { NodesRepo } from './modules/nodes/_repo/nodes-repo.ts'
import { NodesService } from './modules/nodes/_services/nodes-service.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { ScapesService } from './modules/scapes/_services/scapes-service.ts'
import { LocalVaultRepo } from './modules/vault/_repo/vault-repo.ts'
import { LocalVaultService } from './modules/vault/_services/vault-service.ts'

describe('Vault outbound node-fetch hardening & remote CAS digest enforcement', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-node-fetch-'))
  let hostileServer: ReturnType<typeof createServer> | null = null

  afterAll(async () => {
    await new Promise<void>((resolve) => (hostileServer ? hostileServer.close(() => resolve()) : resolve()))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('refuses HTTP redirects, rejects oversized responses, and blocks tampered remote cipher1:/env1: blobs before caching locally', async () => {
    hostileServer = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 307
        res.setHeader('Location', 'http://127.0.0.1/secret')
        res.end()
        return
      }
      if (req.url === '/huge') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ junk: 'a'.repeat(64 * 1024) }))
        return
      }
      if (req.url?.startsWith('/api/v1/expressions') || req.url === '/api/v1/catalog') {
        res.statusCode = 302
        res.setHeader('Location', 'http://127.0.0.1/internal')
        res.end()
        return
      }
      if (req.url === '/api/v1/health') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, bloat: 'x'.repeat(128 * 1024) }))
        return
      }
      if (req.url?.startsWith('/api/v1/vault/')) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/octet-stream')
        res.end(Buffer.from('poisoned-bytes-not-matching-hash'))
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((resolve) => hostileServer!.listen(0, '127.0.0.1', () => resolve()))
    const addr = hostileServer.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${addr.port}`

    // 1. Redirect refusal (307) & oversize stream refusal
    await expect(fetchVaultNodeJson(`${baseUrl}/redirect`)).rejects.toThrow(/redirects are blocked/i)
    await expect(fetchVaultNodeBytes(`${baseUrl}/huge`, { maxBytes: 1024 })).rejects.toThrow(/exceeded size limit/i)

    // 2. Poisoned remote vault blob MUST be rejected BEFORE writing to local CAS disk!
    const homeDir = join(workDir, 'vault-home')
    const identity = new IdentityService({ repo: new IdentityRepo(homeDir), signer: opensshSigner })
    const vaultRepo = new LocalVaultRepo(homeDir)
    const vaultService = new LocalVaultService({ repo: vaultRepo, identity, scryptN: 1024 })
    vaultService.setup({ primarySecret: 'primary-secret-1234', recoverySecret: 'recovery-secret-5678' })

    const fakeCipherHex = 'a'.repeat(64)
    const fakeEnvHex = 'b'.repeat(64)
    await expect(
      vaultService.open({
        ciphertextId: `cipher1:${fakeCipherHex}`,
        envelopeId: `env1:${fakeEnvHex}`,
        nodeUrl: baseUrl,
      }),
    ).rejects.toThrow(/tampered vault blob/i)

    expect(existsSync(join(vaultRepo.blobsDir, 'cipher1', `${fakeCipherHex}.bin`))).toBe(false)
    expect(existsSync(join(vaultRepo.blobsDir, 'env1', `${fakeEnvHex}.bin`))).toBe(false)

    // 3. ScapesService.browseNodeExpressions & NodesService MUST refuse 302 redirects and oversized JSON streams!
    const scapes = new ScapesService(new CheckpointsRepo(homeDir))
    await expect(scapes.browseNodeExpressions(baseUrl)).rejects.toThrow(/redirects are blocked/i)

    const nodes = new NodesService({ repo: new NodesRepo(homeDir) })
    const probed = await nodes.probeNodes(baseUrl)
    expect(probed.results[0]?.ok).toBe(false)
    expect(probed.results[0]?.error).toMatch(/too large/i)

    await expect(nodes.browseCatalogFailover(baseUrl)).rejects.toThrow(/Catalog lookup failed/i)
  })
})
