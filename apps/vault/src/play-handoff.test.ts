import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { openRelease } from '@xpscapes/scape-core/proof'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { REQUIRED_UI_FILES } from '../build-daemon.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { encodeB64 } from './lib/store.ts'
import { injectViewerHandoff, VIEWER_HANDOFF_MARKER, VIEWER_HANDOFF_SCRIPT } from './lib/viewer-handoff.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { PublishedProjectsRepo } from './modules/scapes/_repo/published-projects-repo.ts'

const UI_DIR = join(import.meta.dirname, '..', 'ui')
const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeB64(e.bytes), signatures: e.signatures }))

function copyBaseUi(destDir: string): void {
  mkdirSync(destDir, { recursive: true })
  for (const file of REQUIRED_UI_FILES) {
    copyFileSync(join(UI_DIR, file), join(destDir, file))
  }
}

async function authedPost(app: RunningVaultApp, path: string, body: unknown) {
  return fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: {
      Origin: app.url,
      'X-XP-Token': app.csrfToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

async function buildSignedFixture(options: { readonly title: string; readonly sequence?: number }) {
  const ownerKey = testKey('sk-ed25519')
  const intruderKey = testKey('sk-ed25519')
  const log = [await inception([ownerKey], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
  const checked = await verifyLog(log)
  if (checked.status !== 'valid') throw new Error(`Invalid test log: ${checked.reason}`)

  const person = checked.state.person
  const head = checked.state.head
  const policyBody = { owners: [person], threshold: 1 } as const
  const policy = { id: await policyId(policyBody), ...policyBody }
  const project = 'project1:11111111111111111111111111111111'
  const branch = 'branch1:main'

  const enc = new TextEncoder()
  const packed = await pack(
    new Map<string, Uint8Array<ArrayBuffer>>([
      ['scape.pal', enc.encode(`(scape "${options.title}" :language 2)\n`)],
      ['content/scene.pal', enc.encode('(scene (rings (radius 0.5)))\n')],
    ]),
  )

  const release: Release = {
    v: 1,
    kind: 'release',
    project,
    branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: packed.id,
    previous: null,
    sequence: options.sequence ?? 0,
    policy: policy.id,
    signers: [{ person, keylog: head }],
  }
  const releaseBytes = encodeRelease(release)
  const validProof = JSON.stringify({
    bytes: encodeB64(releaseBytes),
    signatures: [{ person, key: ownerKey.publicKey, signature: ownerKey.sign(releaseBytes, RELEASE_NAMESPACE) }],
  })
  const forgedProof = JSON.stringify({
    bytes: encodeB64(releaseBytes),
    signatures: [{ person, key: intruderKey.publicKey, signature: intruderKey.sign(releaseBytes, RELEASE_NAMESPACE) }],
  })
  const trustJson = JSON.stringify({
    project,
    branch,
    policy,
    logs: [toWire(log)],
    changes: [],
    root: null,
    heads: [],
  })

  const tamperedBytes = new Uint8Array(packed.data)
  tamperedBytes[tamperedBytes.length - 1] = tamperedBytes[tamperedBytes.length - 1]! ^ 0xff

  return {
    person,
    policy,
    project,
    branch,
    manifest: packed.id,
    scapeBytes: packed.data,
    tamperedBytes,
    validProof,
    forgedProof,
    trustJson,
  }
}

type Listener = (event?: unknown) => void

class MockClassList {
  private readonly classes = new Set<string>()
  constructor(initial: readonly string[] = []) {
    for (const c of initial) this.classes.add(c)
  }
  add(...tokens: string[]) {
    for (const t of tokens) this.classes.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.classes.delete(t)
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.classes.has(token)) {
        this.classes.delete(token)
        return false
      }
      this.classes.add(token)
      return true
    }
    if (force) {
      this.classes.add(token)
      return true
    }
    this.classes.delete(token)
    return false
  }
  contains(token: string) {
    return this.classes.has(token)
  }
}

class MockElement {
  id: string
  readonly tagName: string
  readonly classList: MockClassList
  readonly dataset: Record<string, string>
  readonly attrs = new Map<string, string>()
  readonly listeners = new Map<string, Listener[]>()
  readonly children: MockElement[] = []
  readonly elements: Record<string, { value: string; disabled: boolean }> = {}
  textContent = ''
  value = ''
  disabled = false
  hidden = false
  open = false
  isConnected = true
  files: File[] = []
  contentWindow: Record<string, unknown> | null = null
  parentElement: MockElement | null = null
  private classNameValue = ''

  constructor(tagName: string, id = '', classes: readonly string[] = [], dataset: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase()
    this.id = id
    this.classList = new MockClassList(classes)
    this.classNameValue = classes.join(' ')
    this.dataset = dataset
    if (this.tagName === 'IFRAME') {
      this.contentWindow = { tag: `frame-win-${Math.random().toString(16).slice(2)}` }
    }
  }

  get className() {
    return this.classNameValue
  }
  set className(val: string) {
    this.classNameValue = val
    for (const token of val.split(/\s+/).filter(Boolean)) this.classList.add(token)
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value)
    if (name === 'id') this.id = value
    if (name === 'class') this.className = value
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  dispatchEvent(event: { readonly type: string }) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event)
    return true
  }

  click() {
    for (const fn of this.listeners.get('click') ?? []) fn({ currentTarget: this })
  }

  append(...nodes: (MockElement | string)[]) {
    for (const node of nodes) {
      if (typeof node !== 'string') {
        node.parentElement = this
        this.children.push(node)
      }
    }
  }

  replaceChildren(...nodes: (MockElement | string)[]) {
    this.children.length = 0
    this.append(...nodes)
  }

  querySelector(): MockElement | null {
    return null
  }

  findAll(predicate: (el: MockElement) => boolean): MockElement[] {
    const hits: MockElement[] = []
    if (predicate(this)) hits.push(this)
    for (const child of this.children) hits.push(...child.findAll(predicate))
    return hits
  }
}

class MockMessagePort {
  peer: MockMessagePort | null = null
  closed = false
  started = false
  private readonly listeners: Array<{ fn: Listener; once: boolean }> = []
  private readonly queue: unknown[] = []

  addEventListener(type: string, fn: Listener, options?: { readonly once?: boolean }) {
    if (type !== 'message') return
    this.listeners.push({ fn, once: Boolean(options?.once) })
  }

  start() {
    this.started = true
    while (this.queue.length > 0 && !this.closed) {
      const data = this.queue.shift()
      this.deliver(data)
    }
  }

  postMessage(data: unknown) {
    if (this.closed || !this.peer || this.peer.closed) return
    const target = this.peer
    queueMicrotask(() => {
      if (target.closed) return
      if (!target.started) target.queue.push(data)
      else target.deliver(data)
    })
  }

  private deliver(data: unknown) {
    const active = [...this.listeners]
    this.listeners.length = 0
    for (const entry of active) {
      if (!entry.once) this.listeners.push(entry)
      entry.fn({ data })
    }
  }

  close() {
    this.closed = true
  }
}

class MockMessageChannel {
  readonly port1 = new MockMessagePort()
  readonly port2 = new MockMessagePort()
  constructor() {
    this.port1.peer = this.port2
    this.port2.peer = this.port1
  }
}

class MockDataTransfer {
  readonly files: File[] = []
  readonly items = {
    add: (entry: File) => {
      this.files.push(entry)
    },
  }
}

function runBridgeInVm(opts: {
  readonly sameParent?: boolean
  readonly origin?: string
  readonly protocol?: string
  readonly onFileChange?: (el: MockElement, notice: MockElement, triggerMutation: () => void) => void
}) {
  const fileEl = new MockElement('input', 'file')
  const noticeEl = new MockElement('p', 'notice')
  const pinEl = new MockElement('input', 'pin')
  const trustEl = new MockElement('input', 'trust')
  const proofEl = new MockElement('input', 'proof')
  const laterEl = new MockElement('input', 'later')
  const verificationEl = new MockElement('details', '', ['verification'])
  const byId = new Map<string, MockElement>([
    ['file', fileEl],
    ['notice', noticeEl],
    ['pin', pinEl],
    ['trust', trustEl],
    ['proof', proofEl],
    ['later', laterEl],
  ])

  let observerCb: (() => void) | null = null
  class MockMutationObserver {
    constructor(cb: () => void) {
      observerCb = cb
    }
    observe() {
      // no-op
    }
    disconnect() {
      observerCb = null
    }
  }

  if (opts.onFileChange) {
    fileEl.addEventListener('change', () => {
      opts.onFileChange!(fileEl, noticeEl, () => observerCb?.())
    })
  }

  const postedToParent: Array<{ data: unknown; targetOrigin: string; transfer: unknown[] }> = []
  const parentWin = {
    postMessage(data: unknown, targetOrigin: string, transfer: unknown[]) {
      postedToParent.push({ data, targetOrigin, transfer })
    },
  }
  const win: Record<string, unknown> = {
    origin: opts.origin ?? 'null',
  }
  win.parent = opts.sameParent ? win : parentWin

  const sandbox: Record<string, unknown> = {
    window: win,
    location: { protocol: opts.protocol ?? 'http:', origin: 'http://127.0.0.1:4191' },
    document: {
      body: new MockElement('body'),
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: (sel: string) => (sel === '.verification' ? verificationEl : null),
    },
    MessageChannel: MockMessageChannel,
    MutationObserver: MockMutationObserver,
    DataTransfer: MockDataTransfer,
    File,
    Event,
  }
  vm.runInNewContext(VIEWER_HANDOFF_SCRIPT, sandbox)
  return { postedToParent, fileEl, noticeEl, pinEl, trustEl, proofEl, verificationEl }
}

describe('apps/vault 1-click isolated Play handoff', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-play-handoff-'))
  const stagedUiDir = join(workDir, 'ui')
  const rawViewerHtml =
    '<!doctype html><html lang="en"><head><title>Viewer</title></head><body><section id="open-file"><input id="pin"><details class="verification"><input id="trust"><input id="proof"><input id="later"></details><input id="file"><p id="notice"></p></section><script>/* viewer */</script></body></html>'

  let app: RunningVaultApp
  let artifactServer: Server
  let artifactOrigin: string
  let fixture: Awaited<ReturnType<typeof buildSignedFixture>>
  let evilTitleFixture: Awaited<ReturnType<typeof buildSignedFixture>>

  beforeAll(async () => {
    fixture = await buildSignedFixture({ title: 'Horizon Pulse', sequence: 0 })
    evilTitleFixture = await buildSignedFixture({ title: '../../Evil <Scape>! 🌊', sequence: 0 })

    artifactServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/valid.scape') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(Buffer.from(fixture.scapeBytes))
        return
      }
      if (path === '/tampered.scape') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(Buffer.from(fixture.tamperedBytes))
        return
      }
      if (path === '/valid.proof.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(fixture.validProof)
        return
      }
      if (path === '/forged.proof.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(fixture.forgedProof)
        return
      }
      if (path === '/valid.trust.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(fixture.trustJson)
        return
      }
      if (path === '/evil-title.scape') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(Buffer.from(evilTitleFixture.scapeBytes))
        return
      }
      if (path === '/evil-title.proof.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(evilTitleFixture.validProof)
        return
      }
      if (path === '/evil-title.trust.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(evilTitleFixture.trustJson)
        return
      }
      if (path === '/redirect.scape') {
        res.writeHead(302, { Location: '/valid.scape' })
        res.end()
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => {
      artifactServer.listen(0, '127.0.0.1', resolve)
    })
    const bound = artifactServer.address() as AddressInfo
    artifactOrigin = `http://127.0.0.1:${bound.port}`

    copyBaseUi(stagedUiDir)
    writeFileSync(join(stagedUiDir, 'viewer.html'), rawViewerHtml, 'utf8')

    app = await startVaultApp({
      homeDir: join(workDir, 'vault-home'),
      host: '127.0.0.1',
      port: 0,
      uiDir: stagedUiDir,
      scryptN: 1024,
    })
  })

  afterAll(async () => {
    await app?.stop()
    await new Promise<void>((resolve) => artifactServer?.close(() => resolve()))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('injects a valid single-use JS handoff bridge before </body></html> on GET /viewer.html while keeping strict offline CSP', async () => {
    const res = await fetch(`${app.url}/viewer.html`, {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('content-security-policy')).toContain("script-src 'unsafe-inline' blob: data:")
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()

    const html = await res.text()
    expect(html.endsWith('</body></html>')).toBe(true)
    expect(html).toContain(VIEWER_HANDOFF_MARKER)

    // Extract the injected script immediately preceding </body></html> and syntax-check it via vm.Script.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    expect(scripts.length).toBeGreaterThanOrEqual(2)
    const injectedScript = scripts.at(-1)![1]!
    expect(html.endsWith(`<script>${injectedScript}</script></body></html>`)).toBe(true)
    expect(injectedScript).toContain(VIEWER_HANDOFF_MARKER)
    expect(injectedScript).toContain("window.origin !== 'null'")
    expect(injectedScript).toContain("postMessage({ type: 'xpscapes:ready' }, location.origin, [port2])")
    expect(injectedScript).not.toContain("'*'")
    expect(() => new vm.Script(injectedScript)).not.toThrow()

    // Idempotent injection and strict rejection of malformed markup.
    expect(injectViewerHandoff(html)).toBe(html)
    expect(() => injectViewerHandoff('<!doctype html><html><body>broken')).toThrow(/Unexpected viewer markup/)
  })

  it('executes the injected viewer handoff bridge safely: enforces opaque-origin guards and handles one-shot File handoff', async () => {
    // Standalone tab (window.parent === window) -> bridge stays completely inert for manual picker.
    expect(runBridgeInVm({ sameParent: true }).postedToParent).toHaveLength(0)
    // Non-opaque origin -> bridge refuses to advertise port.
    expect(runBridgeInVm({ origin: 'http://127.0.0.1:4191' }).postedToParent).toHaveLength(0)
    // Non-HTTP(S) protocol -> bridge refuses to advertise port.
    expect(runBridgeInVm({ protocol: 'file:' }).postedToParent).toHaveLength(0)

    // Opaque sandboxed iframe -> posts ready to exact location.origin and completes one-shot File handoff.
    const good = runBridgeInVm({
      onFileChange(fileEl, _notice, triggerMutation) {
        fileEl.disabled = true
        fileEl.isConnected = false
        triggerMutation()
      },
    })
    expect(good.postedToParent).toHaveLength(1)
    expect(good.postedToParent[0]!.data).toEqual({ type: 'xpscapes:ready' })
    expect(good.postedToParent[0]!.targetOrigin).toBe('http://127.0.0.1:4191')
    const port2 = good.postedToParent[0]!.transfer[0] as MockMessagePort

    const replies: unknown[] = []
    port2.addEventListener('message', (e) => {
      replies.push((e as { data: unknown }).data)
    })
    port2.start()

    const scapeFile = new File([fixture.scapeBytes], 'horizon-pulse.scape', { type: 'application/octet-stream' })
    const proofFile = new File([fixture.validProof], 'proof.json', { type: 'application/json' })
    const trustFile = new File([fixture.trustJson], 'trust.json', { type: 'application/json' })
    port2.postMessage({
      type: 'xpscapes:open',
      file: scapeFile,
      proof: proofFile,
      trust: trustFile,
      pin: fixture.manifest,
    })
    await new Promise((r) => setTimeout(r, 10))

    expect(good.fileEl.files).toEqual([scapeFile])
    expect(good.proofEl.files).toEqual([proofFile])
    expect(good.trustEl.files).toEqual([trustFile])
    expect(good.pinEl.value).toBe(fixture.manifest)
    expect(good.verificationEl.open).toBe(true)
    expect(replies).toEqual([{ type: 'xpscapes:opened' }])

    // Invalid payload (non-File) -> rejects cleanly with xpscapes:error and closes port.
    const bad = runBridgeInVm({})
    const badPort = bad.postedToParent[0]!.transfer[0] as MockMessagePort
    const badReplies: unknown[] = []
    badPort.addEventListener('message', (e) => {
      badReplies.push((e as { data: unknown }).data)
    })
    badPort.start()
    badPort.postMessage({ type: 'xpscapes:open', file: 'not-a-file' })
    await new Promise((r) => setTimeout(r, 10))

    expect(badReplies).toEqual([{ type: 'xpscapes:error', message: 'Choose your files again in the viewer.' }])
  })

  it('POST /api/scapes/play-package verifies a signed release byte-for-byte, sanitizes fileName, and refuses tampered/forged/SSRF/redirect inputs without leaking bytes', async () => {
    const validRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: `${artifactOrigin}/valid.scape`,
      proofUrl: `${artifactOrigin}/valid.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
    })
    expect(validRes.status).toBe(200)
    const verified = (await validRes.json()) as {
      fileName: string
      title: string
      manifest: string
      packageBase64: string
      proofJson: string
      trustJson: string
      verification: { verified: boolean; sequence: number; project: string; branch: string; manifest: string }
    }

    expect(verified.fileName).toBe('horizon-pulse.scape')
    expect(verified.title).toBe('Horizon Pulse')
    expect(verified.manifest).toBe(fixture.manifest)
    expect(verified.proofJson).toBe(fixture.validProof)
    expect(verified.verification.verified).toBe(true)
    expect(verified.verification.sequence).toBe(0)
    expect(verified.verification.project).toBe(fixture.project)
    expect(verified.verification.branch).toBe(fixture.branch)
    expect(verified.verification.manifest).toBe(fixture.manifest)

    const decoded = new Uint8Array(Buffer.from(verified.packageBase64, 'base64'))
    expect(decoded).toEqual(fixture.scapeBytes)

    // Independent sandbox openRelease check confirms viewer.html will accept the exact returned artifacts.
    const viewerOpened = await openRelease(decoded, verified.proofJson, verified.trustJson, verified.manifest)
    expect(viewerOpened.item.id).toBe(fixture.manifest)

    // Play verification MUST be read-only (does not write a checkpoint without explicit acceptance).
    const checkpoints = new CheckpointsRepo(app.homeDir)
    expect(checkpoints.get(fixture.project, fixture.branch)).toBeNull()

    // Adversarial title produces a strictly safe single-segment .scape filename.
    const evilTitleRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: `${artifactOrigin}/evil-title.scape`,
      proofUrl: `${artifactOrigin}/evil-title.proof.json`,
      trustUrl: `${artifactOrigin}/evil-title.trust.json`,
    })
    expect(evilTitleRes.status).toBe(200)
    const evilTitleData = (await evilTitleRes.json()) as { fileName: string }
    expect(evilTitleData.fileName).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}\.scape$/)
    expect(evilTitleData.fileName).not.toContain('..')
    expect(evilTitleData.fileName).not.toContain('/')

    // 1. Tampered .scape bytes -> HTTP 409, ZERO package bytes leaked!
    const tamperedRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: `${artifactOrigin}/tampered.scape`,
      proofUrl: `${artifactOrigin}/valid.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
    })
    expect(tamperedRes.status).toBe(409)
    const tamperedBody = (await tamperedRes.json()) as Record<string, unknown>
    expect(tamperedBody.packageBase64).toBeUndefined()
    expect(tamperedBody.proofJson).toBeUndefined()
    expect(tamperedBody.trustJson).toBeUndefined()

    // 2. Forged signature -> HTTP 409, ZERO package bytes leaked!
    const forgedRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: `${artifactOrigin}/valid.scape`,
      proofUrl: `${artifactOrigin}/forged.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
    })
    expect(forgedRes.status).toBe(409)
    const forgedBody = (await forgedRes.json()) as Record<string, unknown>
    expect(forgedBody.packageBase64).toBeUndefined()

    // 3. Invalid / non-HTTPS remote URL (SSRF / plaintext block) -> HTTP 400!
    const badUrlRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: 'http://169.254.169.254/latest/meta-data',
      proofUrl: `${artifactOrigin}/valid.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
    })
    expect(badUrlRes.status).toBe(400)
    expect(((await badUrlRes.json()) as Record<string, unknown>).packageBase64).toBeUndefined()

    // 4. Redirect blocked -> HTTP 502, ZERO package bytes leaked!
    const redirectRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: `${artifactOrigin}/redirect.scape`,
      proofUrl: `${artifactOrigin}/valid.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
    })
    expect(redirectRes.status).toBe(502)
    expect(((await redirectRes.json()) as Record<string, unknown>).packageBase64).toBeUndefined()

    // 4b. Mismatched expected manifest selection -> HTTP 409, ZERO package bytes leaked!
    const mismatchRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: `${artifactOrigin}/valid.scape`,
      proofUrl: `${artifactOrigin}/valid.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
      expected: {
        id: `stmt1:${'f'.repeat(64)}`,
        manifest: `sha256:${'f'.repeat(64)}`,
        sequence: 0,
        project: fixture.project,
        branch: fixture.branch,
      },
    })
    expect(mismatchRes.status).toBe(409)
    expect(((await mismatchRes.json()) as Record<string, unknown>).packageBase64).toBeUndefined()

    // 5. Rollback refusal when a newer checkpoint is saved -> HTTP 409, ZERO package bytes leaked!
    checkpoints.save(fixture.project, fixture.branch, {
      project: fixture.project,
      branch: fixture.branch,
      policy: fixture.policy.id,
      id: `stmt1:${'b'.repeat(64)}`,
      sequence: 5,
      rotation: null,
      segment: null,
      manifest: `sha256:${'c'.repeat(64)}`,
      updatedAt: new Date().toISOString(),
    })
    const rollbackRes = await authedPost(app, '/api/scapes/play-package', {
      scapeUrl: `${artifactOrigin}/valid.scape`,
      proofUrl: `${artifactOrigin}/valid.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
    })
    expect(rollbackRes.status).toBe(409)
    expect(((await rollbackRes.json()) as Record<string, unknown>).packageBase64).toBeUndefined()
  })

  it('enforces CSRF X-XP-Token, Origin, and Sec-Fetch-Site protection on POST /api/scapes/play-package', async () => {
    const payload = JSON.stringify({
      scapeUrl: `${artifactOrigin}/valid.scape`,
      proofUrl: `${artifactOrigin}/valid.proof.json`,
      trustUrl: `${artifactOrigin}/valid.trust.json`,
    })

    const missingToken = await fetch(`${app.url}/api/scapes/play-package`, {
      method: 'POST',
      headers: { Origin: app.url, 'Content-Type': 'application/json' },
      body: payload,
    })
    expect(missingToken.status).toBe(403)

    const wrongToken = await fetch(`${app.url}/api/scapes/play-package`, {
      method: 'POST',
      headers: { Origin: app.url, 'X-XP-Token': '0'.repeat(64), 'Content-Type': 'application/json' },
      body: payload,
    })
    expect(wrongToken.status).toBe(403)

    const badOrigin = await fetch(`${app.url}/api/scapes/play-package`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'X-XP-Token': app.csrfToken, 'Content-Type': 'application/json' },
      body: payload,
    })
    expect(badOrigin.status).toBe(403)

    const crossSite = await fetch(`${app.url}/api/scapes/play-package`, {
      method: 'POST',
      headers: {
        Origin: app.url,
        'Sec-Fetch-Site': 'cross-site',
        'X-XP-Token': app.csrfToken,
        'Content-Type': 'application/json',
      },
      body: payload,
    })
    expect(crossSite.status).toBe(403)
  })

  it('enriches GET /api/scapes/published with release artifact URLs from the saved checkpoint', async () => {
    const publishedRepo = new PublishedProjectsRepo(app.homeDir)
    publishedRepo.save({
      repo: 'horizon',
      project: fixture.project,
      branch: 'main',
      releaseBranch: fixture.branch,
      policy: fixture.policy,
      nodeUrl: artifactOrigin,
      createdAt: new Date().toISOString(),
    })

    const res = await fetch(`${app.url}/api/scapes/published`)
    expect(res.status).toBe(200)
    const data = (await res.json()) as {
      projects: Array<{
        repo: string
        sequence?: number
        releaseId?: string
        manifest?: string
        scapeUrl?: string
        proofUrl?: string
        trustUrl?: string
      }>
    }
    const entry = data.projects.find((p) => p.repo === 'horizon')
    expect(entry).toBeDefined()
    expect(entry!.sequence).toBe(5)
    expect(entry!.releaseId).toBe(`stmt1:${'b'.repeat(64)}`)
    expect(entry!.scapeUrl).toBe(`${artifactOrigin}/api/v1/repos/horizon/scapes/${'b'.repeat(64)}.scape`)
    expect(entry!.proofUrl).toBe(`${artifactOrigin}/api/v1/repos/horizon/proofs/${'b'.repeat(64)}.proof.json`)
    expect(entry!.trustUrl).toBe(`${artifactOrigin}/api/v1/repos/horizon/trust/${'b'.repeat(64)}.trust.json`)
  })

  it('preserves strict UI security invariants and completes 1-click Play handoff from Published Projects, Inbox, and Catalog in a VM', async () => {
    const appJs = readFileSync(join(UI_DIR, 'app.js'), 'utf8')
    const indexHtml = readFileSync(join(UI_DIR, 'index.html'), 'utf8')

    // Static security invariants
    expect(appJs).toContain("event.origin !== 'null'")
    expect(appJs).toContain('event.source !== frame.contentWindow')
    expect(appJs).toContain("frame.setAttribute('sandbox', 'allow-scripts')")
    expect(appJs).toContain("frame.setAttribute('allow', 'fullscreen')")
    expect(appJs).not.toContain('allow-same-origin')
    expect(appJs).not.toContain('innerHTML')
    expect(appJs).not.toMatch(/\.style\./)
    expect(indexHtml).not.toContain('allow-same-origin')

    // End-to-end VM test of app.js 1-click Play handoff
    const byId = new Map<string, MockElement>()
    const reg = (el: MockElement) => {
      if (el.id) byId.set(el.id, el)
      return el
    }

    const tabNames = ['identity', 'scapes', 'play', 'people', 'inbox', 'vault'] as const
    const tabs = tabNames.map(
      (name, i) => new MockElement('button', '', i === 0 ? ['tab', 'active'] : ['tab'], { tab: name }),
    )
    const panels = tabNames.map((name, i) =>
      reg(new MockElement('section', `tab-${name}`, i === 0 ? ['panel', 'active'] : ['panel'])),
    )

    const toast = reg(new MockElement('div', 'toast', ['toast', 'hidden']))
    const playStatus = reg(new MockElement('div', 'play-handoff-status', ['play-status', 'hidden']))
    reg(new MockElement('div', 'play-unavailable-notice', ['warning-box', 'hidden']))
    const playStage = reg(new MockElement('div', 'play-stage', ['player-stage']))
    const publishedList = reg(new MockElement('div', 'published-projects-list', ['list']))
    const inboxFollow = reg(new MockElement('div', 'inbox-follow', ['list']))
    const inboxShowcase = reg(new MockElement('div', 'inbox-showcase', ['list']))
    reg(new MockElement('div', 'inbox-introduced', ['list']))
    reg(new MockElement('div', 'inbox-venues', ['list']))
    const catalogForm = reg(new MockElement('form', 'catalog-form'))
    const catalogList = reg(new MockElement('div', 'catalog-list', ['list']))

    const windowListeners = new Map<string, Listener[]>()
    const mockLocation = { hash: '' }
    const playPackagePosts: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = []

    const verifiedPayload = {
      fileName: 'horizon-pulse.scape',
      title: 'Horizon Pulse',
      manifest: fixture.manifest,
      packageBase64: encodeB64(fixture.scapeBytes),
      proofJson: fixture.validProof,
      trustJson: fixture.trustJson,
      verification: { verified: true },
    }

    const apiResponses: Record<string, unknown> = {
      '/api/identity': { initialized: false, person: null, head: null, suites: [], config: {} },
      '/api/doctor': { checks: [] },
      '/api/scapes/checkpoints': { checkpoints: [] },
      '/api/scapes/published': {
        projects: [
          {
            repo: 'horizon',
            project: fixture.project,
            branch: 'main',
            releaseBranch: fixture.branch,
            policy: fixture.policy,
            nodeUrl: artifactOrigin,
            sequence: 0,
            releaseId: `stmt1:${'a'.repeat(64)}`,
            manifest: fixture.manifest,
            scapeUrl: `${artifactOrigin}/valid.scape`,
            proofUrl: `${artifactOrigin}/valid.proof.json`,
            trustUrl: `${artifactOrigin}/valid.trust.json`,
          },
        ],
      },
      '/api/scapes/catalog': {
        repos: [
          {
            name: 'horizon.git',
            latest: {
              id: `stmt1:${'a'.repeat(64)}`,
              manifest: fixture.manifest,
              title: 'Horizon Pulse',
              sequence: 0,
              project: fixture.project,
              branch: fixture.branch,
              scapeUrl: `${artifactOrigin}/valid.scape`,
              proofUrl: `${artifactOrigin}/valid.proof.json`,
              trustUrl: `${artifactOrigin}/valid.trust.json`,
            },
          },
        ],
      },
      '/api/nodes': { registryStatus: 'none', activeNodes: [], personalNodes: [] },
      '/api/contacts': { contacts: [], mets: [], withdraws: [], discoveries: [], withdrawnMetIds: [] },
      '/api/inbox': {
        follow: [
          {
            id: `stmt1:${'a'.repeat(64)}`,
            author: fixture.person,
            authorName: 'Alice',
            route: 'follow',
            title: 'Inbox Scape',
            scapeUrl: `${artifactOrigin}/valid.scape`,
            proofUrl: `${artifactOrigin}/valid.proof.json`,
            trustUrl: `${artifactOrigin}/valid.trust.json`,
          },
        ],
        introduced: [],
        showcase: [
          {
            id: `stmt1:${'d'.repeat(64)}`,
            author: fixture.person,
            authorName: 'Bob',
            route: 'showcase',
            title: 'Plain Note Without Artifacts',
          },
        ],
        venues: [],
      },
      '/api/vault': { initialized: false, locked: true, publicKey: null, wraps: [], retiredKeyIds: [], items: [] },
      '/api/backup/list': { backupsDir: '/tmp/xp-backups', backups: [] },
    }

    const mockDocument = {
      getElementById(id: string) {
        if (byId.has(id)) return byId.get(id)!
        if (id === 'vault-player-frame') {
          return playStage.children.find((c) => c.id === 'vault-player-frame') ?? null
        }
        return null
      },
      querySelector(selector: string) {
        if (selector === 'meta[name="xp-csrf"]') {
          const meta = new MockElement('meta')
          meta.setAttribute('content', 'vm-csrf-token')
          return meta
        }
        return null
      },
      querySelectorAll(selector: string) {
        if (selector === '.tab') return tabs
        if (selector === '.panel') return panels
        return []
      },
      createElement(tag: string) {
        return new MockElement(tag)
      },
      createTextNode(text: string) {
        return text
      },
      addEventListener() {
        // no-op
      },
    }

    class MockFormData {
      get(key: string) {
        return key === 'nodeUrl' ? artifactOrigin : ''
      }
      getAll() {
        return []
      }
    }

    const sandbox: Record<string, unknown> = {
      document: mockDocument,
      Blob,
      File,
      Event,
      FormData: MockFormData,
      URL,
      atob,
      setTimeout,
      clearTimeout,
      fetch: async (
        path: string,
        init?: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string },
      ) => {
        if (path === '/viewer.html') {
          return { ok: true, status: 200, text: async () => '' }
        }
        if (path === '/api/scapes/play-package') {
          playPackagePosts.push({
            headers: init?.headers ?? {},
            body: JSON.parse(init?.body ?? '{}') as Record<string, unknown>,
          })
          return { ok: true, status: 200, json: async () => verifiedPayload }
        }
        return {
          ok: true,
          status: 200,
          json: async () => apiResponses[path] ?? {},
        }
      },
      window: {
        location: mockLocation,
        addEventListener(type: string, fn: Listener) {
          const list = windowListeners.get(type) ?? []
          list.push(fn)
          windowListeners.set(type, list)
        },
        localStorage: {
          getItem: () => null,
          setItem() {},
          removeItem() {},
        },
      },
    }
    sandbox.globalThis = sandbox

    vm.runInNewContext(appJs, sandbox)
    await new Promise((r) => setTimeout(r, 30))

    // Submit catalog form to render catalog release row with Play button.
    for (const fn of catalogForm.listeners.get('submit') ?? []) {
      fn({ preventDefault() {}, currentTarget: catalogForm })
    }
    await new Promise((r) => setTimeout(r, 30))

    const publishedPlayBtns = publishedList.findAll((el) => el.dataset.action === 'play-scape')
    const inboxFollowPlayBtns = inboxFollow.findAll((el) => el.dataset.action === 'play-scape')
    const inboxShowcasePlayBtns = inboxShowcase.findAll((el) => el.dataset.action === 'play-scape')
    const catalogPlayBtns = catalogList.findAll((el) => el.dataset.action === 'play-scape')

    expect(publishedPlayBtns).toHaveLength(1)
    expect(inboxFollowPlayBtns).toHaveLength(1)
    expect(inboxShowcasePlayBtns).toHaveLength(0) // Offer without artifact URLs gets no Play button.
    expect(catalogPlayBtns).toHaveLength(1)

    const dispatchWindowMessage = (event: Record<string, unknown>) => {
      for (const fn of windowListeners.get('message') ?? []) fn(event)
    }

    // Click Play on the Catalog row -> verifies via /api/scapes/play-package -> mounts sandboxed iframe -> hands off via MessageChannel.
    catalogPlayBtns[0]!.click()
    await new Promise((r) => setTimeout(r, 30))

    expect(playPackagePosts).toHaveLength(1)
    expect(playPackagePosts[0]!.headers['X-XP-Token']).toBe('vm-csrf-token')
    expect(playPackagePosts[0]!.body.scapeUrl).toBe(`${artifactOrigin}/valid.scape`)
    expect(mockLocation.hash).toBe('play')
    expect(panels.find((p) => p.id === 'tab-play')?.classList.contains('active')).toBe(true)
    expect(playStage.children).toHaveLength(1)

    const mountedFrame = playStage.children[0]!
    expect(mountedFrame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(mountedFrame.getAttribute('allow')).toBe('fullscreen')

    // Spoofed origin message MUST be ignored!
    const spoofOriginCh = new MockMessageChannel()
    dispatchWindowMessage({
      origin: 'http://127.0.0.1:4191',
      source: mountedFrame.contentWindow,
      data: { type: 'xpscapes:ready' },
      ports: [spoofOriginCh.port2],
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(spoofOriginCh.port1.started).toBe(false)

    // Spoofed window source MUST be rejected (port closed, no open payload sent)!
    const spoofSourceCh = new MockMessageChannel()
    const spoofReceived: unknown[] = []
    spoofSourceCh.port1.addEventListener('message', (e) => spoofReceived.push(e))
    spoofSourceCh.port1.start()
    dispatchWindowMessage({
      origin: 'null',
      source: { fake: true },
      data: { type: 'xpscapes:ready' },
      ports: [spoofSourceCh.port2],
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(spoofReceived).toHaveLength(0)
    expect(spoofSourceCh.port2.closed).toBe(true)

    // Legitimate opaque-origin ready message from the mounted sandboxed iframe completes the handoff!
    const realCh = new MockMessageChannel()
    const receivedOpen: Array<{
      type: string
      file: File
      proof: File
      trust: File
      pin: string
    }> = []
    realCh.port1.addEventListener('message', (e) => {
      const data = (e as { data: (typeof receivedOpen)[number] }).data
      receivedOpen.push(data)
      realCh.port1.postMessage({ type: 'xpscapes:opened' })
    })
    realCh.port1.start()

    dispatchWindowMessage({
      origin: 'null',
      source: mountedFrame.contentWindow,
      data: { type: 'xpscapes:ready' },
      ports: [realCh.port2],
    })
    await new Promise((r) => setTimeout(r, 30))

    expect(receivedOpen).toHaveLength(1)
    expect(receivedOpen[0]!.type).toBe('xpscapes:open')
    expect(receivedOpen[0]!.file).toBeInstanceOf(File)
    expect(receivedOpen[0]!.file.name).toBe('horizon-pulse.scape')
    expect(new Uint8Array(await receivedOpen[0]!.file.arrayBuffer())).toEqual(fixture.scapeBytes)
    expect(receivedOpen[0]!.proof).toBeInstanceOf(File)
    expect(await receivedOpen[0]!.proof.text()).toBe(fixture.validProof)
    expect(receivedOpen[0]!.trust).toBeInstanceOf(File)
    expect(await receivedOpen[0]!.trust.text()).toBe(fixture.trustJson)
    expect(receivedOpen[0]!.pin).toBe(fixture.manifest)
    expect(realCh.port2.closed).toBe(true)
    expect(playStatus.classList.contains('hidden')).toBe(false)
    expect(playStatus.textContent).toContain('Horizon Pulse')
    expect(toast.textContent).toContain('Playing "Horizon Pulse"')

    // Subsequent unsolicited ready (e.g. user clicked "Open another file" -> reload inside viewer)
    // MUST close the port and NEVER resend the previous Scape!
    const reloadCh = new MockMessageChannel()
    const reloadReceived: unknown[] = []
    reloadCh.port1.addEventListener('message', (e) => reloadReceived.push(e))
    reloadCh.port1.start()
    dispatchWindowMessage({
      origin: 'null',
      source: mountedFrame.contentWindow,
      data: { type: 'xpscapes:ready' },
      ports: [reloadCh.port2],
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(reloadReceived).toHaveLength(0)
    expect(reloadCh.port2.closed).toBe(true)
  })
})
