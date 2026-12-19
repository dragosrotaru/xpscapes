import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { REQUIRED_UI_FILES } from '../build-daemon.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { injectViewerHandoff } from './lib/viewer-handoff.ts'

const UI_DIR = join(import.meta.dirname, '..', 'ui')
const EXPECTED_OFFLINE_VIEWER_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob: data:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  'connect-src blob:',
  'worker-src blob:',
  'frame-src about:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ')

const EXPECTED_MISSING_VIEWER_MESSAGE =
  'Offline player bundle is not present in this checkout. Run pnpm --dir apps/player viewer or pnpm --dir apps/vault build:daemon.'

function copyBaseUi(destDir: string): void {
  mkdirSync(destDir, { recursive: true })
  for (const file of REQUIRED_UI_FILES) {
    copyFileSync(join(UI_DIR, file), join(destDir, file))
  }
}

function rawLoopbackGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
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
  readonly id: string
  readonly tagName: string
  readonly classList: MockClassList
  readonly dataset: Record<string, string>
  readonly attrs = new Map<string, string>()
  readonly listeners = new Map<string, Listener[]>()
  readonly children: MockElement[] = []
  textContent = ''
  value = ''
  disabled = false

  constructor(tagName: string, id = '', classes: readonly string[] = [], dataset: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase()
    this.id = id
    this.classList = new MockClassList(classes)
    this.dataset = dataset
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  click() {
    for (const fn of this.listeners.get('click') ?? []) fn({ currentTarget: this })
  }

  append(...nodes: (MockElement | string)[]) {
    for (const node of nodes) {
      if (typeof node !== 'string') this.children.push(node)
    }
  }

  replaceChildren(...nodes: (MockElement | string)[]) {
    this.children.length = 0
    this.append(...nodes)
  }

  querySelector() {
    return null
  }
}

async function runPlayTabVm(options: { readonly viewerStatus: number; readonly initialHash?: string }) {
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

  const playReloadBtn = reg(new MockElement('button', 'play-reload-btn', ['btn']))
  const playNotice = reg(new MockElement('div', 'play-unavailable-notice', ['warning-box', 'hidden']))
  const playStage = reg(new MockElement('div', 'play-stage', ['player-stage']))

  const viewerFetches: Array<{ readonly path: string; readonly method: string }> = []
  const mockLocation = { hash: options.initialHash ?? '' }

  const mockDocument = {
    getElementById(id: string) {
      return byId.get(id) ?? null
    },
    querySelector(selector: string) {
      if (selector === 'meta[name="xp-csrf"]') {
        const meta = new MockElement('meta')
        meta.setAttribute('content', 'test-csrf-token')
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

  const apiResponses: Record<string, unknown> = {
    '/api/identity': { initialized: false, person: null, head: null, suites: [], config: {} },
    '/api/doctor': { checks: [] },
    '/api/scapes/checkpoints': { checkpoints: [] },
    '/api/scapes/published': { projects: [] },
    '/api/nodes': { registryStatus: 'none', activeNodes: [], personalNodes: [] },
    '/api/contacts': { contacts: [], mets: [], withdraws: [], discoveries: [], withdrawnMetIds: [] },
    '/api/inbox': { follow: [], introduced: [], showcase: [], venues: [] },
    '/api/vault': { initialized: false, locked: true, publicKey: null, wraps: [], retiredKeyIds: [], items: [] },
    '/api/backup/list': { backupsDir: '/tmp/xp-backups', backups: [] },
  }

  const sandbox: Record<string, unknown> = {
    document: mockDocument,
    Blob,
    Event,
    FormData,
    URL,
    setTimeout,
    clearTimeout,
    fetch: async (path: string, init?: { readonly method?: string }) => {
      const method = init?.method ?? 'GET'
      if (path === '/viewer.html') {
        viewerFetches.push({ path, method })
        return {
          ok: options.viewerStatus >= 200 && options.viewerStatus < 300,
          status: options.viewerStatus,
          text: async () => (options.viewerStatus === 200 ? '<!doctype html>' : EXPECTED_MISSING_VIEWER_MESSAGE),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => apiResponses[path] ?? {},
      }
    },
    window: {
      location: mockLocation,
      addEventListener() {
        // no-op
      },
      localStorage: {
        getItem: () => null,
        setItem() {
          // no-op
        },
        removeItem() {
          // no-op
        },
      },
    },
  }
  sandbox.globalThis = sandbox

  const appJs = readFileSync(join(UI_DIR, 'app.js'), 'utf8')
  vm.runInNewContext(appJs, sandbox)
  await new Promise((r) => setTimeout(r, 20))

  return {
    playTab: tabs.find((t) => t.dataset.tab === 'play')!,
    identityTab: tabs.find((t) => t.dataset.tab === 'identity')!,
    playPanel: panels.find((p) => p.id === 'tab-play')!,
    playReloadBtn,
    playNotice,
    playStage,
    viewerFetches,
    mockLocation,
  }
}

describe('apps/vault offline Play tab and isolated /viewer.html route', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-viewer-tab-'))
  const stagedUiDir = join(workDir, 'ui-with-viewer')
  const bareUiDir = join(workDir, 'ui-without-viewer')
  const mockViewerHtml = '<!doctype html><html lang="en"><body><h1>Open a Scape</h1></body></html>\n'
  let appWithViewer: RunningVaultApp
  let appWithoutViewer: RunningVaultApp

  beforeAll(async () => {
    copyBaseUi(stagedUiDir)
    writeFileSync(join(stagedUiDir, 'viewer.html'), mockViewerHtml, 'utf8')

    copyBaseUi(bareUiDir)

    appWithViewer = await startVaultApp({
      homeDir: join(workDir, 'home-with-viewer'),
      host: '127.0.0.1',
      port: 0,
      uiDir: stagedUiDir,
      scryptN: 1024,
    })

    appWithoutViewer = await startVaultApp({
      homeDir: join(workDir, 'home-without-viewer'),
      host: '127.0.0.1',
      port: 0,
      uiDir: bareUiDir,
      scryptN: 1024,
    })
  })

  afterAll(async () => {
    await Promise.all([appWithViewer?.stop(), appWithoutViewer?.stop()])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('serves GET /viewer.html with strict zero-network offline CSP and SAMEORIGIN framing headers', async () => {
    const res = await fetch(`${appWithViewer.url}/viewer.html`, {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('content-security-policy')).toBe(EXPECTED_OFFLINE_VIEWER_CSP)
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    expect(await res.text()).toBe(injectViewerHandoff(mockViewerHtml))

    const headRes = await fetch(`${appWithViewer.url}/viewer.html`, {
      method: 'HEAD',
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-security-policy')).toBe(EXPECTED_OFFLINE_VIEWER_CSP)
    expect(headRes.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(await headRes.text()).toBe('')
  })

  it('enforces Host, Sec-Fetch-Site, and Origin checks on GET /viewer.html (403 on cross-site/bad Host)', async () => {
    const badHost = await rawLoopbackGet(appWithViewer.port, '/viewer.html', {
      Host: `evil.example:${appWithViewer.port}`,
    })
    expect(badHost.status).toBe(403)

    const crossSite = await fetch(`${appWithViewer.url}/viewer.html`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    })
    expect(crossSite.status).toBe(403)

    const sameSite = await fetch(`${appWithViewer.url}/viewer.html`, {
      headers: { 'Sec-Fetch-Site': 'same-site' },
    })
    expect(sameSite.status).toBe(403)

    const badOrigin = await fetch(`${appWithViewer.url}/viewer.html`, {
      headers: { Origin: 'https://evil.example' },
    })
    expect(badOrigin.status).toBe(403)
  })

  it('starts cleanly and returns 404 with a plain helpful message when viewer.html is absent, then serves 200 once built', async () => {
    const missingRes = await fetch(`${appWithoutViewer.url}/viewer.html`)
    expect(missingRes.status).toBe(404)
    expect(missingRes.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(missingRes.headers.get('cache-control')).toBe('no-store')
    expect((await missingRes.text()).trim()).toBe(EXPECTED_MISSING_VIEWER_MESSAGE)

    const missingHead = await fetch(`${appWithoutViewer.url}/viewer.html`, { method: 'HEAD' })
    expect(missingHead.status).toBe(404)
    expect(await missingHead.text()).toBe('')

    // Writing viewer.html afterwards makes GET /viewer.html succeed without restarting Vault.
    writeFileSync(join(bareUiDir, 'viewer.html'), mockViewerHtml, 'utf8')
    try {
      const recovered = await fetch(`${appWithoutViewer.url}/viewer.html`)
      expect(recovered.status).toBe(200)
      expect(recovered.headers.get('content-security-policy')).toBe(EXPECTED_OFFLINE_VIEWER_CSP)
      expect(await recovered.text()).toBe(injectViewerHandoff(mockViewerHtml))
    } finally {
      rmSync(join(bareUiDir, 'viewer.html'), { force: true })
    }
  })

  it('keeps GET / hardened with frame-ancestors none, X-Frame-Options DENY, script-src self, and frame-src self', async () => {
    const homeRes = await fetch(`${appWithViewer.url}/`)
    expect(homeRes.status).toBe(200)
    expect(homeRes.headers.get('x-frame-options')).toBe('DENY')
    expect(homeRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(homeRes.headers.get('referrer-policy')).toBe('no-referrer')
    expect(homeRes.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(homeRes.headers.get('cross-origin-opener-policy')).toBe('same-origin')

    const csp = homeRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).toContain("frame-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('unsafe-inline')
  })

  it('wires the Play tab with sandbox="allow-scripts" (never allow-same-origin) and allow="fullscreen"', () => {
    const html = readFileSync(join(UI_DIR, 'index.html'), 'utf8')
    const appJs = readFileSync(join(UI_DIR, 'app.js'), 'utf8')
    const stylesCss = readFileSync(join(UI_DIR, 'styles.css'), 'utf8')

    // Tab bar order: Identity · My Scapes · Play · Friends · Inbox · Backup
    const scapesIdx = html.indexOf('data-tab="scapes"')
    const playIdx = html.indexOf('data-tab="play"')
    const peopleIdx = html.indexOf('data-tab="people"')
    expect(scapesIdx).toBeGreaterThan(-1)
    expect(playIdx).toBeGreaterThan(scapesIdx)
    expect(peopleIdx).toBeGreaterThan(playIdx)

    expect(html).toContain('aria-controls="tab-play"')
    expect(html).toContain('id="tab-play"')
    expect(html).toContain('Play a Scape')
    expect(html).toContain('id="play-reload-btn"')
    expect(html).toMatch(/<a\b[^>]*href="\/viewer\.html"[^>]*target="_blank"[^>]*rel="noopener"/)

    // CRITICAL SECURITY INVARIANT: allow-same-origin must NEVER appear in Vault UI markup or scripts.
    expect(html).not.toContain('allow-same-origin')
    expect(appJs).not.toContain('allow-same-origin')
    expect(appJs).toContain("frame.setAttribute('sandbox', 'allow-scripts')")
    expect(appJs).toContain("frame.setAttribute('allow', 'fullscreen')")

    // Crisp dark container styling for .player-frame
    expect(stylesCss).toContain('.player-frame')
    expect(stylesCss).toContain('min-height: 76vh;')
    expect(stylesCss).toContain('background: #090608;')
  })

  it('lazy-mounts the sandboxed iframe on first Play tab open, reloads on demand, and shows a notice on 404', async () => {
    // 1. Available viewer: zero fetches / zero iframe on idle startup.
    const available = await runPlayTabVm({ viewerStatus: 200 })
    expect(available.viewerFetches).toEqual([])
    expect(available.playStage.children).toHaveLength(0)
    expect(available.playNotice.classList.contains('hidden')).toBe(true)

    // First click on Play tab probes HEAD /viewer.html and mounts the strictly sandboxed iframe.
    available.playTab.click()
    await new Promise((r) => setTimeout(r, 20))

    expect(available.mockLocation.hash).toBe('play')
    expect(available.playPanel.classList.contains('active')).toBe(true)
    expect(available.viewerFetches).toEqual([{ path: '/viewer.html', method: 'HEAD' }])
    expect(available.playStage.children).toHaveLength(1)

    const firstFrame = available.playStage.children[0]!
    expect(firstFrame.tagName).toBe('IFRAME')
    expect(firstFrame.getAttribute('id')).toBe('vault-player-frame')
    expect(firstFrame.getAttribute('class')).toBe('player-frame')
    expect(firstFrame.getAttribute('title')).toBe('Offline XP Scapes Player')
    expect(firstFrame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(firstFrame.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(firstFrame.getAttribute('allow')).toBe('fullscreen')
    expect(firstFrame.getAttribute('src')).toBe('/viewer.html')
    expect(available.playNotice.classList.contains('hidden')).toBe(true)

    // Switching away and returning to Play keeps the mounted iframe without extra fetches.
    available.identityTab.click()
    available.playTab.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(available.viewerFetches).toHaveLength(1)
    expect(available.playStage.children[0]).toBe(firstFrame)

    // Clicking Reload player replaces the iframe with a fresh sandboxed instance.
    available.playReloadBtn.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(available.viewerFetches).toHaveLength(2)
    expect(available.playStage.children).toHaveLength(1)
    expect(available.playStage.children[0]).not.toBe(firstFrame)
    expect(available.playStage.children[0]?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(available.playStage.children[0]?.getAttribute('allow')).toBe('fullscreen')

    // 2. Missing viewer (404): shows clean notice and does NOT mount a broken iframe.
    const missing = await runPlayTabVm({ viewerStatus: 404 })
    missing.playTab.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(missing.playStage.children).toHaveLength(0)
    expect(missing.playNotice.classList.contains('hidden')).toBe(false)
    expect(missing.playNotice.textContent).toContain('pnpm --dir apps/player viewer')
    expect(missing.playNotice.textContent).toContain('pnpm --dir apps/vault build:daemon')

    // 3. Direct #play hash navigation lazily mounts the sandboxed iframe on boot cleanly.
    const directHash = await runPlayTabVm({ viewerStatus: 200, initialHash: '#play' })
    expect(directHash.playPanel.classList.contains('active')).toBe(true)
    expect(directHash.viewerFetches).toEqual([{ path: '/viewer.html', method: 'HEAD' }])
    expect(directHash.playStage.children).toHaveLength(1)
    expect(directHash.playStage.children[0]?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(directHash.playStage.children[0]?.getAttribute('allow')).toBe('fullscreen')
  })
})
