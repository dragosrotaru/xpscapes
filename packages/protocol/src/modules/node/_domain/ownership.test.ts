import { describe, it, expect } from 'vitest'
import { ownershipReport } from './ownership.ts'
import { nodeApi } from '../_services/public-api.ts'

const first = 'policy1:' + '1'.repeat(64)
const second = 'policy1:' + '2'.repeat(64)
const left = 'stmt1:' + 'a'.repeat(64)
const right = 'stmt1:' + 'b'.repeat(64)
const person = 'keylog1:' + '3'.repeat(64)
const target = {
  branch: 'scape/iris',
  releaseBranch: 'published/iris?lang=en&mode=2',
  project: 'project1:iris',
  policyId: first,
  isPrimary: false,
}
const current = { policy: second, version: 2, rotation: right, follow: [right] }
const row = {
  branch: target.branch,
  project: target.project,
  releaseBranch: target.releaseBranch,
  policy: { id: first },
  current,
}
const root = {
  name: 'iris',
  repoFile: 'iris.git',
  branch: 'main',
  releaseBranch: 'main',
  project: 'original',
  policy: { id: first },
  current: null,
  branches: [row],
}
const records = { changes: ['AQ=='], logs: [[{ bytes: 'Ag==', signatures: ['signature'] }]] }
const evidence = { repo: 'iris', branch: target.releaseBranch, ...records, forked: [{ person, at: 1 }] }
const origin = 'https://node.example.org'

describe('a node reports the ownership of a single listed branch', () => {
  it('reads two bounded replies from the selected origin and keeps every server choice out of the offers', async () => {
    const calls: string[] = []
    const signal = new AbortController().signal
    const api = nodeApi(origin, signal, async (url, init) => {
      expect(init).toMatchObject({
        signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: 'no-store',
      })
      calls.push(String(url))
      return Response.json(
        calls.length === 1
          ? { ...root, ownersUrl: 'https://other.example.org' }
          : { ...evidence, follow: [left], policy: { id: second }, checkpoint: { id: left } },
      )
    })
    const result = await api.ownership('iris.git', target)
    expect(calls).toEqual([
      origin + '/api/v1/repos/iris/meta',
      origin + '/api/v1/repos/iris/owners?branch=published%2Firis%3Flang%3Den%26mode%3D2',
    ])
    expect(result).toEqual({
      report: { status: 'current', version: 2, policy: second, rotation: right, operatorChoices: [right] },
      offered: records,
      forked: evidence.forked,
      logsLeftOut: [],
    })
    await expect(api.read('/api/v1/repos/iris/owners?branch=main')).rejects.toThrow(/route/)
  })
  it('keeps omitted people separate from evidence and bounds the list across all policies', () => {
    const answer = { ...evidence, forked: [] }
    const report = (logsLeftOut: unknown) => ownershipReport('iris.git', target, root, { ...answer, logsLeftOut })
    const people = Array.from({ length: 65 * 16 }, (_, index) => 'keylog1:' + index.toString(16).padStart(64, '0'))
    expect(report([]).logsLeftOut).toEqual([])
    expect(report(people).logsLeftOut).toEqual(people)
    expect(report([person]).offered).toEqual(records)
    for (const bad of [
      null,
      person,
      [person, person],
      [people[1], people[0]],
      [left],
      [person.toUpperCase()],
      [null],
      [...people, person],
    ])
      expect(() => report(bad)).toThrow(/report/)
  })
  it('distinguishes competing records from missing evidence and does not display the server’s reason as advice', () => {
    const branch = { ...row, current: null }
    const conflict = { version: 2, ids: [left, right], reason: 'untrusted server text' }
    const report = (extra: object) =>
      ownershipReport('iris.git', target, { ...root, branches: [{ ...branch, ...extra }] }, evidence).report
    expect(report({ conflict })).toEqual({ status: 'conflict', version: 2, ids: [left, right] })
    expect(report({ conflict: { ...conflict, previousPolicy: first } })).toMatchObject({
      status: 'conflict',
      version: 2,
      previousPolicy: first,
    })
    expect(() => report({ conflict: { ...conflict, previousPolicy: second } })).toThrow(/report/)
    expect(() => report({ conflict: { ...conflict, previousPolicy: left } })).toThrow(/report/)
    expect(report({})).toEqual({ status: 'unknown' })
    expect(() => report({ conflict: { ...conflict, ids: [right, right] } })).toThrow(/report/)
  })
  it('requires one match across the repository, Git ref, project, signed branch and first policy', () => {
    const reject = (meta: object, owners: object = evidence) =>
      expect(() => ownershipReport('iris.git', target, meta, owners)).toThrow(/report/)
    reject({ ...root, name: 'other' })
    reject({ ...root, repoFile: 'other.git' })
    reject({ ...root, branch: target.releaseBranch })
    reject({ ...root, branches: [row, row] })
    for (const bad of [
      { project: 'other' },
      { branch: 'other' },
      { releaseBranch: 'other' },
      { policy: { id: second } },
      { current: { ...current, follow: [right, left] } },
      { current: { ...current, rotation: null } },
    ]) {
      reject({ ...root, branches: [{ ...row, ...bad }] })
    }
    reject(root, { ...evidence, branch: target.branch })
    reject(root, { ...evidence, repo: 'other' })
  })
  it('rejects excessive lists and malformed offers before handing them to a reader', () => {
    for (const bad of [
      { logs: [[]] },
      { logs: Array(65).fill(records.logs[0]) },
      { logs: [Array(129).fill(records.logs[0]![0])] },
      { changes: Array(65).fill('AQ==') },
      { changes: ['A'.repeat(87384)] },
      { changes: ['AQ'] },
      { forked: [{ person, at: -1 }] },
      { forked: [{ person: 'unknown', at: 1 }] },
    ]) {
      expect(() => ownershipReport('iris.git', target, root, { ...evidence, ...bad })).toThrow(/report/)
    }
  })
  it('rejects path changes before contacting the server and stops an aborted request before fetching logs', async () => {
    const control = new AbortController()
    let requests = 0
    const api = nodeApi(origin, control.signal, async () => {
      requests++
      control.abort()
      return Response.json(root)
    })
    for (const repo of [
      'not-a-repo',
      '../other.git',
      'a/other.git',
      'a..b.git',
      'a.git.git',
      'a?arg.git',
      'a'.repeat(64) + '.git',
    ]) {
      await expect(api.ownership(repo, target)).rejects.toThrow(/report/)
    }
    await expect(api.ownership('iris.git', { ...target, releaseBranch: 'a'.repeat(257) })).rejects.toThrow(/report/)
    expect(requests).toBe(0)
    await expect(api.ownership('iris.git', target)).rejects.toThrow()
    expect(requests).toBe(1)
  })
  it('keeps the decoded byte cap on both responses', async () => {
    for (const index of [0, 1]) {
      let call = 0
      const api = nodeApi(origin, new AbortController().signal, async () =>
        call++ === index ? new Response(' '.repeat(2 * 1024 * 1024 + 1)) : Response.json(root),
      )
      await expect(api.ownership('iris.git', target)).rejects.toThrow(/large/)
      expect(call).toBe(index + 1)
    }
  })
})
