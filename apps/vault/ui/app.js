const csrf = document.querySelector('meta[name="xp-csrf"]')?.getAttribute('content') ?? ''
const BASE = document.querySelector('meta[name="xp-base"]')?.getAttribute('content') ?? ''
let vaultSessionToken = ''
const DEFAULT_OFFICIAL_NODE_URL = 'https://ulysses.xpscapes.net'
let defaultNodeUrl = DEFAULT_OFFICIAL_NODE_URL
let currentMeetUri = ''
let currentReceiptQrUri = ''
let pendingMeetImport = null
let toastTimer = null
let latestIdentityState = null
let latestVaultUnlocked = false
let scapeVisibilityMode = 'public'
let identityDrawersInitialized = false
let doctorDrawerInitialized = false

const officialNetworkState = {
  officialNodes: [],
  activeNodes: [],
  registryStatus: 'none',
  probesByOrigin: new Map(),
  syncing: false,
  autoSyncAttempted: false,
  lastMessage: '',
}

const ONBOARDING_STORAGE_KEY = 'xp-vault-onboarding-dismissed'
const onboardingState = {
  identityLoaded: false,
  contactsLoaded: false,
  vaultLoaded: false,
  hasIdentity: false,
  hasFriend: false,
  hasVault: false,
  dismissed: false,
  forceOpen: false,
}

try {
  onboardingState.dismissed = window.localStorage.getItem(ONBOARDING_STORAGE_KEY) === '1'
} catch {
  // Ignore storage restrictions
}

const DOCTOR_LABELS = {
  node: 'App runtime',
  git: 'Version storage',
  openssh: 'Security keys',
  'git-lfs': 'Large files',
  rustc: 'Build tools',
  'node-pqc': 'Post-quantum',
  pqc: 'Post-quantum',
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function showToast(message) {
  const el = document.getElementById('toast')
  if (!el) return
  el.textContent = message
  el.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.classList.add('hidden')
    toastTimer = null
  }, 4500)
}

async function api(path, options = {}) {
  const method = options.method ?? 'GET'
  const headers = { ...options.headers }
  if (method !== 'GET' && method !== 'HEAD') {
    headers['X-XP-Token'] = csrf
    headers['Content-Type'] = options.body instanceof Blob ? 'application/octet-stream' : 'application/json'
    if (vaultSessionToken && path.startsWith('/api/vault')) {
      headers['X-XP-Vault-Session'] = vaultSessionToken
    }
  }
  const res = await fetch(`${BASE}${path}`, { ...options, method, headers })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const error = new Error(data.error ?? `Request failed (${res.status})`)
    if (data.review) error.review = data.review
    throw error
  }
  return data
}

const PLAY_HANDOFF_TIMEOUT_MS = 30000
let playViewerMounted = false
let playViewerLoading = false
let playViewerCheckId = 0
let playHandoffRequestSeq = 0
let activePlayHandoff = null

function setPlayStatus(message, isError = false) {
  const statusEl = document.getElementById('play-handoff-status')
  if (!statusEl) return
  if (!message) {
    statusEl.textContent = ''
    statusEl.classList.add('hidden')
    statusEl.classList.remove('is-error')
    return
  }
  statusEl.textContent = message
  statusEl.classList.remove('hidden')
  statusEl.classList.toggle('is-error', Boolean(isError))
}

function cancelActivePlayHandoff(reason) {
  const current = activePlayHandoff
  if (!current) return
  activePlayHandoff = null
  if (current.timer) {
    clearTimeout(current.timer)
    current.timer = null
  }
  if (current.port) {
    try {
      current.port.close()
    } catch {
      // Ignore close error on already-closed port
    }
    current.port = null
  }
  if (!current.settled) {
    current.settled = true
    if (reason) current.reject(new Error(reason))
    else current.resolve({ cancelled: true })
  }
}

function base64ToUint8Array(base64) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

window.addEventListener('message', (event) => {
  if (event.origin !== 'null' || event.data?.type !== 'xpscapes:ready') return
  const port = event.ports?.[0]
  if (!port) return

  const handoff = activePlayHandoff
  const frame = handoff?.frame ?? document.getElementById('vault-player-frame')
  if (!frame || event.source !== frame.contentWindow) {
    try {
      port.close()
    } catch {
      // Ignore
    }
    return
  }

  // Manual Play tab open or viewer reload: close the unused port so manual file picking works identically.
  if (!handoff || handoff.settled || handoff.port) {
    try {
      port.close()
    } catch {
      // Ignore
    }
    return
  }

  handoff.port = port
  port.addEventListener(
    'message',
    (msgEvent) => {
      if (activePlayHandoff !== handoff || handoff.settled) return
      const msg = msgEvent.data
      if (msg?.type === 'xpscapes:opened' || msg?.type === 'xpscapes:error') {
        handoff.settled = true
        if (handoff.timer) {
          clearTimeout(handoff.timer)
          handoff.timer = null
        }
        try {
          port.close()
        } catch {
          // Ignore
        }
        handoff.port = null
        activePlayHandoff = null
        if (msg.type === 'xpscapes:opened') {
          handoff.resolve({ opened: true })
        } else {
          handoff.reject(
            new Error(
              typeof msg.message === 'string' && msg.message
                ? msg.message
                : 'The offline player could not open this Scape.',
            ),
          )
        }
      }
    },
    { once: true },
  )
  port.start()
  try {
    port.postMessage({ type: 'xpscapes:open', ...handoff.selection })
  } catch {
    cancelActivePlayHandoff('Could not hand off the verified Scape to the isolated player.')
  }
})

function createOfflinePlayerFrame() {
  const frame = document.createElement('iframe')
  frame.setAttribute('id', 'vault-player-frame')
  frame.setAttribute('class', 'player-frame')
  frame.setAttribute('title', 'Offline XP Scapes Player')
  // Keep the offline viewer in an opaque sandboxed origin so a playing Scape cannot touch Vault DOM or /api/*.
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.setAttribute('allow', 'fullscreen')
  frame.setAttribute('src', `${BASE}/viewer.html`)
  return frame
}

async function ensurePlayViewer(forceReload = false, handoffSelection = null) {
  const stage = document.getElementById('play-stage')
  const notice = document.getElementById('play-unavailable-notice')
  if (!stage) {
    if (handoffSelection) throw new Error('Play stage is not available.')
    return
  }
  const shouldReload = forceReload || Boolean(handoffSelection)
  if ((playViewerMounted || playViewerLoading) && !shouldReload) return

  const checkId = ++playViewerCheckId
  playViewerLoading = true
  if (shouldReload) {
    cancelActivePlayHandoff()
    playViewerMounted = false
    stage.replaceChildren()
  }

  let handoffPromise = null
  let unavailableError = null
  try {
    const res = await fetch(`${BASE}/viewer.html`, { method: 'HEAD' })
    if (checkId !== playViewerCheckId) return { cancelled: true }
    if (!res.ok) {
      playViewerMounted = false
      playViewerLoading = false
      stage.replaceChildren()
      if (notice) {
        notice.textContent =
          res.status === 404
            ? 'Offline player bundle is not present in this checkout. Run pnpm --dir apps/player viewer or pnpm --dir apps/vault build:daemon, then choose Reload player.'
            : `Offline player could not be loaded (HTTP ${res.status}).`
        notice.classList.remove('hidden')
      }
      if (handoffSelection) {
        unavailableError = new Error(
          res.status === 404
            ? 'Offline player bundle is not present in this checkout.'
            : `Offline player could not be loaded (HTTP ${res.status}).`,
        )
      }
    } else {
      if (notice) {
        notice.textContent = ''
        notice.classList.add('hidden')
      }
      const frame = createOfflinePlayerFrame()
      if (handoffSelection) {
        handoffPromise = new Promise((resolve, reject) => {
          const handoff = {
            frame,
            selection: handoffSelection,
            port: null,
            timer: null,
            settled: false,
            resolve,
            reject,
          }
          handoff.timer = setTimeout(() => {
            if (activePlayHandoff !== handoff || handoff.settled) return
            cancelActivePlayHandoff('Timed out waiting for the isolated player to open this Scape.')
          }, PLAY_HANDOFF_TIMEOUT_MS)
          activePlayHandoff = handoff
        })
      }
      stage.replaceChildren(frame)
      playViewerMounted = true
      playViewerLoading = false
    }
  } catch (err) {
    if (checkId !== playViewerCheckId) return { cancelled: true }
    playViewerMounted = false
    playViewerLoading = false
    stage.replaceChildren()
    if (notice) {
      notice.textContent = 'Could not reach the local offline player. Choose Reload player to try again.'
      notice.classList.remove('hidden')
    }
    if (handoffSelection) throw err
    return
  }

  if (unavailableError) throw unavailableError
  if (handoffPromise) {
    return await handoffPromise
  }
}

async function playRemoteScape(options, triggerButton) {
  const label = options.title || 'Scape'
  const requestId = ++playHandoffRequestSeq
  if (triggerButton) triggerButton.disabled = true
  showToast(`Verifying & opening "${label}"...`)
  try {
    const body = {
      scapeUrl: options.scapeUrl,
      proofUrl: options.proofUrl,
      trustUrl: options.trustUrl,
      ...(options.first ? { first: options.first } : {}),
      ...(options.expected ? { expected: options.expected } : {}),
      ...(options.laterProofUrls ? { laterProofUrls: options.laterProofUrls } : {}),
      ...(options.laterProofs ? { laterProofs: options.laterProofs } : {}),
    }
    const verified = await api('/api/scapes/play-package', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    if (requestId !== playHandoffRequestSeq) return

    const scapeBytes = base64ToUint8Array(verified.packageBase64)
    const file = new File([scapeBytes], verified.fileName, { type: 'application/octet-stream' })
    const proof = new File([verified.proofJson], 'proof.json', { type: 'application/json' })
    const trust = new File([verified.trustJson], 'trust.json', { type: 'application/json' })
    const later =
      Array.isArray(verified.laterProofsJson) && verified.laterProofsJson.length
        ? verified.laterProofsJson.map(
            (entry, idx) => new File([entry], `later-${idx + 1}.proof.json`, { type: 'application/json' }),
          )
        : undefined
    const title = verified.title || label

    setPlayStatus(`Opening "${title}" in the isolated player...`)
    activateTab('play', { skipAutoMount: true })
    if (window.location.hash !== '#play') {
      window.location.hash = 'play'
    }

    const outcome = await ensurePlayViewer(true, {
      file,
      proof,
      trust,
      pin: verified.manifest,
      ...(later ? { later } : {}),
    })
    if (requestId !== playHandoffRequestSeq || outcome?.cancelled) return

    setPlayStatus(`Playing "${title}" · Verified in isolated player`)
    showToast(`Playing "${title}" in the isolated player.`)
  } catch (err) {
    if (requestId !== playHandoffRequestSeq) return
    const msg = err instanceof Error ? err.message : String(err)
    if (document.getElementById('tab-play')?.classList.contains('active')) {
      setPlayStatus(`Could not open "${label}": ${msg}`, true)
    }
    showToast(`Could not play "${label}": ${msg}`)
  } finally {
    if (triggerButton) triggerButton.disabled = false
  }
}

function createPlayButton(options) {
  const btn = document.createElement('button')
  btn.className = 'btn primary'
  btn.type = 'button'
  btn.dataset.action = 'play-scape'
  btn.textContent = 'Play'
  btn.addEventListener('click', () => {
    void playRemoteScape(options, btn)
  })
  return btn
}

async function playVaultScape(item, triggerButton) {
  const label = item.scapeTitle || item.label || 'Private Scape'
  const requestId = ++playHandoffRequestSeq
  if (triggerButton) triggerButton.disabled = true
  showToast(`Decrypting & opening "${label}"...`)
  try {
    const playable = await api('/api/vault/play-scape', {
      method: 'POST',
      body: JSON.stringify({ itemId: item.id }),
    })
    if (requestId !== playHandoffRequestSeq) return

    const scapeBytes = base64ToUint8Array(playable.packageBase64)
    const file = new File([scapeBytes], playable.fileName, { type: 'application/octet-stream' })
    const title = playable.title || label

    setPlayStatus(`Opening "${title}" privately in the isolated viewer...`)
    activateTab('play', { skipAutoMount: true })
    if (window.location.hash !== '#play') {
      window.location.hash = 'play'
    }

    const outcome = await ensurePlayViewer(true, {
      file,
      pin: playable.manifest,
    })
    if (requestId !== playHandoffRequestSeq || outcome?.cancelled) return

    setPlayStatus(`Playing "${title}" · Decrypted privately on this device`)
    showToast(`Playing "${title}" privately on this device.`)
  } catch (err) {
    if (requestId !== playHandoffRequestSeq) return
    const msg = err instanceof Error ? err.message : String(err)
    if (document.getElementById('tab-play')?.classList.contains('active')) {
      setPlayStatus(`Could not open "${label}": ${msg}`, true)
    }
    showToast(`Could not play "${label}": ${msg}`)
  } finally {
    if (triggerButton) triggerButton.disabled = false
  }
}

function activateTab(name, options = {}) {
  for (const btn of document.querySelectorAll('.tab')) {
    const isActive = btn.dataset.tab === name
    btn.classList.toggle('active', isActive)
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false')
  }
  for (const panel of document.querySelectorAll('.panel')) {
    panel.classList.toggle('active', panel.id === `tab-${name}`)
  }
  if (name === 'play' && !options.skipAutoMount) {
    void ensurePlayViewer()
  }
}

document.getElementById('play-reload-btn')?.addEventListener('click', () => {
  cancelActivePlayHandoff()
  setPlayStatus('')
  void ensurePlayViewer(true)
})

for (const btn of document.querySelectorAll('.tab')) {
  btn.addEventListener('click', () => {
    const name = btn.dataset.tab
    window.location.hash = name
    activateTab(name)
  })
}

function syncHashTab() {
  const h = window.location.hash.replace(/^#/, '')
  if (['identity', 'scapes', 'play', 'people', 'inbox', 'vault'].includes(h)) activateTab(h)
}
window.addEventListener('hashchange', syncHashTab)
syncHashTab()

function renderOnboarding() {
  const card = document.getElementById('onboarding-card')
  const collapsedBar = document.getElementById('onboarding-collapsed-bar')
  const collapsedText = document.getElementById('onboarding-collapsed-text')
  const progress = document.getElementById('onboarding-progress')
  if (!card || !collapsedBar) return

  const steps = [
    { key: 'identity', num: '1', done: onboardingState.hasIdentity, id: 'onboarding-step-identity' },
    { key: 'friend', num: '2', done: onboardingState.hasFriend, id: 'onboarding-step-friend' },
    { key: 'vault', num: '3', done: onboardingState.hasVault, id: 'onboarding-step-vault' },
  ]

  let doneCount = 0
  for (const step of steps) {
    if (step.done) doneCount += 1
    const btn = document.getElementById(step.id)
    if (!btn) continue
    btn.classList.toggle('is-done', step.done)
    const badge = btn.querySelector(`[data-step-badge="${step.key}"]`)
    if (badge) badge.textContent = step.done ? '✓' : step.num
    const status = btn.querySelector(`[data-step-status="${step.key}"]`)
    if (status) status.textContent = step.done ? 'Done' : 'To do'
  }

  const anyLoaded = onboardingState.identityLoaded || onboardingState.contactsLoaded || onboardingState.vaultLoaded
  const allLoaded = onboardingState.identityLoaded && onboardingState.contactsLoaded && onboardingState.vaultLoaded
  const allDone = allLoaded && doneCount === 3

  if (progress) {
    progress.classList.toggle('is-complete', allDone)
    progress.textContent = !anyLoaded
      ? 'Checking setup...'
      : allDone
        ? 'All 3 steps complete'
        : `${doneCount} of 3 done`
  }

  const shouldCollapse = onboardingState.dismissed || (allDone && !onboardingState.forceOpen)
  card.classList.toggle('hidden', shouldCollapse)
  collapsedBar.classList.toggle('hidden', !shouldCollapse)

  if (collapsedText) {
    collapsedText.textContent = allDone
      ? 'Setup complete · All 3 steps done'
      : `Getting Started · ${doneCount} of 3 done`
  }
}

document.getElementById('onboarding-step-identity')?.addEventListener('click', () => {
  window.location.hash = 'identity'
  activateTab('identity')
  const settingsDrawer = document.getElementById('identity-settings-drawer')
  if (settingsDrawer) settingsDrawer.open = true
  document.querySelector('#config-form input[name="displayName"]')?.focus()
})

document.getElementById('onboarding-step-friend')?.addEventListener('click', () => {
  window.location.hash = 'people'
  activateTab('people')
  document.querySelector('#import-meet-uri-form textarea[name="uri"]')?.focus()
})

document.getElementById('onboarding-step-vault')?.addEventListener('click', () => {
  window.location.hash = 'vault'
  activateTab('vault')
  const setupInput = document.querySelector('#vault-setup-form:not(.hidden) input[name="primarySecret"]')
  const unlockInput = document.querySelector('#vault-unlock-form:not(.hidden) input[name="secret"]')
  ;(setupInput ?? unlockInput)?.focus()
})

document.getElementById('onboarding-dismiss-btn')?.addEventListener('click', () => {
  onboardingState.dismissed = true
  onboardingState.forceOpen = false
  try {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, '1')
  } catch {
    // Ignore storage restrictions
  }
  renderOnboarding()
})

document.getElementById('onboarding-toggle-btn')?.addEventListener('click', () => {
  onboardingState.dismissed = false
  onboardingState.forceOpen = true
  try {
    window.localStorage.removeItem(ONBOARDING_STORAGE_KEY)
  } catch {
    // Ignore storage restrictions
  }
  renderOnboarding()
})

document.getElementById('friends-show-meet-qr-btn')?.addEventListener('click', () => {
  window.location.hash = 'identity'
  activateTab('identity')
  document.getElementById('show-meet-qr-btn')?.click()
})

function friendlyServerName(nodeUrl) {
  const clean = String(nodeUrl || '').replace(/\/+$/, '')
  for (const node of officialNetworkState.officialNodes) {
    if (String(node.origin || '').replace(/\/+$/, '') === clean) return node.name
  }
  try {
    const host = new URL(clean).hostname.toLowerCase()
    if (host === 'ulysses.xpscapes.net') return 'Ulysses'
    if (host === 'odysseus.xpscapes.org') return 'Odysseus'
    return host
  } catch {
    return clean || 'Ulysses'
  }
}

function initialsFromName(name) {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (!parts.length) return 'XP'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[1][0]).toUpperCase()
}

function isSystemRelease(entry) {
  const project = String(entry?.project || entry?.latest?.project || '')
  const repoName = String(entry?.name || '')
  return (
    project.startsWith('registry:') ||
    project.startsWith('software:') ||
    repoName === 'registry-xpscapes' ||
    repoName === 'software-xpscapes-cli'
  )
}

function systemReleaseLabel(entry) {
  const project = String(entry?.project || entry?.latest?.project || '')
  const repoName = String(entry?.name || '')
  if (project === 'registry:xpscapes' || repoName === 'registry-xpscapes') {
    return 'XP Scapes Node Registry'
  }
  if (project === 'software:xpscapes-cli' || repoName === 'software-xpscapes-cli') {
    return 'XP Scapes CLI'
  }
  return entry?.latest?.title || repoName || project || 'System package'
}

function updateHeaderAndStatus() {
  const pill = document.getElementById('header-network-pill')
  const dot = document.getElementById('header-network-dot')
  const text = document.getElementById('header-network-text')
  const onlineCount = [...officialNetworkState.probesByOrigin.values()].filter((p) => p.ok && p.nodeKeyVerified).length
  const registryNodes = officialNetworkState.activeNodes.filter((n) => n.source === 'registry')
  const verifiedCount = registryNodes.length || officialNetworkState.officialNodes.length

  if (pill && dot && text) {
    pill.classList.remove('is-verified', 'is-offline')
    dot.classList.remove('is-online', 'is-checking', 'is-offline', 'is-idle')
    if (officialNetworkState.syncing) {
      dot.classList.add('is-checking')
      text.textContent = 'Official Network…'
    } else if (officialNetworkState.registryStatus === 'active' || onlineCount > 0) {
      pill.classList.add('is-verified')
      dot.classList.add('is-online')
      const count = onlineCount > 0 ? onlineCount : verifiedCount
      text.textContent = onlineCount > 0 ? `Official Network · ${count} online` : `Official Network · ${count} verified`
    } else {
      dot.classList.add('is-idle')
      text.textContent = 'Official Network'
    }
  }

  const strip = document.getElementById('status-strip')
  if (strip && latestIdentityState) {
    if (latestIdentityState.initialized) {
      const displayName = latestIdentityState.config?.displayName?.trim()
      strip.textContent = displayName || 'Signed in'
    } else {
      strip.textContent = 'Not set up'
    }
  }
}

function syncDefaultNodeInputs(nodeUrl) {
  for (const selector of [
    '#publish-scape-form input[name="nodeUrl"]',
    '#catalog-form input[name="nodeUrl"]',
    '#pull-inbox-form input[name="nodeUrl"]',
    '#fetch-contact-form input[name="nodeUrl"]',
  ]) {
    const input = document.querySelector(selector)
    if (input && !input.value) {
      input.value = nodeUrl
    }
  }
}

async function refreshIdentity() {
  const [id, doc] = await Promise.all([api('/api/identity'), api('/api/doctor')])
  latestIdentityState = id
  onboardingState.identityLoaded = true
  onboardingState.hasIdentity = Boolean(id.initialized)
  renderOnboarding()

  if (id.config.defaultNode) defaultNodeUrl = id.config.defaultNode
  syncDefaultNodeInputs(defaultNodeUrl)
  updateHeaderAndStatus()

  const isPasskey = Array.isArray(id.suites) && id.suites.includes('webauthn-sk-ecdsa-sha2-nistp256@openssh.com')
  const hasPq =
    Boolean(id.config?.pqKeyPath) ||
    (Array.isArray(id.suites) && id.suites.some((s) => /mldsa|slhdsa/i.test(String(s))))
  const activeServer = id.config.defaultNode || defaultNodeUrl
  const serverLabel = friendlyServerName(activeServer)

  const avatar = document.getElementById('identity-avatar')
  if (avatar) {
    avatar.textContent = id.initialized ? initialsFromName(id.config.displayName || 'Me') : 'XP'
  }
  const heroName = document.getElementById('identity-hero-name')
  if (heroName) {
    heroName.textContent = id.initialized
      ? id.config.displayName?.trim() || 'Your Local Identity'
      : 'Welcome to XP Scapes'
  }
  const heroSubtitle = document.getElementById('identity-hero-subtitle')
  if (heroSubtitle) {
    heroSubtitle.textContent = id.initialized
      ? 'Keys stay on this device.'
      : 'Private to this device. No central account controls your name or keys.'
  }

  const badgesEl = document.getElementById('identity-badges')
  if (badgesEl) {
    if (id.initialized) {
      const parts = [id.hasHardwareKey ? 'Hardware key' : isPasskey ? 'Passkey' : 'Device key']
      if (hasPq) parts.push('Post-quantum')
      parts.push(serverLabel)
      badgesEl.textContent = parts.join(' · ')
    } else {
      badgesEl.textContent = ''
    }
  }

  const heroActions = document.getElementById('identity-hero-actions')
  const welcomeChooser = document.getElementById('identity-welcome-chooser')
  if (heroActions) heroActions.classList.toggle('hidden', !id.initialized)
  if (welcomeChooser) welcomeChooser.classList.toggle('hidden', Boolean(id.initialized))

  if (!identityDrawersInitialized) {
    identityDrawersInitialized = true
    const settingsDrawer = document.getElementById('identity-settings-drawer')
    const passkeyDrawer = document.getElementById('passkey-drawer')
    const recoveryDrawer = document.getElementById('social-recovery-drawer')
    if (settingsDrawer) settingsDrawer.open = !id.initialized
    if (passkeyDrawer) passkeyDrawer.open = false
    if (recoveryDrawer) recoveryDrawer.open = false
  }

  const overview = document.getElementById('identity-overview')
  if (overview) {
    overview.replaceChildren()
    if (!id.initialized) {
      const chips = [
        ['Name', 'Not set up yet'],
        ['Security Key', 'Not set up yet'],
        ['Home Server', serverLabel],
      ]
      for (const [labelText, valueText] of chips) {
        const chip = document.createElement('div')
        chip.className = 'overview-chip'
        const lbl = document.createElement('span')
        lbl.className = 'overview-label'
        lbl.textContent = labelText
        const val = document.createElement('span')
        val.className = 'overview-value'
        val.textContent = valueText
        chip.append(lbl, val)
        overview.append(chip)
      }
    }
  }

  const summary = document.getElementById('identity-summary')
  if (summary) {
    summary.replaceChildren()
    const rows = [
      ['Person ID', id.person ?? 'Not initialized'],
      ['Key Log Head', id.head ?? '—'],
      ['Suites', id.suites.join(', ') || '—'],
      ['Home Folder', id.homeDir],
    ]
    for (const [k, v] of rows) {
      const dt = document.createElement('dt')
      dt.textContent = k
      const dd = document.createElement('dd')
      dd.textContent = v
      summary.append(dt, dd)
    }
  }

  const form = document.getElementById('config-form')
  if (form) {
    form.elements.displayName.value = id.config.displayName ?? ''
    form.elements.primaryKeyPath.value = id.config.primaryKeyPath ?? ''
    form.elements.defaultNode.value = id.config.defaultNode ?? defaultNodeUrl
  }
  const pqForm = document.getElementById('pq-key-config-form')
  if (pqForm) {
    pqForm.elements.pqKeyPath.value = id.config.pqKeyPath ?? ''
  }

  const checks = Array.isArray(doc.checks) ? doc.checks : []
  const warnChecks = checks.filter((c) => c.status !== 'ok')
  const okChecks = checks.filter((c) => c.status === 'ok')
  const docCard = document.getElementById('doctor-card')
  if (docCard && !doctorDrawerInitialized && checks.length > 0) {
    doctorDrawerInitialized = true
    docCard.open = warnChecks.length > 0
  }
  const docSummary = document.getElementById('doctor-summary')
  if (docSummary) {
    docSummary.classList.remove('is-ok', 'is-warn')
    if (!checks.length) {
      docSummary.textContent = 'Checking…'
    } else if (warnChecks.length === 0) {
      docSummary.textContent = `All ${okChecks.length} ready`
    } else {
      docSummary.classList.add('is-warn')
      docSummary.textContent = `${warnChecks.length} ${warnChecks.length === 1 ? 'issue' : 'issues'}`
    }
  }

  const docList = document.getElementById('doctor-list')
  if (docList) {
    docList.replaceChildren()
    for (const check of warnChecks) {
      const li = document.createElement('li')
      li.className = 'item doctor-item-warn'
      const title = document.createElement('div')
      title.className = 'item-title'
      const badge = document.createElement('span')
      badge.className = 'pill-warn'
      badge.textContent = 'Needs setup · '
      const friendlyName = DOCTOR_LABELS[check.tool] ?? check.tool
      title.append(badge, friendlyName)
      const detail = document.createElement('div')
      detail.className = 'muted'
      detail.textContent = check.detail
      li.append(title, detail)
      docList.append(li)
    }
    for (const check of okChecks) {
      const li = document.createElement('li')
      li.className = 'item doctor-item-compact'
      const title = document.createElement('span')
      title.className = 'doctor-item-name'
      title.textContent = DOCTOR_LABELS[check.tool] ?? check.tool
      const status = document.createElement('span')
      status.className = 'doctor-item-status'
      status.textContent = 'Ready'
      li.append(title, status)
      docList.append(li)
    }
  }
}

document.getElementById('welcome-passkey-btn')?.addEventListener('click', () => {
  const drawer = document.getElementById('passkey-drawer')
  if (drawer) drawer.open = true
  document.querySelector('#passkey-create-form input[name="displayName"]')?.focus()
})

document.getElementById('welcome-hwkey-btn')?.addEventListener('click', () => {
  const drawer = document.getElementById('identity-settings-drawer')
  if (drawer) drawer.open = true
  document.querySelector('#config-form input[name="primaryKeyPath"]')?.focus()
})

document.getElementById('hero-copy-invite-btn')?.addEventListener('click', async () => {
  try {
    const form = document.getElementById('config-form')
    const nodeOverride = String(form?.elements.defaultNode.value ?? '').trim() || defaultNodeUrl
    const query = nodeOverride ? `?nodeUrl=${encodeURIComponent(nodeOverride)}` : ''
    const data = await api(`/api/identity/meet-uri${query}`)
    currentMeetUri = data.uri
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(data.uri)
      showToast('Copied your invite link to clipboard.')
    } else {
      showToast('Invite link ready. Select Show Meet QR to view it.')
    }
  } catch (err) {
    showToast(err.message)
  }
})

async function refreshCheckpoints() {
  const { checkpoints } = await api('/api/scapes/checkpoints')
  const el = document.getElementById('checkpoints-list')
  if (!el) return
  el.replaceChildren()
  if (!checkpoints.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = 'No saved Scapes yet. Browse a Home Server to verify and save one.'
    el.append(empty)
    return
  }
  const creative = checkpoints.filter((cp) => !isSystemRelease(cp))
  const system = checkpoints.filter((cp) => isSystemRelease(cp))

  if (!creative.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = 'No saved Scapes yet.'
    el.append(empty)
  } else {
    for (const cp of creative) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = `${cp.project} (${cp.branch})`
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent = `Version #${cp.sequence}`
      div.append(title, meta)
      el.append(div)
    }
  }

  if (system.length) {
    const drawer = document.createElement('details')
    drawer.className = 'system-releases-drawer'
    const summary = document.createElement('summary')
    summary.textContent = `System checkpoints (${system.length})`
    const list = document.createElement('div')
    list.className = 'list'
    for (const cp of system) {
      const div = document.createElement('div')
      div.className = 'item system-item'
      const head = document.createElement('div')
      head.className = 'row between'
      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = systemReleaseLabel(cp)
      const badge = document.createElement('span')
      badge.className = 'status-pill'
      badge.textContent = 'Official XP Scapes'
      head.append(title, badge)
      const meta = document.createElement('div')
      meta.className = 'muted mono'
      meta.textContent = `${cp.project} · #${cp.sequence}`
      div.append(head, meta)
      list.append(div)
    }
    drawer.append(summary, list)
    el.append(drawer)
  }
}

function replaceLogAction(contact) {
  const box = document.createElement('details')
  box.className = 'contact-review'
  const label = document.createElement('summary')
  label.textContent = 'Compare a different key history'
  const note = document.createElement('p')
  note.textContent =
    'Choose a signed key history or a contact card from this person. Vault checks the file locally. It keeps the contact name and encryption key.'
  const file = document.createElement('input')
  file.type = 'file'
  file.accept = '.json,application/json'
  file.setAttribute('aria-label', 'Signed key history for ' + contact.displayName)
  const panel = document.createElement('div')
  panel.setAttribute('role', 'status')
  box.append(label, note, file, panel)
  function line(text) {
    const p = document.createElement('p')
    p.textContent = text
    panel.append(p)
  }
  file.addEventListener('change', async () => {
    panel.replaceChildren()
    const source = file.files[0]
    if (!source) return
    file.disabled = true
    try {
      if (source.size > 2 * 1024 * 1024) throw Error('Choose a file up to 2 MiB.')
      const data = JSON.parse(await source.text())
      const request = { person: contact.person, log: Array.isArray(data) ? data : data?.log }
      const post = (fields) =>
        api('/api/contacts/replace-log', { method: 'POST', body: JSON.stringify({ ...request, ...fields }) })
      const preview = await post({})
      line('The histories first differ at entry ' + preview.at + '.')
      for (const [name, copy] of [
        ['Saved', preview.old],
        ['New', preview.next],
      ]) {
        line(name + ' · ' + copy.count + ' entries · head ' + copy.head)
        for (const [i, id] of copy.entries.entries()) line(name + ' entry ' + (i + preview.at) + ' · ' + id)
      }
      line(
        'This changes the contact and ' +
          preview.branches +
          ' branch histories on this computer, including the copies used by the command-line client.',
      )
      const head = document.createElement('input')
      head.type = 'text'
      head.placeholder = 'keylog1:…'
      head.autocomplete = 'off'
      head.spellcheck = false
      const instruction = document.createElement('label')
      instruction.textContent =
        'Ask the person for the full new head through a trusted channel. Enter the ID they gave you.'
      instruction.append(head)
      const apply = document.createElement('button')
      apply.className = 'btn accent'
      apply.type = 'button'
      apply.textContent = 'Replace saved key history'
      apply.disabled = true
      head.addEventListener('input', () => {
        apply.disabled = head.value.trim() !== preview.next.head
      })
      apply.addEventListener('click', async () => {
        if (!window.confirm('Trust this copy for ' + contact.displayName + ' and replace the listed local histories?'))
          return
        file.disabled = true
        apply.disabled = true
        try {
          await post({ confirm: true, head: head.value.trim(), review: preview.review })
          panel.replaceChildren()
          line('Key history replaced. Vault kept private copies of the earlier records.')
          showToast('Replaced the key history of ' + contact.displayName + '.')
          await refreshContacts()
        } catch (error) {
          panel.replaceChildren()
          line(error.message)
          file.value = ''
        } finally {
          file.disabled = false
        }
      })
      panel.append(instruction, apply)
    } catch (error) {
      line(error instanceof SyntaxError ? 'Choose a valid JSON key history.' : error.message)
      file.value = ''
    } finally {
      file.disabled = false
    }
  })
  return box
}

async function refreshContacts() {
  const data = await api('/api/contacts')
  const contacts = data.contacts ?? []
  onboardingState.contactsLoaded = true
  onboardingState.hasFriend = contacts.length > 0
  renderOnboarding()

  const el = document.getElementById('contacts-list')
  if (el) {
    el.replaceChildren()
    if (!contacts.length) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = 'No friends yet. Paste an invite link above or share your Meet QR.'
      el.append(empty)
    } else {
      for (const c of contacts) {
        const div = document.createElement('div')
        div.className = 'item'
        const title = document.createElement('div')
        title.className = 'item-title'
        title.textContent = c.vaultPublicKey ? `${c.displayName} · Private Sharing Ready` : c.displayName
        const sub = document.createElement('div')
        sub.className = 'muted'
        sub.textContent = `Verified friend · update #${c.seq}`
        const btnRow = document.createElement('div')
        btnRow.className = 'row'
        const btn = document.createElement('button')
        btn.className = 'btn'
        btn.type = 'button'
        btn.textContent = 'We Met in Person'
        btn.addEventListener('click', async () => {
          try {
            await api('/api/contacts/met', {
              method: 'POST',
              body: JSON.stringify({ subject: c.person, channel: 'in-person' }),
            })
            showToast(`Recorded in-person meeting with ${c.displayName}.`)
            await refreshContacts()
          } catch (err) {
            showToast(err.message)
          }
        })
        const refreshBtn = document.createElement('button')
        refreshBtn.className = 'btn accent'
        refreshBtn.type = 'button'
        refreshBtn.textContent = 'Check for Updates'
        refreshBtn.addEventListener('click', async () => {
          try {
            const res = await api('/api/contacts/refresh-node', {
              method: 'POST',
              body: JSON.stringify({ nodeUrl: defaultNodeUrl, person: c.person }),
            })
            showToast(
              res.updated
                ? `Updated ${c.displayName}'s profile to version #${res.contact.seq}.`
                : `${c.displayName} is already up to date.`,
            )
            await refreshContacts()
          } catch (err) {
            showToast(err.message)
          }
        })
        btnRow.append(btn, refreshBtn)
        div.append(title, sub, btnRow, replaceLogAction(c))
        el.append(div)
      }
    }
  }

  const contactNameMap = new Map(contacts.map((c) => [c.person, c.displayName]))
  renderGuardianCheckboxes('passkey-guardians-list', contacts)
  renderGuardianCheckboxes('recovery-guardians-list', contacts)

  const peerSelect = document.getElementById('discovery-peer-select')
  if (peerSelect) {
    const prevValue = peerSelect.value
    peerSelect.replaceChildren()
    const placeholder = document.createElement('option')
    placeholder.value = ''
    placeholder.textContent = contacts.length ? 'Choose a friend...' : 'Add a friend first...'
    peerSelect.append(placeholder)
    for (const c of contacts) {
      const opt = document.createElement('option')
      opt.value = c.person
      opt.textContent = c.displayName
      peerSelect.append(opt)
    }
    if (prevValue && contacts.some((c) => c.person === prevValue)) {
      peerSelect.value = prevValue
    }
  }

  const excludeEl = document.getElementById('discovery-exclude-list')
  if (excludeEl) {
    excludeEl.replaceChildren()
    for (const c of contacts) {
      const label = document.createElement('label')
      label.className = 'row'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.name = 'excludePerson'
      cb.value = c.person
      label.append(cb, document.createTextNode(` Hide from ${c.displayName}`))
      excludeEl.append(label)
    }
  }

  const metsEl = document.getElementById('mets-list')
  if (metsEl) {
    metsEl.replaceChildren()
    const mets = data.mets ?? []
    if (!mets.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No in-person meetings recorded yet.'
      metsEl.append(empty)
    } else {
      const withdrawnSet = new Set(data.withdrawnMetIds ?? [])
      for (const m of mets) {
        const div = document.createElement('div')
        div.className = 'item'
        const isWithdrawn = withdrawnSet.has(m.id)
        const subjectLabel = contactNameMap.get(m.met.subject) ?? `${m.met.subject.slice(0, 20)}...`
        const label = document.createElement('div')
        label.textContent = `Met ${subjectLabel} (${m.met.channel === 'in-person' ? 'in person' : m.met.channel}) · ${isWithdrawn ? 'removed' : 'active'}`
        const row = document.createElement('div')
        row.className = 'row'
        const copyBtn = document.createElement('button')
        copyBtn.className = 'btn accent'
        copyBtn.type = 'button'
        copyBtn.textContent = 'Copy Proof'
        copyBtn.addEventListener('click', async () => {
          const receipt = JSON.stringify({ kind: 'met', bytesBase64: m.bytesBase64, signer: m.signer }, null, 2)
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(receipt)
            showToast('Copied signed meeting proof to clipboard.')
          } else {
            showToast('Signed meeting proof ready.')
          }
        })
        row.append(copyBtn)
        const qrBtn = document.createElement('button')
        qrBtn.className = 'btn'
        qrBtn.type = 'button'
        qrBtn.textContent = 'Show Offline QR'
        qrBtn.addEventListener('click', () => {
          void openOfflineReceiptQr('met', m.bytesBase64, m.signer, `Offline Meeting Proof · ${subjectLabel}`)
        })
        row.append(qrBtn)
        if (!isWithdrawn) {
          const wBtn = document.createElement('button')
          wBtn.className = 'btn warn'
          wBtn.type = 'button'
          wBtn.textContent = 'Remove Meeting'
          wBtn.addEventListener('click', async () => {
            try {
              await api('/api/contacts/withdraw', { method: 'POST', body: JSON.stringify({ metIds: [m.id] }) })
              showToast('Saved removal record on this device.')
              await refreshContacts()
            } catch (err) {
              showToast(err.message)
            }
          })
          row.append(wBtn)
        }
        div.append(label, row)
        metsEl.append(div)
      }
    }
  }

  const withdrawsEl = document.getElementById('withdraws-list')
  if (withdrawsEl) {
    withdrawsEl.replaceChildren()
    const withdraws = data.withdraws ?? []
    if (!withdraws.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No removed meeting records.'
      withdrawsEl.append(empty)
    } else {
      for (const w of withdraws) {
        const div = document.createElement('div')
        div.className = 'item'
        const label = document.createElement('div')
        label.textContent = `Removal record #${w.withdraw.sequence} · ${w.withdraw.withdrawn.length} item(s)`
        const row = document.createElement('div')
        row.className = 'row'
        const copyBtn = document.createElement('button')
        copyBtn.className = 'btn accent'
        copyBtn.type = 'button'
        copyBtn.textContent = 'Copy Removal Proof'
        copyBtn.addEventListener('click', async () => {
          const receipt = JSON.stringify({ kind: 'withdraw', bytesBase64: w.bytesBase64, signer: w.signer }, null, 2)
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(receipt)
            showToast('Copied signed removal proof to clipboard.')
          } else {
            showToast('Signed removal proof ready.')
          }
        })
        const qrBtn = document.createElement('button')
        qrBtn.className = 'btn'
        qrBtn.type = 'button'
        qrBtn.textContent = 'Show Offline QR'
        qrBtn.addEventListener('click', () => {
          void openOfflineReceiptQr(
            'withdraw',
            w.bytesBase64,
            w.signer,
            `Offline Removal Proof · #${w.withdraw.sequence}`,
          )
        })
        row.append(copyBtn, qrBtn)
        div.append(label, row)
        withdrawsEl.append(div)
      }
    }
  }

  const discEl = document.getElementById('discoveries-list')
  if (discEl) {
    discEl.replaceChildren()
    const discoveries = data.discoveries ?? []
    if (!discoveries.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No active friend introductions yet.'
      discEl.append(empty)
    } else {
      for (const d of discoveries) {
        const div = document.createElement('div')
        div.className = 'item'
        const peerLabel = contactNameMap.get(d.discovery.peer) ?? `${d.discovery.peer.slice(0, 20)}...`
        const label = document.createElement('div')
        label.textContent = `Mutual introductions via ${peerLabel} · active until ${String(d.discovery.expires).slice(0, 10)}`
        const row = document.createElement('div')
        row.className = 'row'
        const copyBtn = document.createElement('button')
        copyBtn.className = 'btn accent'
        copyBtn.type = 'button'
        copyBtn.textContent = 'Copy Introduction Proof'
        copyBtn.addEventListener('click', async () => {
          const receipt = JSON.stringify({ kind: 'discovery', bytesBase64: d.bytesBase64, signer: d.signer }, null, 2)
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(receipt)
            showToast('Copied signed introduction proof to clipboard.')
          } else {
            showToast('Signed introduction proof ready.')
          }
        })
        const qrBtn = document.createElement('button')
        qrBtn.className = 'btn'
        qrBtn.type = 'button'
        qrBtn.textContent = 'Show Offline QR'
        qrBtn.addEventListener('click', () => {
          void openOfflineReceiptQr('discovery', d.bytesBase64, d.signer, `Offline Introduction Proof · ${peerLabel}`)
        })
        row.append(copyBtn, qrBtn)
        div.append(label, row)
        discEl.append(div)
      }
    }
  }

  const recipEl = document.getElementById('vault-recipients-list')
  if (recipEl) {
    recipEl.replaceChildren()
    const pqContacts = contacts.filter((c) => Boolean(c.vaultPublicKey))
    if (!pqContacts.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'Connect a friend with private sharing enabled on the Friends tab to share private notes.'
      recipEl.append(empty)
    } else {
      for (const c of pqContacts) {
        const label = document.createElement('label')
        label.className = 'row'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.name = 'recipientPerson'
        cb.value = c.person
        label.append(cb, document.createTextNode(` ${c.displayName}`))
        recipEl.append(label)
      }
    }
  }

  const scapeRecipEl = document.getElementById('private-scape-recipients-list')
  if (scapeRecipEl) {
    const prevSelected = new Set(
      [...scapeRecipEl.querySelectorAll('input[name="scapeRecipientPerson"]:checked')].map((el) => el.value),
    )
    scapeRecipEl.replaceChildren()
    const pqContacts = contacts.filter((c) => Boolean(c.vaultPublicKey))
    if (!pqContacts.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent =
        'No friends with private sharing keys yet. Connect a friend on the Friends tab to share private Scapes.'
      scapeRecipEl.append(empty)
    } else {
      for (const c of pqContacts) {
        const label = document.createElement('label')
        label.className = 'row'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.name = 'scapeRecipientPerson'
        cb.value = c.person
        cb.checked = prevSelected.has(c.person)
        label.append(cb, document.createTextNode(` ${c.displayName}`))
        scapeRecipEl.append(label)
      }
    }
  }
}

function renderOfferList(targetId, items) {
  const el = document.getElementById(targetId)
  if (!el) return
  el.replaceChildren()
  if (!items.length) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = 'Nothing here yet.'
    el.append(empty)
    return
  }
  for (const item of items) {
    const div = document.createElement('div')
    div.className = 'item'
    const title = document.createElement('div')
    title.className = 'item-title'
    title.textContent = item.title ?? item.id.slice(0, 22)
    const meta = document.createElement('div')
    meta.className = 'muted'
    meta.textContent = item.nodeUrl
      ? `The server lists ${item.authorName} as the author. Your device has not confirmed this yet.`
      : `By ${item.authorName} · via ${item.route}`
    const btnRow = document.createElement('div')
    btnRow.className = 'row'
    if (item.scapeUrl && item.proofUrl && item.trustUrl) {
      btnRow.append(
        createPlayButton({
          title: item.title ?? item.repo ?? item.id.slice(0, 22),
          scapeUrl: item.scapeUrl,
          proofUrl: item.proofUrl,
          trustUrl: item.trustUrl,
        }),
      )
    }
    const muteBtn = document.createElement('button')
    muteBtn.className = 'btn warn'
    muteBtn.type = 'button'
    muteBtn.textContent = 'Mute on This Device'
    muteBtn.addEventListener('click', async () => {
      await api('/api/inbox/mute', { method: 'POST', body: JSON.stringify({ author: item.author }) })
      showToast('Muted on this device only.')
      await refreshInbox()
    })
    btnRow.append(muteBtn)
    div.append(title, meta, btnRow)
    el.append(div)
  }
}

async function refreshInbox() {
  const data = await api('/api/inbox')
  renderOfferList('inbox-follow', data.follow)
  renderOfferList('inbox-introduced', data.introduced)
  renderOfferList('inbox-showcase', data.showcase)
  const venuesEl = document.getElementById('inbox-venues')
  if (venuesEl) {
    venuesEl.replaceChildren()
    const items = data.venues ?? []
    if (!items.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No curated picks yet. Select Load Picks to check your Home Server.'
      venuesEl.append(empty)
    } else {
      for (const w of items) {
        const div = document.createElement('div')
        div.className = 'item'
        const title = document.createElement('div')
        title.className = 'item-title'
        title.textContent = `${w.title ?? w.project} · via ${w.venueTitle}`
        const meta = document.createElement('div')
        meta.className = 'muted'
        meta.textContent = `Claimed author: ${w.authorName} (ownership not confirmed) · curated by ${w.curatorName}${w.note ? ` — ${w.note}` : ''}`
        const btnRow = document.createElement('div')
        btnRow.className = 'row'
        const muteBtn = document.createElement('button')
        muteBtn.className = 'btn warn'
        muteBtn.type = 'button'
        muteBtn.textContent = 'Mute Curator on This Device'
        muteBtn.addEventListener('click', async () => {
          await api('/api/inbox/venues/preference', {
            method: 'POST',
            body: JSON.stringify({ venue: w.venueId, muted: true }),
          })
          showToast(`Muted "${w.venueTitle}" on this device only.`)
          await refreshInbox()
        })
        btnRow.append(muteBtn)
        div.append(title, meta, btnRow)
        venuesEl.append(div)
      }
    }
  }
}

function pickSyncTargetForItem(item) {
  const synced = new Set((item.syncedNodes ?? []).map((u) => String(u).replace(/\/+$/, '')))
  const cleanDefault = defaultNodeUrl.replace(/\/+$/, '')
  if (!synced.has(cleanDefault)) return cleanDefault
  for (const node of officialNetworkState.officialNodes) {
    const clean = String(node.origin || '').replace(/\/+$/, '')
    if (clean && !synced.has(clean)) return clean
  }
  return cleanDefault
}

function buildVaultScapeCard(item, options = {}) {
  const div = document.createElement('div')
  div.className = 'item'

  const head = document.createElement('div')
  head.className = 'row between item-head'
  const title = document.createElement('div')
  title.className = 'item-title'
  title.textContent = item.scapeTitle || item.label

  const badges = document.createElement('div')
  badges.className = 'row item-badges'
  const sharedCount =
    Array.isArray(item.recipientPersons) && item.recipientPersons.length > 0
      ? item.recipientPersons.length
      : Math.max(0, (item.recipients?.length ?? 1) - 1)
  const isShared = item.visibility === 'shared' || sharedCount > 0
  const visBadge = document.createElement('span')
  visBadge.className = isShared ? 'status-pill is-shared' : 'status-pill is-private'
  visBadge.textContent = isShared ? `Shared · ${sharedCount} ${sharedCount === 1 ? 'person' : 'people'}` : 'Private'

  const syncedNodes = Array.isArray(item.syncedNodes) ? item.syncedNodes : []
  const syncBadge = document.createElement('span')
  syncBadge.className = syncedNodes.length > 0 ? 'status-pill is-synced' : 'status-pill'
  syncBadge.textContent =
    syncedNodes.length > 0 ? `Synced · ${syncedNodes.map(friendlyServerName).join(', ')}` : 'Local only'

  badges.append(visBadge, syncBadge)
  head.append(title, badges)

  const recipientCount = item.recipients?.length ?? 1
  const meta = document.createElement('div')
  meta.className = 'muted'
  meta.textContent = `Private Scape · ${formatBytes(item.cipherBytes)} · Accessible by ${recipientCount} ${recipientCount === 1 ? 'person' : 'people'}`

  const row = document.createElement('div')
  row.className = 'row'
  const playBtn = document.createElement('button')
  playBtn.className = 'btn primary'
  playBtn.type = 'button'
  playBtn.dataset.action = 'play-vault-scape'
  playBtn.textContent = 'Play'
  playBtn.addEventListener('click', () => {
    void playVaultScape(item, playBtn)
  })

  const syncTarget = pickSyncTargetForItem(item)
  const alreadySyncedTarget = syncedNodes.map((u) => String(u).replace(/\/+$/, '')).includes(syncTarget)
  const syncBtn = document.createElement('button')
  syncBtn.className = 'btn'
  syncBtn.type = 'button'
  syncBtn.dataset.action = 'sync-vault-item'
  syncBtn.textContent = alreadySyncedTarget
    ? `Re-sync to ${friendlyServerName(syncTarget)}`
    : `Sync to ${friendlyServerName(syncTarget)}`
  syncBtn.addEventListener('click', async () => {
    syncBtn.disabled = true
    try {
      await api('/api/vault/sync-node', {
        method: 'POST',
        body: JSON.stringify({ itemId: item.id, nodeUrl: syncTarget }),
      })
      showToast(`Synced locked copy of "${item.scapeTitle || item.label}" to ${friendlyServerName(syncTarget)}.`)
      await refreshVault()
    } catch (err) {
      showToast(err.message)
    } finally {
      syncBtn.disabled = false
    }
  })
  row.append(playBtn, syncBtn)
  div.append(head, meta, row)

  if (options.includeAdvanced !== false) {
    const advanced = document.createElement('details')
    advanced.className = 'advanced-drawer item-advanced'
    const advSummary = document.createElement('summary')
    advSummary.textContent = 'Advanced sharing & technical details'
    const advBody = document.createElement('div')
    advBody.className = 'advanced-body stack'
    if (item.manifest) {
      const manifestLine = document.createElement('div')
      manifestLine.className = 'muted mono'
      manifestLine.textContent = `Manifest: ${item.manifest}`
      advBody.append(manifestLine)
    }
    const techLine = document.createElement('div')
    techLine.className = 'muted mono'
    techLine.textContent = `Ciphertext: ${item.ciphertextId} · Envelope: ${item.envelopeId}`
    const advRow = document.createElement('div')
    advRow.className = 'row'
    const rewrapBtn = document.createElement('button')
    rewrapBtn.className = 'btn'
    rewrapBtn.type = 'button'
    rewrapBtn.textContent = 'Share with Checked Friends'
    rewrapBtn.addEventListener('click', async () => {
      try {
        const checked = [...document.querySelectorAll('#vault-recipients-list input[name="recipientPerson"]:checked')]
          .map((input) => input.value)
          .filter(Boolean)
        await api('/api/vault/rewrap', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, recipientPersons: checked }),
        })
        showToast(`Updated sharing access (${checked.length} friend(s) selected).`)
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    const rekeyBtn = document.createElement('button')
    rekeyBtn.className = 'btn warn'
    rekeyBtn.type = 'button'
    rekeyBtn.textContent = 'Lock with New Key for Checked Friends Only'
    rekeyBtn.addEventListener('click', async () => {
      try {
        const checked = [...document.querySelectorAll('#vault-recipients-list input[name="recipientPerson"]:checked')]
          .map((input) => input.value)
          .filter(Boolean)
        const res = await api('/api/vault/rekey', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, recipientPersons: checked }),
        })
        showToast(res.note ?? 'Locked item with a fresh key for the selected friends only.')
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    advRow.append(rewrapBtn, rekeyBtn)
    advBody.append(techLine, advRow)
    advanced.append(advSummary, advBody)
    div.append(advanced)
  }

  return div
}

async function refreshVault() {
  const data = await api('/api/vault')
  onboardingState.vaultLoaded = true
  onboardingState.hasVault = Boolean(data.initialized)
  renderOnboarding()

  const lockStatus = document.getElementById('vault-lock-status')
  const setupForm = document.getElementById('vault-setup-form')
  const unlockForm = document.getElementById('vault-unlock-form')
  const lockBtn = document.getElementById('vault-lock-btn')
  const rotateBtn = document.getElementById('vault-rotate-key-btn')
  const upgradeWrapBtn = document.getElementById('vault-upgrade-wrap-btn')
  const wrapHint = document.getElementById('vault-wrap-hint')
  const isUnlocked = data.initialized && !data.locked && Boolean(vaultSessionToken)
  latestVaultUnlocked = isUnlocked
  const weakWraps = Number(data.weakWraps ?? 0)

  const privateLockedNotice = document.getElementById('private-scape-locked-notice')
  if (privateLockedNotice) {
    privateLockedNotice.classList.toggle('hidden', isUnlocked)
  }

  if (setupForm) setupForm.classList.toggle('hidden', data.initialized)
  if (unlockForm) unlockForm.classList.toggle('hidden', !data.initialized || isUnlocked)
  if (lockBtn) lockBtn.classList.toggle('hidden', !isUnlocked)
  if (rotateBtn) rotateBtn.classList.toggle('hidden', !isUnlocked)
  if (upgradeWrapBtn) upgradeWrapBtn.classList.toggle('hidden', !isUnlocked || weakWraps <= 0)
  if (wrapHint) {
    wrapHint.classList.toggle('hidden', !data.initialized || weakWraps <= 0)
    wrapHint.textContent =
      weakWraps > 0
        ? `${weakWraps} passphrase ${weakWraps === 1 ? 'lock uses' : 'locks use'} older protection. Unlock with that passphrase or select "Strengthen Passphrase Lock" to update it.`
        : ''
  }

  if (lockStatus) {
    if (!data.initialized) {
      lockStatus.textContent = 'Set a main passphrase and a separate recovery passphrase to protect your vault.'
    } else if (isUnlocked) {
      const upgradeNote =
        weakWraps > 0
          ? ` ${weakWraps} other passphrase ${weakWraps === 1 ? 'lock can' : 'locks can'} be strengthened under Advanced technical options.`
          : ''
      lockStatus.textContent = `Unlocked with your ${data.unlockedVia?.label ?? 'passphrase'}.${upgradeNote}`
    } else {
      lockStatus.textContent = 'Locked on this device.'
    }
  }

  const pkBox = document.getElementById('vault-pubkey-box')
  if (pkBox) {
    pkBox.textContent = data.publicKey
      ? `Vault Key: ${data.publicKey.id} (${data.publicKey.suite})${data.locked ? ' · LOCKED' : ' · UNLOCKED'}`
      : 'Vault Key: Not set up yet'
  }

  const items = Array.isArray(data.items) ? data.items : []
  const privateScapes = items.filter((item) => item.kind === 'scape')
  const privateScapesEl = document.getElementById('private-scapes-list')
  if (privateScapesEl) {
    privateScapesEl.replaceChildren()
    if (!privateScapes.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No private or shared Scapes yet. Use Publish a Scape below and choose Private or Shared.'
      privateScapesEl.append(empty)
    } else {
      for (const item of privateScapes) {
        privateScapesEl.append(buildVaultScapeCard(item, { includeAdvanced: false }))
      }
    }
  }

  const el = document.getElementById('vault-items')
  if (!el) return
  el.replaceChildren()
  if (!items.length) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = 'No private items saved yet.'
    el.append(empty)
    return
  }
  for (const item of items) {
    if (item.kind === 'scape') {
      el.append(buildVaultScapeCard(item, { includeAdvanced: true }))
      continue
    }
    const div = document.createElement('div')
    div.className = 'item'
    const head = document.createElement('div')
    head.className = 'row between item-head'
    const title = document.createElement('div')
    title.className = 'item-title'
    title.textContent = item.label
    const noteBadge = document.createElement('span')
    noteBadge.className = 'status-pill'
    noteBadge.textContent = 'Note'
    head.append(title, noteBadge)
    const recipientCount = item.recipients.length
    const meta = document.createElement('div')
    meta.className = 'muted'
    meta.textContent = `${formatBytes(item.cipherBytes)} · Accessible by ${recipientCount} ${recipientCount === 1 ? 'person' : 'people'}`
    const row = document.createElement('div')
    row.className = 'row'
    const openBtn = document.createElement('button')
    openBtn.className = 'btn primary'
    openBtn.type = 'button'
    openBtn.textContent = 'Open Note'
    openBtn.addEventListener('click', async () => {
      try {
        const res = await api('/api/vault/open', { method: 'POST', body: JSON.stringify({ itemId: item.id }) })
        const pre = document.getElementById('vault-opened')
        if (pre) {
          pre.textContent = res.plaintextText
          pre.classList.remove('hidden')
        }
      } catch (err) {
        showToast(err.message)
      }
    })
    const syncBtn = document.createElement('button')
    syncBtn.className = 'btn accent'
    syncBtn.type = 'button'
    syncBtn.textContent = 'Back Up to Home Server'
    syncBtn.addEventListener('click', async () => {
      try {
        await api('/api/vault/sync-node', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, nodeUrl: defaultNodeUrl }),
        })
        showToast(`Saved locked backup copy on ${defaultNodeUrl}.`)
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    row.append(openBtn, syncBtn)

    const advanced = document.createElement('details')
    advanced.className = 'advanced-drawer item-advanced'
    const advSummary = document.createElement('summary')
    advSummary.textContent = 'Advanced sharing & technical details'
    const advBody = document.createElement('div')
    advBody.className = 'advanced-body stack'
    const techLine = document.createElement('div')
    techLine.className = 'muted mono'
    techLine.textContent = `Ciphertext: ${item.ciphertextId} · Envelope: ${item.envelopeId}`
    const advRow = document.createElement('div')
    advRow.className = 'row'
    const rewrapBtn = document.createElement('button')
    rewrapBtn.className = 'btn'
    rewrapBtn.type = 'button'
    rewrapBtn.textContent = 'Share with Checked Friends'
    rewrapBtn.addEventListener('click', async () => {
      try {
        const checked = [...document.querySelectorAll('#vault-recipients-list input[name="recipientPerson"]:checked')]
          .map((input) => input.value)
          .filter(Boolean)
        await api('/api/vault/rewrap', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, recipientPersons: checked }),
        })
        showToast(`Updated sharing access (${checked.length} friend(s) selected).`)
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    const rekeyBtn = document.createElement('button')
    rekeyBtn.className = 'btn warn'
    rekeyBtn.type = 'button'
    rekeyBtn.textContent = 'Lock with New Key for Checked Friends Only'
    rekeyBtn.addEventListener('click', async () => {
      try {
        const checked = [...document.querySelectorAll('#vault-recipients-list input[name="recipientPerson"]:checked')]
          .map((input) => input.value)
          .filter(Boolean)
        const res = await api('/api/vault/rekey', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, recipientPersons: checked }),
        })
        showToast(res.note ?? 'Locked item with a fresh key for the selected friends only.')
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    advRow.append(rewrapBtn, rekeyBtn)
    advBody.append(techLine, advRow)
    advanced.append(advSummary, advBody)

    div.append(head, meta, row, advanced)
    el.append(div)
  }
}

document.getElementById('vault-setup-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  try {
    const res = await api('/api/vault/setup', {
      method: 'POST',
      body: JSON.stringify({
        primarySecret: String(fd.get('primarySecret') ?? ''),
        recoverySecret: String(fd.get('recoverySecret') ?? ''),
      }),
    })
    vaultSessionToken = res.sessionToken ?? ''
    form.reset()
    showToast('Your Backup Vault is set up and protected by two passphrases.')
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('vault-unlock-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  try {
    const res = await api('/api/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ secret: String(fd.get('secret') ?? '') }),
    })
    vaultSessionToken = res.sessionToken ?? ''
    form.reset()
    showToast(`Vault unlocked with your ${res.unlockedVia?.label ?? 'passphrase'}.`)
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('vault-lock-btn')?.addEventListener('click', async () => {
  try {
    await api('/api/vault/lock', { method: 'POST', body: JSON.stringify({}) })
    vaultSessionToken = ''
    const pre = document.getElementById('vault-opened')
    if (pre) {
      pre.textContent = ''
      pre.classList.add('hidden')
    }
    showToast('Backup Vault locked on this device.')
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('vault-upgrade-wrap-btn')?.addEventListener('click', async () => {
  const currentSecret = window.prompt(
    'Enter the passphrase whose lock you want to strengthen (for example, your recovery passphrase):',
  )
  if (!currentSecret) return
  try {
    const res = await api('/api/vault/upgrade-wrap', { method: 'POST', body: JSON.stringify({ currentSecret }) })
    showToast(
      res.upgraded > 0
        ? `Strengthened ${res.upgraded} passphrase ${res.upgraded === 1 ? 'lock' : 'locks'}.`
        : 'That passphrase lock is already up to date.',
    )
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('vault-rotate-key-btn')?.addEventListener('click', async () => {
  const currentSecret = window.prompt('Enter your current vault passphrase to confirm rotating the encryption key:')
  if (!currentSecret) return
  try {
    const res = await api('/api/vault/rotate-key', { method: 'POST', body: JSON.stringify({ currentSecret }) })
    showToast(res.note ?? `Updated vault encryption key to ${res.publicKey?.id}.`)
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('config-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const fd = new FormData(e.currentTarget)
  try {
    await api('/api/identity/config', {
      method: 'POST',
      body: JSON.stringify({
        displayName: String(fd.get('displayName') ?? ''),
        primaryKeyPath: String(fd.get('primaryKeyPath') ?? ''),
        defaultNode: String(fd.get('defaultNode') ?? ''),
      }),
    })
    showToast('Saved your settings on this device.')
    await refreshIdentity()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('pq-key-config-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const fd = new FormData(e.currentTarget)
  try {
    await api('/api/identity/config', {
      method: 'POST',
      body: JSON.stringify({
        pqKeyPath: String(fd.get('pqKeyPath') ?? '').trim(),
      }),
    })
    showToast('Saved your post-quantum key path on this device.')
    await refreshIdentity()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('register-node-btn')?.addEventListener('click', async () => {
  const form = document.getElementById('config-form')
  const nodeUrl = form?.elements.defaultNode.value || defaultNodeUrl
  try {
    await api('/api/identity/register-node', { method: 'POST', body: JSON.stringify({ nodeUrl }) })
    showToast(`Connected your identity to ${nodeUrl}.`)
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('import-keylog-file')?.addEventListener('change', async (e) => {
  const file = e.currentTarget.files?.[0]
  const form = document.getElementById('import-identity-form')
  if (!file || !form) return
  form.elements.logJson.value = await file.text()
})

async function openOfflineReceiptQr(kind, bytesBase64, signer, subtitle) {
  try {
    const encoded = await api('/api/contacts/encode-receipt-uri', {
      method: 'POST',
      body: JSON.stringify({ kind, bytesBase64, signer }),
    })
    currentReceiptQrUri = encoded.uri
    const modal = document.getElementById('receipt-qr-modal')
    const subEl = document.getElementById('receipt-qr-subtitle')
    const svgBox = document.getElementById('receipt-qr-svg')
    const uriBox = document.getElementById('receipt-qr-uri')
    if (subEl) subEl.textContent = `${subtitle} · works 100% offline`
    if (svgBox && window.XpQr) {
      svgBox.replaceChildren(window.XpQr.renderQrSvg(encoded.uri, { label: subtitle }))
    }
    if (uriBox) uriBox.textContent = encoded.uri
    if (modal) modal.classList.remove('hidden')
  } catch (err) {
    showToast(err.message)
  }
}

document.getElementById('copy-receipt-qr-btn')?.addEventListener('click', async () => {
  if (!currentReceiptQrUri) return
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(currentReceiptQrUri)
    showToast('Copied offline proof code to clipboard.')
  } else {
    showToast('Offline proof code ready.')
  }
})

document.getElementById('close-receipt-qr-btn')?.addEventListener('click', () => {
  document.getElementById('receipt-qr-modal')?.classList.add('hidden')
})

document.getElementById('show-meet-qr-btn')?.addEventListener('click', async () => {
  try {
    const form = document.getElementById('config-form')
    const nodeOverride = String(form?.elements.defaultNode.value ?? '').trim()
    const query = nodeOverride ? `?nodeUrl=${encodeURIComponent(nodeOverride)}` : ''
    const data = await api(`/api/identity/meet-uri${query}`)
    currentMeetUri = data.uri
    const panel = document.getElementById('meet-qr-panel')
    const svgBox = document.getElementById('meet-qr-svg')
    const metaEl = document.getElementById('meet-qr-meta')
    const uriBox = document.getElementById('meet-qr-uri')
    if (svgBox && window.XpQr) {
      svgBox.replaceChildren(window.XpQr.renderQrSvg(data.uri, { label: 'Your XP Scapes Meet QR code' }))
    }
    if (metaEl) {
      const shareLabel = data.vaultKeyId ? 'Private sharing ready' : 'Set up Backup Vault to enable private sharing'
      metaEl.textContent = `Home Server: ${data.nodeOrigin} · Safety code: ${data.pinHash.slice(0, 14)}... · ${shareLabel}`
    }
    if (uriBox) uriBox.textContent = data.uri
    if (panel) panel.classList.remove('hidden')
    showToast('Your Meet QR code is ready to scan.')
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('copy-meet-uri-btn')?.addEventListener('click', async () => {
  if (!currentMeetUri) return
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(currentMeetUri)
    showToast('Copied your invite link to clipboard.')
  } else {
    showToast('Invite link ready.')
  }
})

document.getElementById('hide-meet-qr-btn')?.addEventListener('click', () => {
  document.getElementById('meet-qr-panel')?.classList.add('hidden')
})

function closeMeetConfirmModal() {
  pendingMeetImport = null
  document.getElementById('meet-confirm-modal')?.classList.add('hidden')
}

document.getElementById('meet-confirm-cancel-btn')?.addEventListener('click', () => {
  closeMeetConfirmModal()
  showToast('Cancelled — nothing was sent or fetched.')
})

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  const meetModal = document.getElementById('meet-confirm-modal')
  if (meetModal && !meetModal.classList.contains('hidden')) closeMeetConfirmModal()
  const qrModal = document.getElementById('receipt-qr-modal')
  if (qrModal && !qrModal.classList.contains('hidden')) qrModal.classList.add('hidden')
})

document.getElementById('meet-confirm-accept-btn')?.addEventListener('click', async () => {
  if (!pendingMeetImport) return
  const { uri, form, preview } = pendingMeetImport
  const nameInput = document.getElementById('meet-confirm-name')
  const displayName = preview.kind === 'meet' ? String(nameInput?.value ?? '').trim() || undefined : undefined
  try {
    const imported = await api('/api/contacts/import-meet-uri', {
      method: 'POST',
      body: JSON.stringify({ uri, displayName, confirmed: true }),
    })
    closeMeetConfirmModal()
    form?.reset()
    showToast(
      imported.kind === 'meet'
        ? `Verified and added ${imported.contact.displayName} to your friends.`
        : `Verified and saved offline ${imported.kind} proof.`,
    )
    await refreshContacts()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('import-meet-uri-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const uri = String(new FormData(form).get('uri') ?? '').trim()
  if (!uri) {
    showToast('Paste a friend invite link or offline proof code first.')
    return
  }
  try {
    const preview = await api('/api/contacts/inspect-meet-uri', {
      method: 'POST',
      body: JSON.stringify({ uri }),
    })
    pendingMeetImport = { uri, form, preview }
    const modal = document.getElementById('meet-confirm-modal')
    const titleEl = document.getElementById('meet-confirm-title')
    const warnEl = document.getElementById('meet-confirm-warning')
    const detailsEl = document.getElementById('meet-confirm-details')
    const nameWrap = document.getElementById('meet-confirm-name-wrap')
    const nameInput = document.getElementById('meet-confirm-name')
    const acceptBtn = document.getElementById('meet-confirm-accept-btn')

    if (titleEl) {
      titleEl.textContent = preview.kind === 'meet' ? 'Confirm Friend Invite' : `Confirm Offline ${preview.kind} Proof`
    }
    if (warnEl) warnEl.textContent = preview.warning
    if (detailsEl) {
      detailsEl.replaceChildren()
      const rows = [
        ['Type', preview.kind === 'meet' ? 'Friend Invite Link' : `Offline Proof (${preview.kind})`],
        ['Person ID', preview.person || '—'],
        ['Home Server', preview.nodeOrigin ?? 'None (100% offline)'],
        ['Name', preview.displayName ?? '—'],
        ['Safety Code', preview.pinHash ?? '—'],
      ]
      for (const [k, v] of rows) {
        const dt = document.createElement('dt')
        dt.textContent = k
        const dd = document.createElement('dd')
        dd.textContent = v
        detailsEl.append(dt, dd)
      }
    }
    if (nameWrap) nameWrap.classList.toggle('hidden', preview.kind !== 'meet')
    if (nameInput) nameInput.value = preview.displayName ?? ''
    if (acceptBtn) {
      acceptBtn.textContent = preview.kind === 'meet' ? 'Confirm & Add Friend' : 'Confirm & Save Proof'
    }
    if (modal) modal.classList.remove('hidden')
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('export-card-btn')?.addEventListener('click', async () => {
  try {
    const card = await api('/api/identity/card/sign', { method: 'POST', body: JSON.stringify({}) })
    const json = JSON.stringify(card, null, 2)
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(json)
      showToast('Copied your signed Identity & Vault Card to clipboard.')
    } else {
      showToast(`Signed identity card ready for ${card.person ?? 'uninitialized'}.`)
    }
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('import-identity-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  const rawText = String(fd.get('logJson') ?? '').trim()
  if (!rawText) {
    showToast('Choose or paste a keylog.json file first.')
    return
  }
  try {
    const parsed = JSON.parse(rawText)
    const log = Array.isArray(parsed) ? parsed : parsed?.log
    const configForm = document.getElementById('config-form')
    const pqForm = document.getElementById('pq-key-config-form')
    await api('/api/identity/import', {
      method: 'POST',
      body: JSON.stringify({
        log,
        displayName: configForm?.elements.displayName.value || undefined,
        primaryKeyPath: configForm?.elements.primaryKeyPath.value || undefined,
        pqKeyPath: pqForm?.elements.pqKeyPath.value.trim() || undefined,
        defaultNode: configForm?.elements.defaultNode.value || undefined,
      }),
    })
    form.reset()
    showToast('Identity verified and saved on this device.')
    await refreshIdentity()
  } catch (err) {
    showToast(err.message)
  }
})

function releaseActions(parent, latest, meta, options = {}) {
  const { id, manifest, sequence, project, branch, scapeUrl, proofUrl, trustUrl } = latest
  const request = { expected: { id, manifest, sequence, project, branch }, scapeUrl, proofUrl, trustUrl }
  const actionRow = document.createElement('div')
  actionRow.className = 'row'
  if (!options.hidePlay && scapeUrl && proofUrl && trustUrl) {
    actionRow.append(
      createPlayButton({
        title: latest.title ?? latest.project,
        ...request,
      }),
    )
  }
  const button = document.createElement('button')
  button.className = options.hidePlay ? 'btn btn-sm' : 'btn accent'
  button.type = 'button'
  button.textContent = 'Check signatures'
  actionRow.append(button)
  const panel = document.createElement('div')
  panel.className = 'owner-review'
  panel.setAttribute('role', 'status')
  if (options.hidePlay) {
    parent.append(actionRow, panel)
  } else {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = 'The server sees which release you check. Local records stay on this device.'
    parent.append(note, actionRow, panel)
  }

  function line(text, style = '') {
    const p = document.createElement('p')
    p.className = style
    p.textContent = text
    panel.append(p)
  }
  function action(label, run) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'btn accent'
    btn.textContent = label
    btn.addEventListener('click', run)
    panel.append(btn)
  }
  function warnings(result) {
    if (result.logsLeftOut?.length) {
      line(
        'The node left out some key histories to keep the reply small. Ask these people for any histories you still need.',
        'pill-warn',
      )
      const details = document.createElement('details')
      const summary = document.createElement('summary')
      summary.textContent = 'People whose key histories were left out (' + result.logsLeftOut.length + ')'
      details.append(summary)
      for (const person of result.logsLeftOut) {
        const personId = document.createElement('p')
        personId.textContent = person
        details.append(personId)
      }
      panel.append(details)
    }
    if (result.changesIgnored || result.logsIgnored)
      line(
        'Skipped ' +
          (result.changesIgnored ?? 0) +
          ' ownership records and ' +
          (result.logsIgnored ?? 0) +
          ' key histories. Check any missing records with the owners.',
        'pill-warn',
      )
    for (const fork of result.forked ?? []) line(fork.reason, 'pill-warn')
    for (const fork of result.nodeForks ?? [])
      line(
        'The node reports a different key history for ' +
          fork.person +
          ' at entry ' +
          fork.at +
          '. Check with this person.',
        'pill-warn',
      )
    for (const warning of result.warnings ?? []) line(warning, 'pill-warn')
    for (const item of result.need ?? []) {
      const message =
        item.kind === 'keylog'
          ? 'key history for ' + item.person + (item.after ? ' after ' + item.after : '')
          : item.kind === 'record'
            ? 'record ' + item.id
            : 'change of owners for version ' + item.version
      line('Ask the owners for the missing ' + message + '.', 'pill-warn')
    }
  }
  function decision(item) {
    line('Record ' + item.id)
    if (item.sources?.length) line('Offered by ' + item.sources.join(', '))
    if (item.kind === 'change') {
      line(
        'Version ' +
          item.version +
          ' starts at release ' +
          item.cut.from +
          '. It requires ' +
          item.threshold +
          ' of ' +
          item.owners.length +
          ' owners to sign.',
      )
      line('Policy ' + item.policy)
      if (item.cut.effectiveAfter) line('Last release under the earlier rules ' + item.cut.effectiveAfter)
      for (const person of item.owners) line('Owner ' + person)
      if (item.headSigners) {
        line('Head signers: ' + item.headSigners.threshold + ' of ' + item.headSigners.owners.length)
        for (const person of item.headSigners.owners) line('Head signer ' + person)
      }
      for (const carried of item.carryDelegations ?? []) {
        line('Carries grant ' + carried.project + ' ' + carried.branch + ' (' + carried.tip + ')')
      }
    } else {
      if (item.keep) line('Keep ' + item.keep)
      for (const dropped of item.drop) line('Set aside ' + dropped)
    }
    for (const person of item.approvedBy) line('Approved by ' + person)
  }
  async function resetCheckpoint(first, preview) {
    if (
      preview &&
      !window.confirm(
        'Move this checkpoint back from release #' +
          preview.from.sequence +
          (preview.to ? ' to release #' + preview.to.sequence : ' to no accepted release') +
          '? Vault will keep a private copy of the old checkpoint.',
      )
    )
      return
    button.disabled = true
    panel.replaceChildren()
    line('Checking the checkpoint against the ownership records…')
    try {
      const result = await api('/api/scapes/reset', {
        method: 'POST',
        body: JSON.stringify({
          ...request,
          first,
          ...(preview ? { confirm: true, review: preview.review } : {}),
        }),
      })
      panel.replaceChildren()
      warnings(result)
      if (result.applied) {
        meta.textContent = 'Release #' + sequence + ' · Check again'
        line(
          result.to
            ? 'Checkpoint restored to release #' + result.to.sequence + '.'
            : 'This branch now has no accepted release.',
        )
        line('Vault kept a private copy of your old checkpoint. Check the signatures again before accepting a release.')
        await refreshCheckpoints().catch(() => showToast('Reload to refresh the saved Scapes list.'))
        return
      }
      line('Branch ' + result.branch + ' in ' + result.project)
      line('First policy ' + result.first)
      line('Current release #' + result.from.sequence + ' · ' + result.from.id)
      line('Current policy ' + result.from.policy)
      if (result.to) {
        line('Return to release #' + result.to.sequence + ' · ' + result.to.id)
        line('Earlier policy ' + result.to.policy)
        line('Earlier package ' + result.to.manifest)
      } else line('The ownership change starts at release #0. This branch will have no accepted release.')
      line(
        'Releases #' +
          (result.to ? result.to.sequence + 1 : 0) +
          ' through #' +
          result.from.sequence +
          ' will lose their accepted status here and in the command-line client. Your choices and key histories stay in place.',
        'pill-warn',
      )
      line(
        'Check these IDs with the owners first. Keep any earlier trust files private and download a new one after accepting a release.',
      )
      action('Confirm checkpoint reset', () => resetCheckpoint(result.first, result))
      action('Cancel', () => panel.replaceChildren())
    } catch (error) {
      panel.replaceChildren()
      line(error.message, 'pill-warn')
    } finally {
      button.disabled = false
    }
  }
  async function check(first, accept = false, choice) {
    button.disabled = true
    panel.replaceChildren()
    line(choice ? 'Checking your choice…' : 'Checking the package and signed records…')
    try {
      if (choice) {
        const saved = await api('/api/scapes/follow', {
          method: 'POST',
          body: JSON.stringify({ ...request, first, choice }),
        })
        panel.replaceChildren()
        warnings(saved)
        line('Choice saved on this device. Check the signatures again before saving a release.')
        return
      }
      const result = await api('/api/scapes/verify-remote', {
        method: 'POST',
        body: JSON.stringify({ ...request, first, accept }),
      })
      panel.replaceChildren()
      meta.textContent =
        'Release #' +
        sequence +
        (result.accepted ? ' · Checkpoint saved' : ' · Signatures verified against these records')
      line('Release ID ' + result.releaseId)
      line('First policy ' + result.first)
      for (const person of result.firstOwners) line('Original owner ' + person)
      for (const change of result.changes) decision(change)
      line('Signing policy · Version ' + (result.policyVersion ?? 1) + ' · ' + result.policy)
      line('This release requires ' + result.threshold + ' of ' + result.owners.length + ' owners to sign.')
      if (result.commit) line('Git commit ' + result.commit.id)
      if (result.sourceTree) line('Source tree (named by the owners, not checked here): ' + result.sourceTree)
      if (result.resolves?.length) line('Resolves ' + result.resolves.join(' and '))
      warnings(result)
      if (result.accepted) {
        line('The trust file includes key histories, your choices and your checkpoint. Keep it private.')
        action('Download trust file', () => {
          const url = URL.createObjectURL(
            new Blob([JSON.stringify(result.portableTrust)], { type: 'application/json' }),
          )
          const link = document.createElement('a')
          link.download = 'trust.json'
          link.href = url
          link.click()
          setTimeout(() => URL.revokeObjectURL(url), 30000)
        })
        await refreshCheckpoints().catch(() => showToast('Saved. Reload to refresh the saved Scapes list.'))
      } else {
        line(
          'Before saving, confirm the full first policy ID with the owners through another channel. This saves a checkpoint and updates the key histories of existing contacts.',
        )
        action('Accept this release', () => check(result.first, true))
      }
    } catch (error) {
      panel.replaceChildren()
      meta.textContent = 'Release #' + sequence + ' · Check failed'
      line(error.message, 'pill-warn')
      const review = error.review
      if (!review) return
      warnings(review)
      if (review.status === 'conflict') {
        line('First policy ' + review.first)
        line(
          'Confirm the first policy and the record ID with the owners. Your choice applies to this branch in Vault and the command-line client. It leaves the checkpoint unchanged.',
        )
        for (const [index, item] of review.rivals.entries()) {
          decision(item)
          action('Follow record ' + (index + 1), () => check(review.first, false, item.id))
        }
      } else if (Object.hasOwn(review, 'reset')) {
        line(review.reset ? 'Last common release ' + review.reset.id : 'The change starts at the first release.')
        line('Confirm the history with the owners. The node can see which earlier proof you check.')
        action('Review checkpoint reset', () => resetCheckpoint(review.first))
      }
    } finally {
      button.disabled = false
    }
  }
  button.addEventListener('click', () => check())
}

async function loadCatalogFromNode(rawNodeUrl) {
  const nodeUrl = String(rawNodeUrl ?? '').replace(/\/+$/, '')
  if (!nodeUrl) {
    showToast('Enter a Home Server address first.')
    return
  }
  const catalogForm = document.getElementById('catalog-form')
  if (catalogForm?.elements?.nodeUrl) {
    catalogForm.elements.nodeUrl.value = nodeUrl
  }
  const serverLabel = friendlyServerName(nodeUrl)
  try {
    const data = await api('/api/scapes/catalog', { method: 'POST', body: JSON.stringify({ nodeUrl }) })
    const el = document.getElementById('catalog-list')
    if (!el) return
    el.replaceChildren()
    const repos = data.repos ?? []
    const creativeRepos = repos.filter((repo) => !isSystemRelease(repo))
    const systemRepos = repos.filter((repo) => isSystemRelease(repo))

    if (!creativeRepos.length) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = `No Scapes on ${serverLabel} yet — publish your first Scape to share it here.`
      el.append(empty)
    } else {
      for (const repo of creativeRepos) {
        const div = document.createElement('div')
        div.className = 'item'
        const title = document.createElement('div')
        title.className = 'item-title'
        title.textContent = repo.latest ? `${repo.latest.title} (${repo.name})` : repo.name
        const meta = document.createElement('div')
        meta.className = 'muted'
        meta.textContent = repo.latest
          ? `Version #${repo.latest.sequence}${repo.latest.expressionCount === undefined ? '' : ' · ' + repo.latest.expressionCount + ' shared words'}`
          : 'No published version yet'
        div.append(title, meta)
        if (repo.latest && !repo.latest.trustUrl) {
          meta.textContent += ' · Missing link to owner records.'
        }
        if (repo.latest?.trustUrl) releaseActions(div, repo.latest, meta)
        el.append(div)
      }
    }

    if (systemRepos.length) {
      const drawer = document.createElement('details')
      drawer.className = 'system-releases-drawer'
      const summary = document.createElement('summary')
      summary.textContent = `System & protocol releases (${systemRepos.length})`
      const list = document.createElement('div')
      list.className = 'list'
      for (const repo of systemRepos) {
        const div = document.createElement('div')
        div.className = 'item system-item'
        const head = document.createElement('div')
        head.className = 'row between'
        const title = document.createElement('div')
        title.className = 'item-title'
        title.textContent = systemReleaseLabel(repo)
        const badge = document.createElement('span')
        badge.className = 'status-pill'
        badge.textContent = 'Official XP Scapes'
        head.append(title, badge)
        const meta = document.createElement('div')
        meta.className = 'muted'
        meta.textContent = repo.latest ? `Release #${repo.latest.sequence}` : 'No release yet'
        div.append(head, meta)
        if (repo.latest?.trustUrl) releaseActions(div, repo.latest, meta, { hidePlay: true })
        list.append(div)
      }
      drawer.append(summary, list)
      el.append(drawer)
    }
  } catch (err) {
    showToast(err.message)
  }
}

document.getElementById('catalog-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const nodeUrl = String(new FormData(e.currentTarget).get('nodeUrl') ?? '').replace(/\/+$/, '')
  await loadCatalogFromNode(nodeUrl)
})

document.getElementById('fetch-contact-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  try {
    await api('/api/contacts/fetch-node', {
      method: 'POST',
      body: JSON.stringify({
        nodeUrl: String(fd.get('nodeUrl') ?? ''),
        person: String(fd.get('person') ?? ''),
        displayName: String(fd.get('displayName') ?? ''),
      }),
    })
    form.reset()
    showToast('Friend verified and added to your list.')
    await refreshContacts()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('import-card-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  const raw = String(fd.get('cardJson') ?? '').trim()
  if (!raw) {
    showToast('Paste an Identity & Vault Card JSON first.')
    return
  }
  try {
    const card = JSON.parse(raw)
    const displayName = String(fd.get('displayName') ?? '').trim() || undefined
    await api('/api/contacts/import-card', {
      method: 'POST',
      body: JSON.stringify({ card, displayName }),
    })
    form.reset()
    showToast('Verified friend identity and private sharing key imported.')
    await refreshContacts()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('import-receipt-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const raw = String(new FormData(form).get('receiptJson') ?? '').trim()
  if (!raw) {
    showToast('Paste a signed meeting, introduction, or removal proof first.')
    return
  }
  try {
    const parsed = JSON.parse(raw)
    const kind = parsed?.kind
    const route =
      kind === 'discovery'
        ? '/api/contacts/discovery/import'
        : kind === 'withdraw'
          ? '/api/contacts/withdraw/import'
          : '/api/contacts/met/import'
    await api(route, {
      method: 'POST',
      body: JSON.stringify({ bytesBase64: parsed.bytesBase64, signer: parsed.signer }),
    })
    form.reset()
    showToast(`Verified and saved friend's ${kind ?? 'meeting'} proof.`)
    await refreshContacts()
  } catch (err) {
    showToast(err.message)
  }
})

function selectedExcludePersons() {
  return [...document.querySelectorAll('#discovery-exclude-list input[name="excludePerson"]:checked')]
    .map((input) => input.value)
    .filter(Boolean)
}

document.getElementById('discovery-preview-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const peer = String(new FormData(e.currentTarget).get('peer') ?? '')
  const exclude = selectedExcludePersons()
  try {
    const preview = await api('/api/contacts/discovery/preview', {
      method: 'POST',
      body: JSON.stringify({ peer, exclude }),
    })
    const box = document.getElementById('discovery-preview-box')
    if (box) {
      const names = preview.reachablePeople.map((p) => p.displayName).join(', ') || 'None yet'
      box.textContent = `${preview.explanation}\n\nPeople who could find you through this friend: ${names}`
    }
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('issue-discovery-btn')?.addEventListener('click', async () => {
  const form = document.getElementById('discovery-preview-form')
  const peer = form?.elements.peer.value ?? ''
  const exclude = selectedExcludePersons()
  try {
    await api('/api/contacts/discovery', { method: 'POST', body: JSON.stringify({ peer, exclude }) })
    showToast('Saved mutual introduction permission. Copy or show the QR proof to share with your friend.')
    await refreshContacts()
  } catch (err) {
    showToast(err.message)
  }
})

const pullVenuesButton = document.getElementById('pull-venues-btn')
const nextVenuesButton = document.getElementById('pull-next-venues-btn')
const inboxNode = document.getElementById('pull-inbox-form')?.elements.nodeUrl
const selectedInboxNode = () => String(inboxNode?.value || defaultNodeUrl).trim()
let venuePage
function setVenuePage(nodeUrl, cursor) {
  venuePage = cursor ? { nodeUrl, cursor } : undefined
  nextVenuesButton?.classList.toggle('hidden', !venuePage)
}
inboxNode?.addEventListener('input', () => setVenuePage())
async function pullVenues(more) {
  const nodeUrl = selectedInboxNode()
  if (more && venuePage?.nodeUrl !== nodeUrl) {
    setVenuePage()
    return
  }
  const cursor = more ? venuePage.cursor : undefined
  if (!more) setVenuePage()
  if (pullVenuesButton) pullVenuesButton.disabled = true
  if (nextVenuesButton) nextVenuesButton.disabled = true
  try {
    const res = await api('/api/inbox/venues/pull-node', { method: 'POST', body: JSON.stringify({ nodeUrl, cursor }) })
    if (selectedInboxNode() === nodeUrl) setVenuePage(nodeUrl, res.nextCursor)
    showToast(`Checked ${res.verified} curated collection(s) on this device (${res.skipped} skipped).`)
    await refreshInbox()
  } catch (err) {
    showToast(err.message)
  } finally {
    if (pullVenuesButton) pullVenuesButton.disabled = false
    if (nextVenuesButton) nextVenuesButton.disabled = false
  }
}
pullVenuesButton?.addEventListener('click', () => pullVenues(false))
nextVenuesButton?.addEventListener('click', () => pullVenues(true))

document.getElementById('pull-inbox-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const nodeUrl = String(new FormData(e.currentTarget).get('nodeUrl') ?? '')
  try {
    const res = await api('/api/inbox/pull-node', { method: 'POST', body: JSON.stringify({ nodeUrl }) })
    showToast(`Added ${res.added} new update(s) to your Inbox.`)
    await refreshInbox()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('load-expressions-btn')?.addEventListener('click', async () => {
  const form = document.getElementById('catalog-form')
  const nodeUrl = String(form?.elements.nodeUrl.value || defaultNodeUrl).replace(/\/+$/, '')
  try {
    const data = await api('/api/scapes/expressions', { method: 'POST', body: JSON.stringify({ nodeUrl }) })
    const el = document.getElementById('expressions-list')
    if (!el) return
    el.replaceChildren()
    const expressions = data.expressions ?? []
    if (!expressions.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No shared words found on this Home Server yet.'
      el.append(empty)
    } else {
      for (const expr of expressions) {
        const div = document.createElement('div')
        div.className = 'item'
        const title = document.createElement('div')
        title.className = 'item-title'
        const primary = Array.isArray(expr.sources) ? expr.sources[0] : null
        title.textContent = primary
          ? `${primary.entry} (${primary.repo} · lang ${expr.language})`
          : `${expr.entry} (lang ${expr.language})`
        const meta = document.createElement('div')
        meta.className = 'muted'
        meta.textContent = `Shared word · …${String(expr.id ?? '').slice(-10)}`
        div.append(title, meta)
        el.append(div)
      }
    }
    showToast(`Loaded ${expressions.length} shared word(s) from ${nodeUrl}.`)
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('seal-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  const recipientPersons = fd.getAll('recipientPerson').map(String).filter(Boolean)
  try {
    await api('/api/vault/seal', {
      method: 'POST',
      body: JSON.stringify({
        label: String(fd.get('label') ?? ''),
        plaintextText: String(fd.get('plaintextText') ?? ''),
        ...(recipientPersons.length ? { recipientPersons } : {}),
      }),
    })
    form.reset()
    showToast(
      recipientPersons.length
        ? `Locked and saved locally for you and ${recipientPersons.length} friend(s).`
        : 'Locked and saved privately on this device.',
    )
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

function renderOfficialNetwork() {
  const badge = document.getElementById('official-network-badge')
  const listEl = document.getElementById('official-nodes-list')
  const msgEl = document.getElementById('official-network-message')
  const syncBtn = document.getElementById('sync-official-network-btn')

  if (syncBtn) {
    syncBtn.disabled = officialNetworkState.syncing
    syncBtn.textContent = officialNetworkState.syncing ? 'Refreshing…' : 'Refresh'
  }

  const verifiedOrigins = new Set(
    officialNetworkState.activeNodes.filter((n) => n.source === 'registry').map((n) => n.origin),
  )

  if (badge) {
    badge.classList.remove('is-ok', 'is-info', 'is-warn')
    if (officialNetworkState.syncing) {
      badge.textContent = 'Checking…'
    } else if (officialNetworkState.registryStatus === 'active') {
      const onlineCount = [...officialNetworkState.probesByOrigin.values()].filter(
        (p) => p.ok && p.nodeKeyVerified,
      ).length
      badge.textContent =
        onlineCount > 0
          ? `${onlineCount} online`
          : `${verifiedOrigins.size || officialNetworkState.officialNodes.length} verified`
    } else if (officialNetworkState.registryStatus === 'expired') {
      badge.classList.add('is-warn')
      badge.textContent = 'Refresh needed'
    } else {
      badge.textContent = 'Connecting'
    }
  }

  if (msgEl) {
    if (officialNetworkState.lastMessage) {
      msgEl.textContent = officialNetworkState.lastMessage
      msgEl.classList.remove('hidden')
    } else {
      msgEl.textContent = ''
      msgEl.classList.add('hidden')
    }
  }

  if (!listEl) return
  listEl.replaceChildren()
  const nodes = officialNetworkState.officialNodes
  if (!nodes.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = 'No Official Network servers loaded yet.'
    listEl.append(empty)
    return
  }

  for (const node of nodes) {
    const cleanOrigin = String(node.origin || '').replace(/\/+$/, '')
    const probe = officialNetworkState.probesByOrigin.get(cleanOrigin)
    const isVerifiedInRegistry = verifiedOrigins.has(cleanOrigin)
    const isOnlineVerified = Boolean(probe?.ok && probe?.nodeKeyVerified)
    const isHome = defaultNodeUrl.replace(/\/+$/, '') === cleanOrigin

    let hostText = cleanOrigin
    try {
      hostText = new URL(cleanOrigin).host
    } catch {
      // Keep raw string
    }

    const row = document.createElement('div')
    row.className = 'official-node-row'

    const info = document.createElement('div')
    info.className = 'official-node-info'

    const head = document.createElement('div')
    head.className = 'official-node-head'
    const dot = document.createElement('span')
    dot.className = 'status-dot'
    dot.setAttribute('aria-hidden', 'true')
    if (officialNetworkState.syncing) dot.classList.add('is-checking')
    else if (isOnlineVerified || isVerifiedInRegistry) dot.classList.add('is-online')
    else if (probe && !probe.ok) dot.classList.add('is-offline')
    else dot.classList.add('is-idle')

    const nameEl = document.createElement('span')
    nameEl.className = 'official-node-name'
    nameEl.textContent = node.name
    head.append(dot, nameEl)

    const meta = document.createElement('div')
    meta.className = 'official-node-meta'
    if (probe?.ok && typeof probe.latencyMs === 'number') {
      meta.textContent = `${hostText} · ${probe.latencyMs} ms`
    } else if (probe && !probe.ok) {
      meta.textContent = `${hostText} · Offline`
    } else {
      meta.textContent = hostText
    }

    info.append(head, meta)

    const actions = document.createElement('div')
    actions.className = 'official-node-actions'

    if (isHome) {
      const homeTag = document.createElement('span')
      homeTag.className = 'status-pill'
      homeTag.textContent = 'Home'
      actions.append(homeTag)
    } else {
      const useBtn = document.createElement('button')
      useBtn.type = 'button'
      useBtn.className = 'btn'
      useBtn.textContent = 'Set as home'
      useBtn.addEventListener('click', async () => {
        defaultNodeUrl = cleanOrigin
        const configForm = document.getElementById('config-form')
        if (configForm?.elements?.defaultNode) {
          configForm.elements.defaultNode.value = cleanOrigin
        }
        for (const selector of [
          '#publish-scape-form input[name="nodeUrl"]',
          '#catalog-form input[name="nodeUrl"]',
          '#pull-inbox-form input[name="nodeUrl"]',
          '#fetch-contact-form input[name="nodeUrl"]',
        ]) {
          const input = document.querySelector(selector)
          if (input) input.value = cleanOrigin
        }
        if (latestIdentityState?.initialized) {
          try {
            await api('/api/identity/config', {
              method: 'POST',
              body: JSON.stringify({ defaultNode: cleanOrigin }),
            })
            await refreshIdentity()
          } catch (err) {
            showToast(err.message)
            return
          }
        }
        showToast(`Home Server set to ${node.name}.`)
        renderOfficialNetwork()
      })
      actions.append(useBtn)
    }

    const browseBtn = document.createElement('button')
    browseBtn.type = 'button'
    browseBtn.className = 'btn'
    browseBtn.textContent = 'Browse'
    browseBtn.addEventListener('click', () => {
      void loadCatalogFromNode(cleanOrigin)
    })

    actions.append(browseBtn)
    row.append(info, actions)
    listEl.append(row)
  }
}

function applyNodesStatus(data) {
  officialNetworkState.officialNodes = Array.isArray(data.officialNodes) ? data.officialNodes : []
  officialNetworkState.activeNodes = Array.isArray(data.activeNodes) ? data.activeNodes : []
  officialNetworkState.registryStatus = data.registryStatus ?? 'none'

  const box = document.getElementById('nodes-status-box')
  if (box) {
    let regLine = 'No signed Node Registry imported yet (using personal servers).'
    if (data.registryStatus === 'active' && data.signedRegistry) {
      const deadline =
        data.registryEffectiveExpires ?? data.signedRegistry.effectiveExpires ?? data.signedRegistry.registry.expires
      regLine = `Signed Registry active (seq ${data.signedRegistry.releaseSequence}, usable until ${deadline})`
    } else if (data.registryStatus === 'expired') {
      const code = data.registryCode ? ` [${data.registryCode}]` : ''
      const ended = data.registryExpiry?.expiredAt ? ` (ended ${data.registryExpiry.expiredAt})` : ''
      regLine = `Signed Registry EXPIRED${code}${ended}: ${data.registryReason}`
    } else if (data.registryStatus === 'unverified') {
      const code = data.registryCode ? ` [${data.registryCode}]` : ''
      regLine = `Signed Registry unavailable${code}: ${data.registryReason}`
    }
    const policy = data.failoverPolicy ?? { fanoutK: 3, hedgeDelayMs: 300 }
    box.textContent = `${regLine} · Active pool: ${(data.activeNodes ?? []).length} server(s) · Hedged Parallel K=${policy.fanoutK} (${policy.hedgeDelayMs}ms hedge)`
  }
  const form = document.getElementById('personal-nodes-form')
  if (form) {
    form.elements.urls.value = (data.personalNodes ?? []).join('\n')
  }
  updateHeaderAndStatus()
  renderOfficialNetwork()
  renderPrivateSyncNodeChoices()
}

function renderPrivateSyncNodeChoices() {
  const container = document.getElementById('private-scape-sync-list')
  if (!container) return
  const prevChecked = new Set(
    [...container.querySelectorAll('input[name="syncNodeUrl"]:checked')].map((el) => el.value),
  )
  container.replaceChildren()
  const candidates = []
  const seen = new Set()
  const addCandidate = (origin, name) => {
    const clean = String(origin || '').replace(/\/+$/, '')
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    candidates.push({ origin: clean, name: name || friendlyServerName(clean) })
  }
  for (const node of officialNetworkState.officialNodes) {
    addCandidate(node.origin, node.name)
  }
  if (!candidates.length) {
    addCandidate('https://ulysses.xpscapes.net', 'Ulysses')
    addCandidate('https://odysseus.xpscapes.org', 'Odysseus')
  }
  addCandidate(defaultNodeUrl, friendlyServerName(defaultNodeUrl))

  for (const entry of candidates) {
    const label = document.createElement('label')
    label.className = 'row'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.name = 'syncNodeUrl'
    cb.value = entry.origin
    cb.checked = prevChecked.has(entry.origin)
    label.append(cb, document.createTextNode(` ${entry.name} (${entry.origin})`))
    container.append(label)
  }
}

async function syncOfficialNetwork({ silent = false } = {}) {
  if (officialNetworkState.syncing) return
  officialNetworkState.syncing = true
  updateHeaderAndStatus()
  renderOfficialNetwork()
  try {
    const res = await api('/api/nodes/official/sync', { method: 'POST', body: JSON.stringify({}) })
    officialNetworkState.probesByOrigin.clear()
    for (const probe of res.probes ?? []) {
      const clean = String(probe.origin || '').replace(/\/+$/, '')
      if (clean) officialNetworkState.probesByOrigin.set(clean, probe)
    }
    officialNetworkState.lastMessage = res.ok ? '' : (res.message ?? '')
    if (res.status) {
      applyNodesStatus(res.status)
    }
    if (!silent && res.message) {
      showToast(res.message)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    officialNetworkState.lastMessage = 'Could not reach the Official Network right now.'
    if (!silent) {
      showToast(`Official Network sync failed: ${msg}`)
    }
  } finally {
    officialNetworkState.syncing = false
    updateHeaderAndStatus()
    renderOfficialNetwork()
  }
}

async function refreshNodes() {
  const data = await api('/api/nodes')
  applyNodesStatus(data)
  if (
    !officialNetworkState.autoSyncAttempted &&
    data.registryStatus === 'none' &&
    Array.isArray(data.officialNodes) &&
    data.officialNodes.length > 0
  ) {
    officialNetworkState.autoSyncAttempted = true
    void syncOfficialNetwork({ silent: true })
  }
}

document.getElementById('header-network-pill')?.addEventListener('click', () => {
  void syncOfficialNetwork({ silent: false })
})

document.getElementById('sync-official-network-btn')?.addEventListener('click', () => {
  void syncOfficialNetwork({ silent: false })
})

document.getElementById('browse-official-catalog-btn')?.addEventListener('click', () => {
  let targetOrigin = DEFAULT_OFFICIAL_NODE_URL
  for (const node of officialNetworkState.officialNodes) {
    const clean = String(node.origin || '').replace(/\/+$/, '')
    const probe = officialNetworkState.probesByOrigin.get(clean)
    if (probe?.ok) {
      targetOrigin = clean
      break
    }
  }
  void loadCatalogFromNode(targetOrigin)
})

document.getElementById('personal-nodes-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const raw = String(new FormData(e.currentTarget).get('urls') ?? '')
  const urls = raw
    .split(/[\n,]/)
    .map((u) => u.trim())
    .filter(Boolean)
  try {
    await api('/api/nodes/personal', { method: 'POST', body: JSON.stringify({ urls }) })
    showToast(`Saved ${urls.length} server address(es).`)
    await refreshNodes()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('probe-nodes-btn')?.addEventListener('click', async () => {
  try {
    const data = await api('/api/nodes/probe', { method: 'POST', body: JSON.stringify({}) })
    const el = document.getElementById('nodes-probe-list')
    if (!el) return
    el.replaceChildren()
    for (const r of data.results ?? []) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = r.ok
        ? `[LIVE] ${r.origin} · ${r.latencyMs}ms · ${r.nodeKeyVerified ? 'Server key verified' : 'unpinned'}`
        : `[DOWN/REJECTED] ${r.origin} · ${r.error ?? 'unreachable'}`
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent = r.nodeKey ? `${r.source} · ${r.nodeKey}` : `${r.source}`
      div.append(title, meta)
      el.append(div)
    }
    showToast(`Checked ${(data.results ?? []).length} server(s).`)
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('failover-catalog-btn')?.addEventListener('click', async () => {
  try {
    const res = await api('/api/nodes/catalog', { method: 'POST', body: JSON.stringify({}) })
    const repos = res.catalog?.repos ?? []
    showToast(`Loaded ${repos.length} Scape(s) from ${res.nodeOrigin}.`)
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('check-repo-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const fd = new FormData(e.currentTarget)
  const repo = String(fd.get('repo') ?? '').trim()
  const branch = String(fd.get('branch') ?? '').trim()
  try {
    const res = await api('/api/nodes/check-repo', {
      method: 'POST',
      body: JSON.stringify({ repo, ...(branch ? { branch } : {}) }),
    })
    const el = document.getElementById('nodes-probe-list')
    if (el) {
      const div = document.createElement('div')
      div.className = 'item'
      div.textContent =
        res.result.status === 'equivocation'
          ? `CONFLICT WARNING on ${res.repo}: servers disagree at version ${res.result.conflicts.map((c) => c.sequence).join(', ')}!`
          : `Matches across ${res.observedCount}/${res.targetQuorum} server(s): latest version ${res.result.highestSequence ?? 'none'} (${res.result.latestId ?? '—'})`
      el.prepend(div)
    }
    showToast(
      res.result.status === 'equivocation'
        ? `Conflicting versions detected for ${res.repo}!`
        : `${res.repo} matches across ${res.observedCount} server(s).`,
    )
  } catch (err) {
    showToast(err.message)
  }
})

async function refreshPublishedScapes() {
  const el = document.getElementById('published-projects-list')
  if (!el) return
  try {
    const data = await api('/api/scapes/published')
    el.replaceChildren()
    const projects = data.projects ?? []
    if (!projects.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No Scapes published from this device yet.'
      el.append(empty)
      return
    }
    for (const p of projects) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = `${p.repo} (${p.branch})`
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent =
        typeof p.sequence === 'number'
          ? `Version #${p.sequence} · Home Server: ${p.nodeUrl}`
          : `Home Server: ${p.nodeUrl}`
      div.append(title, meta)
      if (p.scapeUrl && p.proofUrl && p.trustUrl) {
        const btnRow = document.createElement('div')
        btnRow.className = 'row'
        const expected =
          p.releaseId && p.manifest && typeof p.sequence === 'number' && p.project && p.releaseBranch
            ? {
                id: p.releaseId,
                manifest: p.manifest,
                sequence: p.sequence,
                project: p.project,
                branch: p.releaseBranch,
              }
            : undefined
        btnRow.append(
          createPlayButton({
            title: p.title ?? p.repo,
            scapeUrl: p.scapeUrl,
            proofUrl: p.proofUrl,
            trustUrl: p.trustUrl,
            ...(typeof p.policy?.id === 'string' ? { first: p.policy.id } : {}),
            ...(expected ? { expected } : {}),
          }),
        )
        div.append(btnRow)
      }
      el.append(div)
    }
  } catch {
    // Ignore when not initialized
  }
}

const publishForm = document.getElementById('publish-scape-form')
const packageInput = document.getElementById('publish-scape-file')
const pqPassphraseInput = document.getElementById('publish-pq-passphrase')
const objectFormatSelect = document.getElementById('publish-object-format')
const publishButton = publishForm?.querySelector('button[type="submit"]')
const fileReview = document.getElementById('publish-file-review')
const fileInventory = document.getElementById('publish-file-inventory')
const clearPackage = document.getElementById('clear-publish-file')
let reviewedFile

clearPackage?.addEventListener('click', () => {
  if (!packageInput) return
  packageInput.value = ''
  packageInput.dispatchEvent(new Event('change'))
})

packageInput?.addEventListener('change', async () => {
  const file = packageInput.files[0]
  reviewedFile = undefined
  if (fileInventory) {
    fileInventory.textContent = ''
    fileInventory.parentElement.open = false
    fileInventory.parentElement.classList.add('hidden')
  }
  document.getElementById('publish-result-box')?.classList.add('hidden')
  if (fileReview) fileReview.textContent = ''
  if (clearPackage) clearPackage.hidden = !file
  if (publishForm) publishForm.elements.folderPath.disabled = !!file
  if (pqPassphraseInput) {
    pqPassphraseInput.disabled = !!file
    if (file) pqPassphraseInput.value = ''
  }
  if (publishButton) publishButton.disabled = !!file
  if (!file) return
  packageInput.disabled = true
  if (clearPackage) clearPackage.disabled = true
  if (fileReview) fileReview.textContent = 'Checking the package on this device…'
  try {
    if (!file.size || file.size > 256 * 1024 * 1024) throw new Error('Choose a nonempty package up to 256 MiB.')
    const { manifest, files } = await api('/api/scapes/review-package', { method: 'POST', body: file })
    if (fileInventory) {
      fileInventory.textContent = files
        .map(({ path, size, role }) => path + ' · ' + role + ' · ' + size.toLocaleString() + ' B')
        .join('\n')
      fileInventory.parentElement.classList.remove('hidden')
    }
    if (fileReview) {
      fileReview.textContent = `Checked locally · ${files.length} ${files.length === 1 ? 'file' : 'files'} · ${file.size.toLocaleString()} bytes. Compare this ID with the package ID in Explorer before publishing.\n${manifest}`
    }
    reviewedFile = { file, manifest }
    if (publishButton) publishButton.disabled = false
  } catch (err) {
    if (fileReview) fileReview.textContent = 'Cannot publish this file. ' + err.message
  } finally {
    packageInput.disabled = false
    if (clearPackage) clearPackage.disabled = false
  }
})

publishForm?.addEventListener('submit', async (e) => {
  e.preventDefault()
  if (publishButton?.disabled) return
  const form = e.currentTarget
  const fd = new FormData(form)
  const repoName = String(fd.get('repoName') ?? '').trim()
  const nodeUrl = String(fd.get('nodeUrl') ?? '').trim()
  const folderPath = String(fd.get('folderPath') ?? '').trim()
  const pqKeyPassphrase = pqPassphraseInput?.value ?? ''
  const objectFormat = objectFormatSelect?.value ?? ''
  const file = packageInput?.files[0]
  const box = document.getElementById('publish-result-box')
  if (!!file === !!folderPath) return showToast('Choose one .scape file or one folder.')
  if (file && file !== reviewedFile?.file) return showToast('Choose the .scape file again to check its files.')
  const fields = [...form.elements].filter((field) => !field.disabled)
  for (const field of fields) field.disabled = true
  try {
    if (box) {
      box.classList.remove('hidden')
      box.textContent = 'Publishing your Scape… Touch your security key if prompted.'
    }
    const headers = {
      'X-XP-Manifest': reviewedFile?.manifest ?? '',
      'X-XP-Repo': repoName,
      'X-XP-Node': nodeUrl,
      ...(objectFormat === 'sha1' || objectFormat === 'sha256' ? { 'X-XP-Object-Format': objectFormat } : {}),
    }
    const jsonBody = {
      repoName,
      nodeUrl,
      folderPath,
      ...(pqKeyPassphrase.length > 0 ? { pqKeyPassphrase } : {}),
      ...(objectFormat === 'sha1' || objectFormat === 'sha256' ? { objectFormat } : {}),
    }
    const res = await api(
      '/api/scapes/publish',
      file ? { method: 'POST', body: file, headers } : { method: 'POST', body: JSON.stringify(jsonBody) },
    )
    if (box) box.textContent = `Published ${res.repo} (version #${res.sequence}) to ${nodeUrl}`
    showToast(`Published ${res.repo} (version #${res.sequence})!`)
    await Promise.all([refreshCheckpoints(), refreshPublishedScapes()])
  } catch (err) {
    if (box) box.textContent = `Publish failed: ${err.message}`
    showToast(err.message)
  } finally {
    if (pqPassphraseInput) pqPassphraseInput.value = ''
    for (const field of fields) field.disabled = false
  }
})

function setScapeVisibilityMode(mode) {
  scapeVisibilityMode = mode === 'private' || mode === 'shared' ? mode : 'public'
  const options = document.querySelectorAll('#scape-visibility-picker .visibility-option')
  for (const btn of options) {
    const active = btn.dataset.visibility === scapeVisibilityMode
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-checked', active ? 'true' : 'false')
  }
  const publicPanel = document.getElementById('publish-public-panel')
  const privatePanel = document.getElementById('publish-private-panel')
  const recipientsWrap = document.getElementById('private-scape-recipients-wrap')
  const modeNote = document.getElementById('private-scape-mode-note')
  const submitBtn = document.getElementById('seal-scape-submit-btn')
  const lockedNotice = document.getElementById('private-scape-locked-notice')

  if (publicPanel) publicPanel.classList.toggle('hidden', scapeVisibilityMode !== 'public')
  if (privatePanel) privatePanel.classList.toggle('hidden', scapeVisibilityMode === 'public')
  if (recipientsWrap) recipientsWrap.classList.toggle('hidden', scapeVisibilityMode !== 'shared')
  if (lockedNotice) lockedNotice.classList.toggle('hidden', scapeVisibilityMode === 'public' || latestVaultUnlocked)
  if (modeNote) {
    modeNote.textContent =
      scapeVisibilityMode === 'shared'
        ? 'Encrypted on this device for you and the friends you select below.'
        : 'Encrypted on this device before anything is saved. Only you can open it.'
  }
  if (submitBtn) {
    submitBtn.textContent = scapeVisibilityMode === 'shared' ? 'Encrypt & Share Scape' : 'Save Private Scape'
  }
}

for (const btn of document.querySelectorAll('#scape-visibility-picker .visibility-option')) {
  btn.addEventListener('click', () => {
    setScapeVisibilityMode(btn.dataset.visibility)
  })
}

function openPrivateScapeFlow(mode = 'private') {
  window.location.hash = 'scapes'
  activateTab('scapes')
  const drawer = document.getElementById('publish-scape-drawer')
  if (drawer) drawer.open = true
  setScapeVisibilityMode(mode)
  renderPrivateSyncNodeChoices()
  document.getElementById('private-scape-file')?.focus()
}

document.getElementById('scapes-new-private-btn')?.addEventListener('click', () => {
  openPrivateScapeFlow('private')
})

document.getElementById('vault-add-private-scape-btn')?.addEventListener('click', () => {
  openPrivateScapeFlow('private')
})

document.getElementById('private-scape-unlock-link')?.addEventListener('click', () => {
  window.location.hash = 'vault'
  activateTab('vault')
  const setupInput = document.querySelector('#vault-setup-form:not(.hidden) input[name="primarySecret"]')
  const unlockInput = document.querySelector('#vault-unlock-form:not(.hidden) input[name="secret"]')
  ;(setupInput ?? unlockInput)?.focus()
})

const sealScapeForm = document.getElementById('seal-scape-form')
const privateScapeFileInput = document.getElementById('private-scape-file')
const clearPrivateScapeFileBtn = document.getElementById('clear-private-scape-file')

clearPrivateScapeFileBtn?.addEventListener('click', () => {
  if (!privateScapeFileInput) return
  privateScapeFileInput.value = ''
  privateScapeFileInput.dispatchEvent(new Event('change'))
})

privateScapeFileInput?.addEventListener('change', () => {
  const file = privateScapeFileInput.files?.[0]
  if (clearPrivateScapeFileBtn) clearPrivateScapeFileBtn.hidden = !file
  if (sealScapeForm?.elements?.filePath) {
    sealScapeForm.elements.filePath.disabled = Boolean(file)
  }
})

sealScapeForm?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  const file = privateScapeFileInput?.files?.[0]
  const filePath = String(fd.get('filePath') ?? '').trim()
  const label = String(fd.get('label') ?? '').trim()
  const visibility = scapeVisibilityMode === 'shared' ? 'shared' : 'private'
  const recipientPersons =
    visibility === 'shared'
      ? [...document.querySelectorAll('#private-scape-recipients-list input[name="scapeRecipientPerson"]:checked')]
          .map((input) => input.value)
          .filter(Boolean)
      : []
  const syncNodeUrls = [...document.querySelectorAll('#private-scape-sync-list input[name="syncNodeUrl"]:checked')]
    .map((input) => input.value)
    .filter(Boolean)
  const resultBox = document.getElementById('private-scape-result-box')

  if (Boolean(file) === Boolean(filePath)) {
    showToast('Choose a .scape file or enter a local .scape file path.')
    return
  }
  if (visibility === 'shared' && recipientPersons.length === 0) {
    showToast('Select at least one friend to share this Scape with.')
    return
  }

  const fields = [...form.elements].filter((field) => !field.disabled)
  for (const field of fields) field.disabled = true
  let attemptedSeal = false
  try {
    if (resultBox) {
      resultBox.classList.remove('hidden')
      resultBox.textContent = 'Encrypting your Scape locally on this device…'
    }
    let scapeBase64
    if (file) {
      if (file.size <= 0 || file.size > 64 * 1024 * 1024) {
        throw new Error('Choose a nonempty .scape file up to 64 MiB.')
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      scapeBase64 = uint8ToBase64(bytes)
    }

    attemptedSeal = true
    const sealed = await api('/api/vault/seal-scape', {
      method: 'POST',
      body: JSON.stringify({
        ...(scapeBase64 ? { scapeBase64 } : { filePath }),
        ...(label ? { label } : {}),
        visibility,
        recipientPersons,
        syncNodeUrls,
      }),
    })

    const syncedText =
      Array.isArray(sealed.syncedNodes) && sealed.syncedNodes.length > 0
        ? `Synced locked copy to ${sealed.syncedNodes.map(friendlyServerName).join(', ')}.`
        : 'Saved locally on this device.'
    if (resultBox) {
      resultBox.textContent = `Saved "${sealed.scapeTitle || sealed.label}" (${visibility === 'shared' ? `Shared · ${recipientPersons.length} ${recipientPersons.length === 1 ? 'person' : 'people'}` : 'Private'}). ${syncedText}`
    }
    form.reset()
    if (clearPrivateScapeFileBtn) clearPrivateScapeFileBtn.hidden = true
    if (sealScapeForm.elements?.filePath) sealScapeForm.elements.filePath.disabled = false
    showToast(`Saved "${sealed.scapeTitle || sealed.label}" privately!`)
  } catch (err) {
    if (resultBox) resultBox.textContent = `Could not save private Scape: ${err.message}`
    showToast(err.message)
  } finally {
    for (const field of fields) field.disabled = false
    if (privateScapeFileInput?.files?.[0] && sealScapeForm.elements?.filePath) {
      sealScapeForm.elements.filePath.disabled = true
    }
    if (attemptedSeal) {
      await refreshVault().catch(() => {})
    }
  }
})

renderPrivateSyncNodeChoices()

async function refreshBackups() {
  const listEl = document.getElementById('backups-list')
  const dirNote = document.getElementById('backups-dir-note')
  if (!listEl) return
  try {
    const data = await api('/api/backup/list')
    if (dirNote) {
      dirNote.textContent = `Backup folder: ${data.backupsDir} · Restore while stopped: node apps/vault/src/tools/backup.ts restore <backupDir> <targetHomeDir>`
    }
    listEl.replaceChildren()
    const backups = data.backups ?? []
    if (!backups.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'No backups yet. Select Create Backup to save your first snapshot.'
      listEl.append(empty)
      return
    }
    for (const snap of backups) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      const badge = document.createElement('span')
      badge.className = snap.ok ? 'pill-ok' : 'pill-warn'
      badge.textContent = snap.ok ? 'Verified · ' : 'Needs attention · '
      title.append(badge, snap.name)
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent = `${snap.fileCount} files · ${formatBytes(snap.totalBytes)} · ${snap.encryptedKeystoreVerified ? 'Locked vault file checked' : 'No vault file yet'}`
      const btnRow = document.createElement('div')
      btnRow.className = 'row'
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'btn accent'
      btn.textContent = 'Check Backup'
      btn.addEventListener('click', async () => {
        try {
          const res = await api('/api/backup/verify', { method: 'POST', body: JSON.stringify({ name: snap.name }) })
          showToast(
            res.ok
              ? `Backup ${res.name} looks healthy (${res.fileCount} files checked).`
              : `Backup check failed for ${res.name}: ${(res.errors ?? []).join('; ')}`,
          )
          await refreshBackups()
        } catch (err) {
          showToast(err.message)
        }
      })
      btnRow.append(btn)
      div.append(title, meta, btnRow)
      listEl.append(div)
    }
  } catch {
    // Ignore transient load error
  }
}

document.getElementById('create-backup-btn')?.addEventListener('click', async () => {
  try {
    const res = await api('/api/backup/create', { method: 'POST', body: '{}' })
    showToast(`Saved checked backup ${res.name} (${res.manifest.fileCount} files).`)
    await refreshBackups()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('refresh-backups-btn')?.addEventListener('click', () => {
  void refreshBackups()
})

function uint8ToBase64(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function uint8ToBase64Url(bytes) {
  return uint8ToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function base64UrlToUint8Array(b64url) {
  const padded = b64url.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (b64url.length % 4)) % 4)
  return base64ToUint8Array(padded)
}

function renderGuardianCheckboxes(containerId, contacts) {
  const el = document.getElementById(containerId)
  if (!el) return
  el.replaceChildren()
  if (!contacts.length) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = 'Add trusted friends in the Friends tab to select them as guardians.'
    el.append(empty)
    return
  }
  for (const c of contacts) {
    const label = document.createElement('label')
    label.className = 'row'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.name = 'guardianPerson'
    cb.value = c.person
    const text = document.createElement('span')
    text.textContent = c.displayName
    label.append(cb, text)
    el.append(label)
  }
}

function selectedGuardianIds(containerId) {
  const el = document.getElementById(containerId)
  if (!el) return []
  const out = []
  for (const input of el.querySelectorAll('input[type="checkbox"]')) {
    if (input.checked) out.push(input.value)
  }
  return out
}

async function createBrowserPasskeyCredential(displayName) {
  if (!navigator.credentials || typeof navigator.credentials.create !== 'function') {
    throw new Error('This browser does not support WebAuthn passkeys.')
  }
  const userId = new Uint8Array(16)
  crypto.getRandomValues(userId)
  const regChallenge = new Uint8Array(32)
  crypto.getRandomValues(regChallenge)
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { id: 'localhost', name: 'XP Scapes' },
      user: {
        id: userId,
        name: displayName || 'XP Scapes User',
        displayName: displayName || 'XP Scapes User',
      },
      challenge: regChallenge,
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
      attestation: 'none',
    },
  })
  if (!cred || !cred.response || typeof cred.response.getPublicKey !== 'function') {
    throw new Error('Browser did not return a P-256 public key for the new passkey.')
  }
  if (typeof cred.response.getPublicKeyAlgorithm === 'function' && cred.response.getPublicKeyAlgorithm() !== -7) {
    throw new Error('Passkey must use ES256 (P-256) algorithm (-7).')
  }
  const spki = new Uint8Array(cred.response.getPublicKey())
  let rawPoint
  try {
    const importedKey = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'verify',
    ])
    rawPoint = new Uint8Array(await crypto.subtle.exportKey('raw', importedKey))
  } catch {
    throw new Error('Passkey returned an invalid P-256 SPKI public key.')
  }
  if (rawPoint.length !== 65 || rawPoint[0] !== 0x04) {
    throw new Error('Unexpected passkey public key format; expected uncompressed P-256 point.')
  }
  const rawId = new Uint8Array(cred.rawId)
  return {
    publicKeyRawBase64: uint8ToBase64(rawPoint),
    rawId,
    credentialIdBase64Url: uint8ToBase64Url(rawId),
  }
}

async function signChallengeWithBrowserPasskey(challengeBase64Url, rawId, publicKeyLine) {
  if (!navigator.credentials || typeof navigator.credentials.get !== 'function') {
    throw new Error('This browser does not support WebAuthn passkey signing.')
  }
  const assertion = await navigator.credentials.get({
    publicKey: {
      rpId: 'localhost',
      challenge: base64UrlToUint8Array(challengeBase64Url),
      allowCredentials: [{ type: 'public-key', id: rawId }],
      userVerification: 'required',
    },
  })
  if (!assertion || !assertion.response) {
    throw new Error('Passkey signing was cancelled.')
  }
  return {
    publicKeyLine,
    authenticatorDataBase64: uint8ToBase64(new Uint8Array(assertion.response.authenticatorData)),
    clientDataJsonBase64: uint8ToBase64(new Uint8Array(assertion.response.clientDataJSON)),
    signatureDerBase64: uint8ToBase64(new Uint8Array(assertion.response.signature)),
    origin: window.location.origin,
  }
}

document.getElementById('passkey-create-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const statusBox = document.getElementById('passkey-status-box')
  const fd = new FormData(form)
  const displayName = String(fd.get('displayName') ?? '').trim() || undefined
  const recoveryKey = String(fd.get('recoveryPublicKey') ?? '').trim()
  const guardianMembers = selectedGuardianIds('passkey-guardians-list')
  const threshold = Number(fd.get('guardianThreshold') ?? 2)
  if (guardianMembers.length < 2 && !recoveryKey) {
    showToast('Choose at least 2 trusted friends as guardians (or provide an optional recovery public key).')
    return
  }
  if (statusBox) {
    statusBox.classList.remove('hidden')
    statusBox.textContent = 'Follow your device Touch ID / Face ID prompt to create your passkey…'
  }
  try {
    const created = await createBrowserPasskeyCredential(displayName ?? 'XP Scapes')
    const prepared = await api('/api/identity/passkey/prepare', {
      method: 'POST',
      body: JSON.stringify({
        publicKeyRawBase64: created.publicKeyRawBase64,
        rpId: 'localhost',
        ...(guardianMembers.length >= 2 ? { guardians: { threshold, members: guardianMembers } } : {}),
        ...(recoveryKey ? { recoveryPublicKeys: [recoveryKey] } : {}),
      }),
    })
    if (statusBox) {
      statusBox.textContent = 'Confirm with Touch ID / Face ID once more to sign your new identity…'
    }
    const assertion = await signChallengeWithBrowserPasskey(
      prepared.challengeBase64Url,
      created.rawId,
      prepared.publicKeyLine,
    )
    const status = await api('/api/identity/passkey/create', {
      method: 'POST',
      body: JSON.stringify({
        entryBytesBase64: prepared.entryBytesBase64,
        assertion,
        displayName,
        defaultNode: defaultNodeUrl,
        credentialIdBase64Url: created.credentialIdBase64Url,
      }),
    })
    if (statusBox) statusBox.textContent = `Passkey identity ready: ${status.person}`
    showToast('Passkey identity created and verified on this device!')
    await refreshIdentity()
  } catch (err) {
    if (statusBox) statusBox.textContent = `Passkey setup failed: ${err.message}`
    showToast(err.message)
  }
})

let latestRecoveryDraftJson = ''
document.getElementById('recovery-draft-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  const rawLogText = String(fd.get('oldLogJson') ?? '').trim()
  const newDevicePublicKey = String(fd.get('newDevicePublicKey') ?? '').trim()
  const guardianPersons = selectedGuardianIds('recovery-guardians-list')
  const outEl = document.getElementById('recovery-draft-output')
  const copyBtn = document.getElementById('copy-recovery-draft-btn')
  try {
    const parsed = JSON.parse(rawLogText)
    const oldLog = Array.isArray(parsed) ? parsed : parsed?.log
    if (!Array.isArray(oldLog) || !oldLog.length) throw new Error('Paste a valid account history JSON.')
    if (guardianPersons.length < 2) throw new Error('Select at least 2 guardian friends.')

    let publicKeyLines = newDevicePublicKey ? [newDevicePublicKey] : []
    let passkeyCred = null
    if (!publicKeyLines.length) {
      passkeyCred = await createBrowserPasskeyCredential('Recovered Passkey')
      const prep = await api('/api/identity/passkey/prepare', {
        method: 'POST',
        body: JSON.stringify({
          publicKeyRawBase64: passkeyCred.publicKeyRawBase64,
          rpId: 'localhost',
          guardians: { threshold: 2, members: guardianPersons },
        }),
      })
      publicKeyLines = [prep.publicKeyLine]
    }

    let draftRes = await api('/api/identity/recovery/draft', {
      method: 'POST',
      body: JSON.stringify({
        log: oldLog,
        newDevicePublicKeyLines: publicKeyLines,
        guardianPersons,
      }),
    })

    if (passkeyCred && draftRes.needsDeviceSignatures) {
      const assertion = await signChallengeWithBrowserPasskey(
        draftRes.challengeBase64Url,
        passkeyCred.rawId,
        publicKeyLines[0],
      )
      draftRes = await api('/api/identity/recovery/draft', {
        method: 'POST',
        body: JSON.stringify({
          log: oldLog,
          newDevicePublicKeyLines: publicKeyLines,
          guardianPersons,
          assertions: [assertion],
        }),
      })
    }

    latestRecoveryDraftJson = JSON.stringify(draftRes.request, null, 2)
    if (outEl) {
      outEl.textContent = latestRecoveryDraftJson
      outEl.classList.remove('hidden')
    }
    copyBtn?.classList.remove('hidden')
    showToast('Recovery request drafted. Send it to your selected guardians.')
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('copy-recovery-draft-btn')?.addEventListener('click', async () => {
  if (!latestRecoveryDraftJson) return
  await navigator.clipboard?.writeText(latestRecoveryDraftJson)
  showToast('Copied recovery request JSON.')
})

let latestRecoveryApprovalJson = ''
document.getElementById('recovery-approve-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  const outEl = document.getElementById('recovery-approve-output')
  const copyBtn = document.getElementById('copy-recovery-approval-btn')
  try {
    const request = JSON.parse(String(fd.get('requestJson') ?? '').trim())
    const res = await api('/api/identity/recovery/approve', {
      method: 'POST',
      body: JSON.stringify({ request }),
    })
    latestRecoveryApprovalJson = JSON.stringify(res.approval, null, 2)
    if (outEl) {
      outEl.textContent = latestRecoveryApprovalJson
      outEl.classList.remove('hidden')
    }
    copyBtn?.classList.remove('hidden')
    showToast('Recovery approved. Send this approval JSON back to your friend.')
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('copy-recovery-approval-btn')?.addEventListener('click', async () => {
  if (!latestRecoveryApprovalJson) return
  await navigator.clipboard?.writeText(latestRecoveryApprovalJson)
  showToast('Copied guardian approval JSON.')
})

document.getElementById('recovery-finish-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const fd = new FormData(form)
  const statusEl = document.getElementById('recovery-finish-status')
  try {
    const request = JSON.parse(String(fd.get('requestJson') ?? '').trim())
    const parsedApprovals = JSON.parse(String(fd.get('approvalsJson') ?? '').trim())
    const approvals = Array.isArray(parsedApprovals) ? parsedApprovals : [parsedApprovals]
    const res = await api('/api/identity/recovery/finish', {
      method: 'POST',
      body: JSON.stringify({ request, approvals, save: true }),
    })
    if (statusEl) {
      statusEl.textContent = `Recovered and saved identity ${res.person} (head ${res.head}).`
      statusEl.classList.remove('hidden')
    }
    showToast('Identity recovered and saved!')
    await refreshIdentity()
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Recovery failed: ${err.message}`
      statusEl.classList.remove('hidden')
    }
    showToast(err.message)
  }
})

if (BASE) {
  const openTabLink = document.getElementById('play-open-tab-link')
  if (openTabLink) openTabLink.setAttribute('href', `${BASE}/viewer.html`)
}

renderOnboarding()

void Promise.allSettled([
  refreshIdentity(),
  refreshCheckpoints(),
  refreshPublishedScapes(),
  refreshNodes(),
  refreshContacts(),
  refreshInbox(),
  refreshVault(),
  refreshBackups(),
])
