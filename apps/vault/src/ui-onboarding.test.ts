import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const UI_DIR = join(import.meta.dirname, '..', 'ui')
const html = readFileSync(join(UI_DIR, 'index.html'), 'utf8')
const appJs = readFileSync(join(UI_DIR, 'app.js'), 'utf8')
const stylesCss = readFileSync(join(UI_DIR, 'styles.css'), 'utf8')

/** Removes `<details class="advanced-drawer...">...</details>` blocks so we can inspect the default visible surface. */
function stripAdvancedDrawers(source: string): string {
  let out = source
  const openTagRe = /<details\b[^>]*class="[^"]*\badvanced-drawer\b[^"]*"[^>]*>/i
  let match = openTagRe.exec(out)
  while (match) {
    const start = match.index
    let depth = 1
    let cursor = start + match[0].length
    const tagRe = /<\/?details\b[^>]*>/gi
    tagRe.lastIndex = cursor
    let tagMatch = tagRe.exec(out)
    while (tagMatch && depth > 0) {
      if (tagMatch[0].startsWith('</')) {
        depth -= 1
      } else {
        depth += 1
      }
      cursor = tagMatch.index + tagMatch[0].length
      if (depth > 0) {
        tagMatch = tagRe.exec(out)
      }
    }
    out = out.slice(0, start) + out.slice(cursor)
    match = openTagRe.exec(out)
  }
  return out
}

function stripTags(source: string): string {
  return source
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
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
  readonly elements: Record<string, { value: string; disabled: boolean }> = {}
  textContent = ''
  value = ''
  disabled = false
  hidden = false
  open = false
  focused = false
  parentElement: MockElement | null = null
  files: unknown[] = []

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

  focus() {
    this.focused = true
  }

  append(...nodes: (MockElement | string)[]) {
    for (const node of nodes) {
      if (typeof node !== 'string') {
        node.parentElement = this
        this.children.push(node)
      }
    }
  }

  prepend(...nodes: (MockElement | string)[]) {
    for (const node of nodes) {
      if (typeof node !== 'string') {
        node.parentElement = this
        this.children.unshift(node)
      }
    }
  }

  replaceChildren(...nodes: (MockElement | string)[]) {
    this.children.length = 0
    this.append(...nodes)
  }

  querySelector(selector: string): MockElement | null {
    const attrMatch = /^\[([^=\]]+)="([^"]+)"\]$/.exec(selector)
    if (attrMatch) {
      const [, attr, val] = attrMatch
      for (const child of this.children) {
        if (child.getAttribute(attr!) === val) return child
        const nested = child.querySelector(selector)
        if (nested) return nested
      }
    }
    return null
  }
}

async function runWithApiState(state: {
  identityInitialized: boolean
  contactsCount: number
  vaultInitialized: boolean
}) {
  const byId = new Map<string, MockElement>()
  const reg = (el: MockElement) => {
    if (el.id) byId.set(el.id, el)
    return el
  }

  const tabs = ['identity', 'scapes', 'play', 'people', 'inbox', 'vault'].map(
    (name, i) => new MockElement('button', '', i === 0 ? ['tab', 'active'] : ['tab'], { tab: name }),
  )
  const panels = ['identity', 'scapes', 'play', 'people', 'inbox', 'vault'].map((name, i) =>
    reg(new MockElement('section', `tab-${name}`, i === 0 ? ['panel', 'active'] : ['panel'])),
  )

  const makeStep = (key: string, num: string, targetTab: string) => {
    const btn = reg(new MockElement('button', `onboarding-step-${key}`, ['onboarding-step'], { step: key, targetTab }))
    const badge = new MockElement('span', '', ['step-badge'])
    badge.setAttribute('data-step-badge', key)
    badge.textContent = num
    const status = new MockElement('span', '', ['step-status'])
    status.setAttribute('data-step-status', key)
    status.textContent = 'To do'
    btn.append(badge, status)
    return { btn, badge, status }
  }

  const onboardingCard = reg(new MockElement('div', 'onboarding-card', ['card', 'onboarding-card']))
  const onboardingCollapsed = reg(
    new MockElement('div', 'onboarding-collapsed-bar', ['onboarding-collapsed', 'hidden']),
  )
  const onboardingCollapsedText = reg(new MockElement('span', 'onboarding-collapsed-text'))
  const onboardingProgress = reg(new MockElement('span', 'onboarding-progress', ['progress-pill']))
  const dismissBtn = reg(new MockElement('button', 'onboarding-dismiss-btn'))
  const toggleBtn = reg(new MockElement('button', 'onboarding-toggle-btn'))
  const stepIdentity = makeStep('identity', '1', 'identity')
  const stepFriend = makeStep('friend', '2', 'people')
  const stepVault = makeStep('vault', '3', 'vault')
  reg(new MockElement('div', 'status-strip'))
  reg(new MockElement('div', 'identity-overview'))
  reg(new MockElement('dl', 'identity-summary'))
  reg(new MockElement('ul', 'doctor-list'))
  reg(new MockElement('div', 'contacts-list'))
  reg(new MockElement('div', 'vault-items'))
  reg(new MockElement('p', 'vault-lock-status'))

  const storage = new Map<string, string>()
  const mockLocation = { hash: '' }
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
    '/api/identity': {
      initialized: state.identityInitialized,
      person: state.identityInitialized ? 'keylog1:abcdef1234567890' : null,
      head: state.identityInitialized ? 'entry1:1234' : null,
      suites: state.identityInitialized ? ['sk-ssh-ed25519@openssh.com'] : [],
      hasHardwareKey: state.identityInitialized,
      homeDir: '/tmp/xp-home',
      config: { displayName: state.identityInitialized ? 'Peyton' : '', defaultNode: 'http://127.0.0.1:4180' },
    },
    '/api/doctor': { checks: [] },
    '/api/scapes/checkpoints': { checkpoints: [] },
    '/api/scapes/published': { projects: [] },
    '/api/nodes': {
      registryStatus: 'none',
      activeNodes: [],
      personalNodes: [],
      failoverPolicy: { fanoutK: 3, hedgeDelayMs: 250 },
    },
    '/api/contacts': {
      contacts: Array.from({ length: state.contactsCount }, (_, idx) => ({
        person: `keylog1:friend${idx}`,
        displayName: `Friend ${idx + 1}`,
        seq: 0,
      })),
      mets: [],
      withdraws: [],
      discoveries: [],
      withdrawnMetIds: [],
    },
    '/api/inbox': { follow: [], introduced: [], showcase: [], venues: [] },
    '/api/vault': {
      initialized: state.vaultInitialized,
      locked: true,
      publicKey: state.vaultInitialized ? { id: 'vaultkey1:abc', suite: 'ml-kem-1024+x25519' } : null,
      wraps: state.vaultInitialized ? [{ id: 'w1' }, { id: 'w2' }] : [],
      retiredKeyIds: [],
      items: [],
    },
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
    fetch: async (path: string) => ({
      ok: true,
      status: 200,
      json: async () => apiResponses[path] ?? {},
    }),
    window: {
      location: mockLocation,
      addEventListener() {
        // no-op
      },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    },
  }
  sandbox.globalThis = sandbox

  vm.runInNewContext(appJs, sandbox)
  await new Promise((r) => setTimeout(r, 20))

  return {
    onboardingCard,
    onboardingCollapsed,
    onboardingCollapsedText,
    onboardingProgress,
    dismissBtn,
    toggleBtn,
    stepIdentity,
    stepFriend,
    stepVault,
    panels,
    mockLocation,
  }
}

describe('apps/vault consumer UX, 6-tab navigation, and 3-step onboarding', () => {
  it('keeps REQUIRED_UI_FILES exact with no extra assets inside apps/vault/ui/', () => {
    const files = readdirSync(UI_DIR)
      .filter((name) => name !== '.DS_Store')
      .toSorted()
    expect(files).toEqual(['app.js', 'index.html', 'qr.js', 'styles.css'])
  })

  it('uses plain 6-tab navigation while preserving exact data-tab and panel IDs', () => {
    const tabMatches = [...html.matchAll(/<button\b[^>]*class="[^"]*\btab\b[^"]*"[^>]*>([\s\S]*?)<\/button>/gi)]
    expect(tabMatches).toHaveLength(6)

    const tabs = tabMatches.map((m) => {
      const dataTab = /data-tab="([^"]+)"/.exec(m[0])?.[1] ?? ''
      const label = m[1]!.replace(/\s+/g, ' ').trim()
      return { dataTab, label }
    })

    expect(tabs).toEqual([
      { dataTab: 'identity', label: 'Identity' },
      { dataTab: 'scapes', label: 'My Scapes' },
      { dataTab: 'play', label: 'Play' },
      { dataTab: 'people', label: 'Friends' },
      { dataTab: 'inbox', label: 'Inbox' },
      { dataTab: 'vault', label: 'Backup' },
    ])

    for (const tab of ['identity', 'scapes', 'play', 'people', 'inbox', 'vault']) {
      expect(html).toContain(`id="tab-${tab}"`)
    }
  })

  it('places the dismissible 3-step Getting Started banner directly above the tabs', () => {
    const bannerIdx = html.indexOf('id="onboarding-banner"')
    const tabsIdx = html.indexOf('<nav class="tabs"')
    expect(bannerIdx).toBeGreaterThan(-1)
    expect(tabsIdx).toBeGreaterThan(bannerIdx)

    expect(html).toContain('Getting Started')
    expect(html).toContain('id="onboarding-step-identity"')
    expect(html).toContain('Set up your Identity')
    expect(html).toContain('id="onboarding-step-friend"')
    expect(html).toContain('Connect a Friend')
    expect(html).toContain('id="onboarding-step-vault"')
    expect(html).toContain('Lock your Backup Vault')
    expect(html).toContain('id="onboarding-dismiss-btn"')
    expect(html).toContain('id="onboarding-collapsed-bar"')
    expect(html).toContain('id="onboarding-toggle-btn"')
    expect(html).toContain('Show setup guide')
  })

  it('hides technical jargon inside <details class="advanced-drawer"> and uses plain consumer copy on the surface', () => {
    const drawers = html.match(/<details\b[^>]*class="[^"]*\badvanced-drawer\b[^"]*"[^>]*>/gi) ?? []
    expect(drawers.length).toBeGreaterThanOrEqual(5)
    expect(html).toContain('<summary>Advanced technical options</summary>')

    const visibleHtml = stripAdvancedDrawers(html)
    const visibleText = stripTags(visibleHtml)

    // Friendly consumer copy MUST appear on the default visible surface
    expect(visibleText).toContain('Your Identity')
    expect(visibleText).toContain('Security Key File')
    expect(visibleText).toContain('Your YubiKey or device key file. We never upload your private key.')
    expect(visibleText).toContain('Home Server')
    expect(visibleText).toContain('Connect to Home Server')
    expect(visibleText).toContain('Scape Name')
    expect(visibleText).toContain('Your Friends')
    expect(visibleText).toContain('Your Backup Vault')

    // Technical jargon MUST NOT appear on the default visible surface (outside advanced drawers)
    for (const forbidden of [
      /\bYour Hardware Identity\b/i,
      /\bKey Log\b/i,
      /\bkeylog\b/i,
      /\bRepository Slug\b/i,
      /\bTarget Node URL\b/i,
      /\bDefault Node Address\b/i,
      /\bNode Pool\b/i,
      /\bK=3\b/i,
      /\bML-KEM\b/i,
      /\bX25519\b/i,
      /\bPQ Vault\b/i,
      /\bSHA-256\b/i,
      /\bCiphertext\b/i,
      /\bOpenSSH\b/i,
      /\bEd25519\b/i,
      /\bGit history\b/i,
      /\bRe-wrap\b/i,
      /\bRekey\b/i,
    ]) {
      expect(visibleText).not.toMatch(forbidden)
    }

    // Technical forms & raw IDs MUST stay tucked inside advanced drawers while still present in HTML
    for (const advancedId of [
      'identity-summary',
      'export-card-btn',
      'pq-key-config-form',
      'import-identity-form',
      'publish-pq-passphrase',
      'publish-object-format',
      'nodes-status-box',
      'personal-nodes-form',
      'check-repo-form',
      'fetch-contact-form',
      'import-card-form',
      'import-receipt-form',
      'withdraws-list',
      'vault-pubkey-box',
      'vault-rotate-key-btn',
      'backups-dir-note',
    ]) {
      expect(html).toContain(`id="${advancedId}"`)
      expect(visibleHtml).not.toContain(`id="${advancedId}"`)
    }
  })

  it('preserves strict CSP, zero external URLs/CDNs, zero innerHTML/.style., CSRF meta, and all critical DOM IDs', () => {
    // Exact CSRF meta tag appears once & brand header preserved for daemon-bundle.test.ts
    expect(html).toContain('XP SCAPES')
    const csrfMatches = html.match(/<meta name="xp-csrf" content="__XP_CSRF_TOKEN__" \/>/g) ?? []
    expect(csrfMatches).toHaveLength(1)
    expect(html.split('__XP_CSRF_TOKEN__')).toHaveLength(2)

    // Strict CSP: zero inline styles, zero inline event handlers, zero external script/link/font/CDN URLs
    expect(html).toContain('<link rel="stylesheet" href="/styles.css" />')
    expect(html).toContain('<script src="/qr.js"></script>')
    expect(html).toContain('<script src="/app.js"></script>')
    expect(html).not.toMatch(/\bstyle=/i)
    expect(html).not.toMatch(/\son[a-z]+=/i)
    expect(html).not.toMatch(/<(?:link|script|img|iframe)\b[^>]*(?:href|src)="https?:\/\//i)
    expect(stylesCss).not.toMatch(/@import\b/i)
    expect(stylesCss).not.toMatch(/url\(\s*['"]?https?:\/\//i)
    expect(appJs).not.toContain('innerHTML')
    expect(appJs).not.toMatch(/\.style\./)
    expect(appJs).not.toContain('e.currentTarget.reset()')
    expect(appJs).not.toMatch(/https?:\/\/(?:cdn|fonts|unpkg|jsdelivr)/i)

    // Preserved critical contracts verified by meet-uri.test.ts, scapes-publish.test.ts, vault-app.test.ts
    expect(appJs).toContain('Source tree (named by the owners, not checked here): ')
    expect(appJs).toContain('sourceTree')
    expect(appJs).toContain('policyVersion')
    expect(appJs).toContain('resolves')
    // Passphrase must never be stored in localStorage and must clear in finally.
    expect(appJs).toContain("if (pqPassphraseInput) pqPassphraseInput.value = ''")
    expect(appJs).toContain('X-XP-Object-Format')
    expect(appJs).toContain('pqKeyPassphrase')

    // Every critical existing DOM ID must remain intact
    for (const requiredId of [
      'status-strip',
      'toast',
      'tab-identity',
      'identity-summary',
      'config-form',
      'register-node-btn',
      'show-meet-qr-btn',
      'export-card-btn',
      'meet-qr-panel',
      'hide-meet-qr-btn',
      'meet-qr-svg',
      'meet-qr-meta',
      'meet-qr-uri',
      'copy-meet-uri-btn',
      'import-identity-form',
      'import-keylog-file',
      'doctor-list',
      'tab-scapes',
      'publish-scape-form',
      'publish-scape-file',
      'clear-publish-file',
      'publish-file-review',
      'publish-file-inventory',
      'publish-result-box',
      'published-projects-list',
      'checkpoints-list',
      'catalog-form',
      'load-expressions-btn',
      'catalog-list',
      'expressions-list',
      'nodes-status-box',
      'personal-nodes-form',
      'probe-nodes-btn',
      'failover-catalog-btn',
      'check-repo-form',
      'nodes-probe-list',
      'tab-play',
      'play-reload-btn',
      'play-open-tab-link',
      'play-unavailable-notice',
      'play-stage',
      'tab-people',
      'import-meet-uri-form',
      'fetch-contact-form',
      'import-card-form',
      'contacts-list',
      'mets-list',
      'withdraws-list',
      'import-receipt-form',
      'discovery-preview-form',
      'discovery-peer-select',
      'discovery-exclude-wrap',
      'discovery-exclude-list',
      'issue-discovery-btn',
      'discovery-preview-box',
      'discoveries-list',
      'tab-inbox',
      'pull-inbox-form',
      'inbox-columns',
      'inbox-follow',
      'inbox-introduced',
      'inbox-showcase',
      'pull-venues-btn',
      'pull-next-venues-btn',
      'inbox-venues',
      'tab-vault',
      'vault-lock-card',
      'vault-lock-status',
      'vault-rotate-key-btn',
      'vault-lock-btn',
      'vault-setup-form',
      'vault-unlock-form',
      'vault-pubkey-box',
      'seal-form',
      'vault-recipients-wrap',
      'vault-recipients-list',
      'vault-items',
      'vault-opened',
      'create-backup-btn',
      'refresh-backups-btn',
      'backups-dir-note',
      'backups-list',
      'meet-confirm-modal',
      'meet-confirm-title',
      'meet-confirm-warning',
      'meet-confirm-details',
      'meet-confirm-name-wrap',
      'meet-confirm-name',
      'meet-confirm-cancel-btn',
      'meet-confirm-accept-btn',
      'receipt-qr-modal',
      'receipt-qr-title',
      'receipt-qr-subtitle',
      'receipt-qr-svg',
      'receipt-qr-uri',
      'copy-receipt-qr-btn',
      'close-receipt-qr-btn',
    ]) {
      expect(html).toContain(`id="${requiredId}"`)
    }

    // Default UI placeholders and node URLs use Official Seed Node (Ulysses), never localhost:4180
    expect(html).not.toContain('http://127.0.0.1:4180')
    expect(appJs).not.toContain('http://127.0.0.1:4180')
    expect(html).toContain('https://ulysses.xpscapes.net')
    expect(appJs).toContain('https://ulysses.xpscapes.net')

    // Official Network UX controls and collapsible consumer drawers
    for (const uxId of [
      'header-network-pill',
      'identity-hero-card',
      'identity-settings-drawer',
      'passkey-drawer',
      'social-recovery-drawer',
      'official-network-card',
      'sync-official-network-btn',
      'browse-official-catalog-btn',
      'official-nodes-list',
      'publish-scape-drawer',
    ]) {
      expect(html).toContain(`id="${uxId}"`)
    }

    // Preserve #publish-file-inventory direct parent <details class="hidden">
    expect(html).toMatch(
      /<details class="hidden">\s*<summary>[^<]+<\/summary>\s*<pre id="publish-file-inventory"[^>]*><\/pre>\s*<\/details>/,
    )
  })

  it('dynamically updates Getting Started steps from API state, navigates tabs, and auto-collapses when all 3 are done', async () => {
    // Scenario 0: Brand-new device (0 of 3 done) -> banner visible, all steps marked "To do"
    const fresh = await runWithApiState({ identityInitialized: false, contactsCount: 0, vaultInitialized: false })
    expect(fresh.onboardingCard.classList.contains('hidden')).toBe(false)
    expect(fresh.onboardingCollapsed.classList.contains('hidden')).toBe(true)
    expect(fresh.onboardingProgress.textContent).toBe('0 of 3 done')
    expect(fresh.stepIdentity.status.textContent).toBe('To do')
    expect(fresh.stepFriend.status.textContent).toBe('To do')
    expect(fresh.stepVault.status.textContent).toBe('To do')

    // Scenario 1: Partial setup (1 of 3 done) -> banner visible, step clicks jump tabs, hide/show toggles cleanly
    const partial = await runWithApiState({ identityInitialized: true, contactsCount: 0, vaultInitialized: false })
    expect(partial.onboardingCard.classList.contains('hidden')).toBe(false)
    expect(partial.onboardingCollapsed.classList.contains('hidden')).toBe(true)
    expect(partial.onboardingProgress.textContent).toBe('1 of 3 done')
    expect(partial.stepIdentity.btn.classList.contains('is-done')).toBe(true)
    expect(partial.stepIdentity.status.textContent).toBe('Done')
    expect(partial.stepFriend.btn.classList.contains('is-done')).toBe(false)
    expect(partial.stepFriend.status.textContent).toBe('To do')
    expect(partial.stepVault.btn.classList.contains('is-done')).toBe(false)

    // Clicking step 2 jumps to Friends tab (data-tab="people")
    partial.stepFriend.btn.click()
    expect(partial.mockLocation.hash).toBe('people')
    expect(partial.panels.find((p) => p.id === 'tab-people')?.classList.contains('active')).toBe(true)

    // Clicking step 3 jumps to Backup tab (data-tab="vault")
    partial.stepVault.btn.click()
    expect(partial.mockLocation.hash).toBe('vault')
    expect(partial.panels.find((p) => p.id === 'tab-vault')?.classList.contains('active')).toBe(true)

    // Clicking step 1 jumps back to Identity tab (data-tab="identity")
    partial.stepIdentity.btn.click()
    expect(partial.mockLocation.hash).toBe('identity')
    expect(partial.panels.find((p) => p.id === 'tab-identity')?.classList.contains('active')).toBe(true)

    // Dismissing collapses card and exposes "Show setup guide"
    partial.dismissBtn.click()
    expect(partial.onboardingCard.classList.contains('hidden')).toBe(true)
    expect(partial.onboardingCollapsed.classList.contains('hidden')).toBe(false)
    partial.toggleBtn.click()
    expect(partial.onboardingCard.classList.contains('hidden')).toBe(false)
    expect(partial.onboardingCollapsed.classList.contains('hidden')).toBe(true)

    // Scenario 2: All 3 steps complete -> automatically collapses cleanly with "Show setup guide" toggle
    const complete = await runWithApiState({ identityInitialized: true, contactsCount: 1, vaultInitialized: true })
    expect(complete.onboardingProgress.textContent).toBe('All 3 steps complete')
    expect(complete.stepIdentity.status.textContent).toBe('Done')
    expect(complete.stepFriend.status.textContent).toBe('Done')
    expect(complete.stepVault.status.textContent).toBe('Done')
    expect(complete.onboardingCard.classList.contains('hidden')).toBe(true)
    expect(complete.onboardingCollapsed.classList.contains('hidden')).toBe(false)
    expect(complete.onboardingCollapsedText.textContent).toContain('All 3 steps done')

    // User can re-open completed guide via "Show setup guide"
    complete.toggleBtn.click()
    expect(complete.onboardingCard.classList.contains('hidden')).toBe(false)
    expect(complete.onboardingCollapsed.classList.contains('hidden')).toBe(true)
  })
})
