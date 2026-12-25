import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { mergeLogs, verifyLog, type LogState, type OfferedLog } from '@xpscapes/protocol/keylog'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpError } from './lib/http.ts'
import { parseWireLog, PERSON_ID_RE } from './modules/identities/_domain/identity.ts'
import { IdentitiesRepo } from './modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from './modules/identities/_services/identities-service.ts'

type History = { bytesBase64: string; signatures: string[] }[]
type Scenario = { id: string; guardianLogs: Record<string, History>; unsupportedSuites?: string[] } & (
  | { log: History; expected: { status: 'valid' | 'invalid' | 'cannot-verify'; reasonContains?: string[] } }
  | {
      trusted: History
      offered: { source: string; log: History }[]
      expected: { person: string; at: number; forkedCount: number }
    }
)
const path = new URL('../../../packages/protocol/test-vectors/guardian-rotation-v1.json', import.meta.url)
const vectors: { cases: Scenario[] } = JSON.parse(readFileSync(path, 'utf8'))
// Run the limited reader in a fresh process context. WebCrypto capabilities are cached on first use.
// Neither a successful check here nor an unavailable provider can alter another test's verifier.
async function checkLimitedReader(dir: string, history: History, suites: string[]) {
  expect(suites).toEqual(['xps-mldsa65-ed25519'])
  const source = `
    import { parentPort, workerData } from 'node:worker_threads'
    const subtle = globalThis.crypto.subtle
    const generate = subtle.generateKey.bind(subtle)
    subtle.generateKey = (alg, ...args) => (alg?.name ?? alg) === 'ML-DSA-65'
      ? Promise.reject(new DOMException('ML-DSA-65 unavailable', 'NotSupportedError'))
      : generate(alg, ...args)
    const { IdentitiesService } = await import(workerData.service)
    const { IdentitiesRepo } = await import(workerData.repo)
    const service = new IdentitiesService({ repo: new IdentitiesRepo(workerData.dir), requireHardware: false })
    try {
      const saved = await service.register({ log: workerData.log })
      parentPort.postMessage(saved.status)
    } catch (error) {
      parentPort.postMessage(error.status)
    }
  `
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), {
    workerData: {
      service: new URL('./modules/identities/_services/identities-service.ts', import.meta.url).href,
      repo: new URL('./modules/identities/_repo/identities-repo.ts', import.meta.url).href,
      dir,
      log: history.map(({ bytesBase64: bytes, signatures }) => ({ bytes, signatures })),
    },
  })
  try {
    const status = await new Promise<number>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('The limited reader exited without a verdict.')))
    })
    expect(status).toBe(400)
  } finally {
    await worker.terminate()
  }
}

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('node publication of the shared guardian vectors', () => {
  it.each(vectors.cases)('$id', async (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), 'guardian-vector-'))
    roots.push(dir)
    const open = () => new IdentitiesService({ repo: new IdentitiesRepo(dir), requireHardware: false })
    const node = open()
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    const submit = async (entries: History) => {
      const log = entries.map(({ bytesBase64: bytes, signatures }) => ({ bytes, signatures }))
      try {
        return (await node.register({ log })).status
      } catch (e) {
        if (!(e instanceof HttpError)) throw e
        return e.status
      }
    }

    // Only locally published histories count. Never trust the map in a fixture as verified state.
    const guardianLogs = new Map<string, LogState>()
    for (const [person, history] of Object.entries(scenario.guardianLogs)) {
      if ((await submit(history)) === 201) {
        const stored = await node.verifyStored(person)
        if (!stored) throw new Error('The registered history belongs to a different guardian.')
        guardianLogs.set(person, stored.state)
      }
    }
    const before = node.list().length
    if ('log' in scenario) {
      // A capability fixture uses a real approval. It must fail only on the limited reader.
      const limited = scenario.unsupportedSuites
      if (limited?.length) {
        expect(scenario.expected.status).toBe('cannot-verify')
        await checkLimitedReader(dir, scenario.log, limited)
        expect(node.list()).toHaveLength(before)
      }
      if (scenario.expected.status === 'cannot-verify' && !limited?.length) {
        const missing = scenario.expected.reasonContains?.filter((value) => PERSON_ID_RE.test(value))
        const log = scenario.log.map(({ bytesBase64: bytes, signatures }) => ({ bytes, signatures }))
        const result = await node.verifyOffered(parseWireLog(log).signed)
        if (result.status !== 'cannot-verify') throw new Error('Expected an unresolved recovery.')
        expect(result.missingGuardians).toEqual(missing)
        await expect(node.register({ log })).rejects.toMatchObject({
          status: 400,
          details: { missingGuardians: missing },
        })
        expect(node.list()).toHaveLength(before)
        return
      }
      const status = await submit(scenario.log)
      expect(node.list()).toHaveLength(before)
      if (scenario.expected.status !== 'valid' && !limited?.length) {
        expect(status).toBe(400)
        return
      }
      expect(status).toBe(423)
      clock.mockReturnValue(start + 48 * 3_600_000)
      expect(await submit(scenario.log)).toBe(201)
      const restarted = open()
      const added = restarted.list().filter((record) => !guardianLogs.has(record.person))
      expect(added).toHaveLength(1)
      expect((await restarted.verifyStored(added[0]!.person))?.state.head).toBe(added[0]!.head)
      return
    }

    // Start with the trusted history already active, including when the recovery arrived first.
    if ((await submit(scenario.trusted)) === 423) {
      clock.mockReturnValue(start + 48 * 3_600_000)
      expect(await submit(scenario.trusted)).toBe(201)
    }
    const { person, at, forkedCount } = scenario.expected
    expect(node.get(person)).not.toBeNull()
    for (const item of scenario.offered) await submit(item.log)
    const conflict = open().guardianNotice(person)?.conflict
    if (!conflict) throw new Error('Missing public evidence for a guardian fork.')
    expect(conflict.at).toBe(at)
    const offered: OfferedLog[] = []
    for (const wire of [conflict.left, conflict.right]) {
      const result = await verifyLog(parseWireLog(wire).signed, { guardianLogs })
      if (result.status !== 'valid') throw new Error('A reader cannot verify the published conflict.')
      offered.push({ state: result.state, source: String(offered.length) })
    }
    const { forked } = mergeLogs(new Map(), offered)
    expect(forked).toHaveLength(forkedCount)
    expect(forked[0]).toMatchObject({ person, at })
  })
})
