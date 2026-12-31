import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MAX_LATER_PROOFS, MAX_LATER_TOTAL, MAX_PROOF, openRelease } from '@xpscapes/scape-core/proof'
import { policyId } from '@xpscapes/protocol/policy'
import { noRoleText, noRootText } from '@xpscapes/protocol/scope'
import { viewerHtml } from '../../../tools/viewer.ts'
import { canDownload, laterFilesProblem } from './later.ts'

it('builds one offline player with no separate worklet, worker, stylesheet or live editor route', async () => {
  const html = await viewerHtml()
  expect(html.startsWith('<!doctype html>')).toBe(true)
  expect(html.includes('type="file"')).toBe(true)
  expect(html.includes('<style>')).toBe(true)
  expect(html.includes('@noble/post-quantum')).toBe(true)
  expect(html.includes('<script>')).toBe(true)
  expect(html.includes('<script src=')).toBe(false)
  expect(html.includes('/assets/clock.')).toBe(false)
  expect(html.includes('/assets/mesh-worker')).toBe(false)
  expect(html.includes('/live/all')).toBe(false)
  expect(html.includes('/live/events')).toBe(false)
  // One input for the proofs of later releases: JSON files, more than one.
  expect(html.match(/<input id="later"[^>]*>/g)).toEqual(['<input id="later" type="file" accept=".json" multiple>'])
}, 20000)

it('checks the proofs of later releases from their sizes: the count, one file and all together', () => {
  expect(laterFilesProblem([])).toBeUndefined()
  expect(laterFilesProblem(Array.from({ length: MAX_LATER_PROOFS }, () => 1))).toBeUndefined()
  expect(laterFilesProblem(Array.from({ length: MAX_LATER_PROOFS + 1 }, () => 1))).toBe(
    'Select at most 1024 proofs of later releases.',
  )
  expect(laterFilesProblem([1, MAX_PROOF])).toBeUndefined()
  expect(laterFilesProblem([1, MAX_PROOF + 1])).toBe('Select proofs of later releases under 2 MiB each.')
  const full = Array.from({ length: MAX_LATER_TOTAL / MAX_PROOF }, () => MAX_PROOF)
  expect(laterFilesProblem(full)).toBeUndefined()
  expect(laterFilesProblem([...full, 1])).toBe('Select proofs of later releases under 32 MiB together.')
  // The page checks the sizes before it reads a file, and gives the files in the order of the browser.
  const main = readFileSync(join(import.meta.dirname, 'main.ts'), 'utf8')
  expect(main).toMatch(/const files = laterFiles\(\)\n\s+const \[proof, trust, later\] = await Promise\.all/)
  expect(main).not.toMatch(/toSorted|localeCompare/)
})

it('shows the button that saves the next trust file only in the top window', () => {
  const top: { parent?: unknown } = {}
  top.parent = top
  expect(canDownload(top as { parent: unknown })).toBe(true)
  expect(canDownload({ parent: top })).toBe(false)
  const main = readFileSync(join(import.meta.dirname, 'main.ts'), 'utf8')
  expect(main).toContain('if (canDownload(window)) record.append(saveButton(record, trust!, checked))')
})

it('shows a plain text for a trust or a proof file that is not JSON, never a part of the file', async () => {
  const file = '{"owners": secret-owner-word'
  const proof = JSON.stringify({ bytes: 'AAAA', signatures: [] })
  const data = new Uint8Array(new ArrayBuffer(4))
  await expect(openRelease(data, file, '{}')).rejects.toThrow(/^The proof file is not valid JSON\.$/)
  await expect(openRelease(data, proof, file)).rejects.toThrow(/^The trust file is not valid JSON\.$/)
})

it('stops at a role project or a trust file under a root before it checks the release', async () => {
  const owners = ['keylog1:' + 'a'.repeat(64)]
  const policy = { id: await policyId({ owners, threshold: 1 }), owners, threshold: 1 }
  const roleTrust = JSON.stringify({
    project: 'software:xp-cli',
    branch: 'main',
    policy,
    logs: [],
    changes: [],
    follow: [],
    root: { project: 'xpscapes', branch: 'root', chain: policy.id },
    heads: [],
  })
  const nonRoleRootTrust = JSON.stringify({
    project: 'project1:plain',
    branch: 'main',
    policy,
    logs: [],
    changes: [],
    follow: [],
    root: { project: 'xpscapes', branch: 'root', chain: policy.id },
    heads: [],
  })
  const proof = JSON.stringify({ bytes: 'AAAA', signatures: [] })
  const data = new Uint8Array(new ArrayBuffer(4))
  await expect(openRelease(data, proof, roleTrust, undefined, { bootstrap: null })).rejects.toThrow(
    `cannot-verify — ${noRootText('software:xp-cli')}`,
  )
  await expect(openRelease(data, proof, roleTrust)).rejects.toThrow(/requires the current time/)
  await expect(openRelease(data, proof, nonRoleRootTrust)).rejects.toThrow(`invalid — ${noRoleText('project1:plain')}`)
  // The page shows the text of the refusal as it is, and saves no trust file.
  const main = readFileSync(join(import.meta.dirname, 'main.ts'), 'utf8')
  expect(main).toContain('notice.textContent = message(error)')
  expect(main).toMatch(/const checked = proof === undefined \? undefined : await openRelease\(/)
})
