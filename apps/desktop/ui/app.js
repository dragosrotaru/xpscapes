const csrf = document.querySelector('meta[name="xp-csrf"]')?.getAttribute('content') ?? ''

const HANDOFF_TIMEOUT_MS = 30000

let toastTimer = null
let latestStatus = null
let latestExplore = null
let latestLibrary = null
let latestPrompts = null
let libraryKindFilter = 'all'
let librarySearchQuery = ''
let inspectedPackage = null
let promptVisibility = 'private'
let selectedLocalNodeEngine = 'typescript'
let activeExploreTarget = null
let activePlayerHandoff = null
let studioFrameLoadedUrl = null
let docsIndex = []
let activeDocId = null
let docsLoaded = false

function $(id) {
  return document.getElementById(id)
}

function showToast(message) {
  const el = $('toast')
  if (!el) return
  el.textContent = message
  el.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.classList.add('hidden')
    toastTimer = null
  }, 4000)
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function base64ToUint8Array(base64) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function safeFileName(slug, title) {
  const raw = String(slug || title || 'scape')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
  return `${raw || 'scape'}.scape`
}

async function requestJson(path, options = {}) {
  const method = options.method ?? 'GET'
  const headers = { Accept: 'application/json', ...options.headers }
  if (method !== 'GET' && method !== 'HEAD') {
    headers['X-XP-Token'] = csrf
    headers['Content-Type'] = 'application/json'
  }
  const res = await fetch(path, {
    ...options,
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`)
  }
  return data
}

function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild)
}

function createEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = String(text)
  return el
}

function setSpace(spaceName) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    const active = btn.dataset.space === spaceName
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  })
  document.querySelectorAll('.space').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `space-${spaceName}`)
  })
  if (spaceName === 'docs' && !docsLoaded) {
    void loadDocsIndex()
  }
  if (spaceName === 'library') {
    void loadLibrary()
  }
  if (spaceName === 'prompts') {
    void loadPrompts()
  }
}

function safeHttpsLink(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed.startsWith('https://') || /[\s\\]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null
    return trimmed
  } catch {
    return null
  }
}

function kindDisplayLabel(kind) {
  switch (kind) {
    case 'skill':
      return 'Skill'
    case 'expression':
      return 'Expression'
    case 'content':
      return 'Content'
    case 'plugin':
      return 'Plugin'
    case 'prompt':
      return 'Prompt'
    default:
      return 'Scape'
  }
}

async function copyTextToClipboard(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text)
    showToast(successMessage || 'Copied to clipboard.')
  } catch {
    showToast('Copy failed — select text manually.')
  }
}

/* ── Space 1: In-App Verified Player (MessagePort Handoff) & Inspector ── */

function setExploreMode(mode) {
  $('explore-browse-view')?.classList.toggle('hidden', mode !== 'browse')
  $('explore-player-stage')?.classList.toggle('hidden', mode !== 'play')
  $('explore-inspector-panel')?.classList.toggle('hidden', mode !== 'inspect')
}

function cancelPlayerHandoff(reason) {
  const current = activePlayerHandoff
  if (!current) return
  activePlayerHandoff = null
  if (current.timer) {
    clearTimeout(current.timer)
    current.timer = null
  }
  if (current.port) {
    try {
      current.port.close()
    } catch {
      // Ignore already-closed port
    }
    current.port = null
  }
  if (!current.settled) {
    current.settled = true
    if (reason) current.reject(new Error(reason))
    else current.resolve({ cancelled: true })
  }
}

function closeExplorePlayer() {
  cancelPlayerHandoff()
  const mount = $('explore-player-mount')
  if (mount) clearChildren(mount)
  setExploreMode('browse')
}

window.addEventListener('message', (event) => {
  if (event.origin !== 'null' || event.data?.type !== 'xpscapes:ready') return
  const port = event.ports?.[0]
  if (!port) return

  const handoff = activePlayerHandoff
  const frame = handoff?.frame
  if (!frame || event.source !== frame.contentWindow || handoff.settled || handoff.port) {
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
      if (activePlayerHandoff !== handoff || handoff.settled) return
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
        activePlayerHandoff = null
        if (msg.type === 'xpscapes:opened') {
          handoff.resolve({ opened: true })
        } else {
          handoff.reject(
            new Error(
              typeof msg.message === 'string' && msg.message
                ? msg.message
                : 'The isolated viewer could not open this Scape.',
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
    cancelPlayerHandoff('Could not hand off this Scape to the isolated viewer.')
  }
})

async function mountSandboxedViewer(selection) {
  const mount = $('explore-player-mount')
  const notice = $('explore-player-notice')
  if (!mount) throw new Error('Stage container is unavailable.')

  cancelPlayerHandoff()
  clearChildren(mount)
  if (notice) {
    notice.textContent = ''
    notice.classList.add('hidden')
    notice.classList.remove('is-warn')
  }

  const headRes = await fetch('/vault-api/viewer.html', { method: 'HEAD' })
  if (!headRes.ok) {
    const msg =
      headRes.status === 404
        ? 'Offline viewer bundle is not built yet. Run pnpm --dir apps/player viewer to enable playback.'
        : `Offline viewer failed to load (HTTP ${headRes.status}).`
    if (notice) {
      notice.textContent = msg
      notice.classList.remove('hidden')
      notice.classList.add('is-warn')
    }
    throw new Error(msg)
  }

  const frame = document.createElement('iframe')
  frame.id = 'explore-player-frame'
  frame.className = 'workspace-iframe'
  frame.title = 'Verified XP Scapes Player'
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.setAttribute('allow', 'fullscreen')
  frame.setAttribute('src', '/vault-api/viewer.html')

  const handoffPromise = new Promise((resolve, reject) => {
    const handoff = {
      frame,
      selection,
      port: null,
      timer: null,
      settled: false,
      resolve,
      reject,
    }
    handoff.timer = setTimeout(() => {
      if (activePlayerHandoff !== handoff || handoff.settled) return
      cancelPlayerHandoff('Timed out waiting for the isolated viewer to open this Scape.')
    }, HANDOFF_TIMEOUT_MS)
    activePlayerHandoff = handoff
  })

  mount.appendChild(frame)
  await handoffPromise
}

function setPlayerBadge(state, text) {
  const dot = $('explore-player-dot')
  const label = $('explore-player-status')
  if (dot) {
    dot.classList.toggle('is-live', state === 'verified')
    dot.classList.toggle('is-warn', state === 'refused')
  }
  if (label) label.textContent = text
}

async function playExploreTarget(target) {
  activeExploreTarget = target
  setSpace('explore')
  setExploreMode('play')

  const titleEl = $('explore-player-title')
  const inspectBtn = $('explore-player-inspect-btn')
  const notice = $('explore-player-notice')
  if (titleEl) titleEl.textContent = target.title || target.slug || 'Scape'
  if (inspectBtn) inspectBtn.classList.toggle('hidden', !target.slug && !target.releaseId && !target.manifest)
  if (notice) {
    notice.textContent = ''
    notice.classList.add('hidden')
    notice.classList.remove('is-warn')
  }
  setPlayerBadge('pending', 'Verifying cryptographic proof…')

  try {
    const body = {
      ...(latestExplore?.activeNodeUrl ? { nodeUrl: latestExplore.activeNodeUrl } : {}),
      ...(target.slug ? { slug: target.slug } : {}),
      ...(target.releaseId ? { releaseId: target.releaseId } : {}),
      ...(target.manifest ? { manifest: target.manifest } : {}),
    }
    const opened = await requestJson('/api/desktop/explore/open-scape', {
      method: 'POST',
      body,
    })

    if (titleEl) titleEl.textContent = opened.title || target.title || 'Scape'

    if (!opened.verified || !opened.packageBase64) {
      setPlayerBadge('refused', 'Tampered — refused')
      const mount = $('explore-player-mount')
      if (mount) clearChildren(mount)
      if (notice) {
        notice.textContent = opened.error || 'Signature or manifest verification failed. Refusing to open.'
        notice.classList.remove('hidden')
        notice.classList.add('is-warn')
      }
      showToast('Verification failed — refused to play.')
      return
    }

    const scapeBytes = base64ToUint8Array(opened.packageBase64)
    const file = new File([scapeBytes], safeFileName(opened.slug, opened.title), {
      type: 'application/octet-stream',
    })
    const selection = {
      file,
      ...(opened.manifest ? { pin: opened.manifest } : {}),
      ...(opened.proofJson ? { proof: new File([opened.proofJson], 'proof.json', { type: 'application/json' }) } : {}),
      ...(opened.trustJson ? { trust: new File([opened.trustJson], 'trust.json', { type: 'application/json' }) } : {}),
    }

    setPlayerBadge('pending', 'Opening isolated viewer…')
    await mountSandboxedViewer(selection)
    setPlayerBadge(
      'verified',
      opened.trustSource === 'local-checkpoint' ? 'Verified with your trust file' : 'Signed & verified',
    )
  } catch (error) {
    setPlayerBadge('refused', 'Could not open')
    if (notice) {
      notice.textContent = error instanceof Error ? error.message : 'Could not verify and play this Scape.'
      notice.classList.remove('hidden')
      notice.classList.add('is-warn')
    }
  }
}

async function playLocalScapeFile(file) {
  activeExploreTarget = null
  setSpace('explore')
  setExploreMode('play')

  const titleEl = $('explore-player-title')
  const inspectBtn = $('explore-player-inspect-btn')
  const notice = $('explore-player-notice')
  if (titleEl) titleEl.textContent = file.name
  if (inspectBtn) inspectBtn.classList.add('hidden')
  if (notice) {
    notice.textContent = ''
    notice.classList.add('hidden')
    notice.classList.remove('is-warn')
  }
  setPlayerBadge('pending', 'Opening local .scape…')

  try {
    await mountSandboxedViewer({ file })
    setPlayerBadge('verified', 'Local .scape · archive integrity verified')
  } catch (error) {
    setPlayerBadge('refused', 'Could not open')
    if (notice) {
      notice.textContent = error instanceof Error ? error.message : 'Could not open local .scape file.'
      notice.classList.remove('hidden')
      notice.classList.add('is-warn')
    }
  }
}

async function inspectExploreTarget(target) {
  activeExploreTarget = target
  setSpace('explore')
  setExploreMode('inspect')

  $('inspector-title').textContent = target.title || target.slug || 'Inspecting Scape…'
  $('inspector-subtitle').textContent = 'Verifying release proof and reading manifest…'
  $('inspector-error').classList.add('hidden')
  $('inspector-verified-dot').classList.remove('is-live', 'is-warn')
  $('inspector-verified-label').textContent = 'Checking'
  $('inspector-play-btn').disabled = true

  try {
    const body = {
      ...(latestExplore?.activeNodeUrl ? { nodeUrl: latestExplore.activeNodeUrl } : {}),
      ...(target.slug ? { slug: target.slug } : {}),
      ...(target.releaseId ? { releaseId: target.releaseId } : {}),
      ...(target.manifest ? { manifest: target.manifest } : {}),
      inspectOnly: true,
    }
    const info = await requestJson('/api/desktop/explore/open-scape', {
      method: 'POST',
      body,
    })

    $('inspector-title').textContent = info.title || target.title || 'Scape'
    $('inspector-subtitle').textContent = info.verified
      ? 'Cryptographic signature, key log, and manifest SHA-256 verified.'
      : 'Verification failed — this release was refused.'
    $('inspector-trust-source').textContent = info.verified
      ? info.trustSource === 'local-checkpoint'
        ? 'Verified with your saved Vault trust file'
        : 'Verified against node release proof & trust preview'
      : 'Refused (fail-closed)'

    $('inspector-verified-dot').classList.toggle('is-live', Boolean(info.verified))
    $('inspector-verified-dot').classList.toggle('is-warn', !info.verified)
    $('inspector-verified-label').textContent = info.verified ? 'Signed & verified' : 'Tampered — refused'
    $('inspector-play-btn').disabled = !info.verified

    if (!info.verified && info.error) {
      $('inspector-error').textContent = info.error
      $('inspector-error').classList.remove('hidden')
    }

    $('inspector-slug').textContent = info.slug || '—'
    $('inspector-branch').textContent =
      info.branch && info.sequence !== null ? `${info.branch} · release #${info.sequence}` : (info.branch ?? '—')
    $('inspector-manifest').textContent = info.manifest || '—'
    $('inspector-release-id').textContent = info.releaseId || '—'
    $('inspector-files').textContent = String(info.fileCount ?? 0)
    $('inspector-size').textContent = formatBytes(info.packageBytes ?? 0)

    const scenes = Array.isArray(info.scenes) ? info.scenes : []
    $('inspector-scenes-count').textContent = String(scenes.length)
    const scenesList = $('inspector-scenes-list')
    clearChildren(scenesList)
    if (!scenes.length) {
      scenesList.appendChild(createEl('div', 'empty-inline', 'No scene entries declared.'))
    } else {
      for (const scene of scenes) {
        scenesList.appendChild(createEl('span', 'badge mono', scene))
      }
    }

    const caps = Array.isArray(info.capabilities) ? info.capabilities : []
    $('inspector-caps-count').textContent = String(caps.length)
    const capsList = $('inspector-caps-list')
    clearChildren(capsList)
    if (!caps.length) {
      capsList.appendChild(createEl('div', 'empty-inline', 'No explicit :used capabilities declared.'))
    } else {
      for (const cap of caps) {
        capsList.appendChild(createEl('span', 'badge mono', cap))
      }
    }
  } catch (error) {
    $('inspector-verified-dot').classList.add('is-warn')
    $('inspector-verified-label').textContent = 'Unavailable'
    $('inspector-error').textContent = error instanceof Error ? error.message : 'Could not inspect this Scape.'
    $('inspector-error').classList.remove('hidden')
  }
}

/* ── Space 4: Safe DOM Markdown Renderer for Built-in Docs & Manifesto ── */

function appendInlineMarkdown(parent, text) {
  const tokenRe = /<br\s*\/?>|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^)\s]+)\)(?:\{[^}]*\})?/g
  let lastIndex = 0
  let match
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
    }
    if (match[0].startsWith('<br')) {
      parent.appendChild(document.createElement('br'))
    } else if (match[1] !== undefined) {
      parent.appendChild(createEl('code', '', match[1]))
    } else if (match[2] !== undefined) {
      parent.appendChild(createEl('strong', '', match[2]))
    } else if (match[3] !== undefined) {
      parent.appendChild(createEl('em', '', match[3]))
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4]
      const href = match[5].trim()
      if (href.startsWith('#')) {
        const chapterSlug = href.slice(1).toLowerCase()
        const target = docsIndex.find((d) => d.slug === chapterSlug || d.id === chapterSlug)
        if (target) {
          const link = createEl('a', '', label)
          link.href = `#docs-${target.id}`
          link.addEventListener('click', (e) => {
            e.preventDefault()
            void openDoc(target.id)
          })
          parent.appendChild(link)
        } else {
          parent.appendChild(document.createTextNode(label))
        }
      } else if (href === '/explore') {
        const link = createEl('a', '', label)
        link.href = '#explore'
        link.addEventListener('click', (e) => {
          e.preventDefault()
          setSpace('explore')
        })
        parent.appendChild(link)
      } else if (href.startsWith('https://')) {
        const link = createEl('a', '', label)
        link.href = href
        link.target = '_blank'
        link.rel = 'noreferrer'
        parent.appendChild(link)
      } else {
        parent.appendChild(document.createTextNode(label))
      }
    }
    lastIndex = tokenRe.lastIndex
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)))
  }
}

function renderMarkdownBlocks(container, markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let i = 0

  while (i < lines.length) {
    const raw = lines[i]
    const trimmed = raw.trim()

    if (!trimmed || /^<!--[\s\S]*?-->$/.test(trimmed)) {
      i += 1
      continue
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      const pre = document.createElement('pre')
      pre.appendChild(createEl('code', '', codeLines.join('\n')))
      container.appendChild(pre)
      continue
    }

    // :::lead ... ::: callout
    if (trimmed.startsWith(':::')) {
      const innerLines = []
      i += 1
      while (i < lines.length && lines[i].trim() !== ':::') {
        innerLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      const box = createEl('div', 'docs-lead')
      appendInlineMarkdown(box, innerLines.join(' ').trim())
      container.appendChild(box)
      continue
    }

    // Markdown <details><summary>...</summary>...</details> rendered as a flat obsidian card (zero <details> tags!)
    if (trimmed.startsWith('<details')) {
      const innerLines = []
      let summaryTitle = 'Walkthrough'
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith('</details>')) {
        const line = lines[i]
        const sumMatch = /^<summary>([\s\S]*?)<\/summary>$/i.exec(line.trim())
        if (sumMatch) {
          summaryTitle = sumMatch[1].trim()
        } else {
          innerLines.push(line)
        }
        i += 1
      }
      if (i < lines.length) i += 1
      const card = createEl('div', 'docs-callout')
      card.appendChild(createEl('p', 'docs-callout-title', summaryTitle))
      renderMarkdownBlocks(card, innerLines.join('\n'))
      container.appendChild(card)
      continue
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)$/.test(trimmed)) {
      container.appendChild(document.createElement('hr'))
      i += 1
      continue
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      const h = document.createElement(`h${level}`)
      const cleanHeading = headingMatch[2].trim().replace(/\s*\{#[a-z0-9_-]+\}\s*$/i, '')
      appendInlineMarkdown(h, cleanHeading)
      container.appendChild(h)
      i += 1
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      const bq = document.createElement('blockquote')
      appendInlineMarkdown(bq, quoteLines.join(' '))
      container.appendChild(bq)
      continue
    }

    // Pipe table
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
      const splitCells = (row) =>
        row
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim())
      const headers = splitCells(trimmed)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(splitCells(lines[i]))
        i += 1
      }
      const wrap = createEl('div', 'docs-table-wrap')
      const table = createEl('table', 'docs-table')
      const thead = document.createElement('thead')
      const hr = document.createElement('tr')
      for (const hCell of headers) {
        const th = document.createElement('th')
        appendInlineMarkdown(th, hCell)
        hr.appendChild(th)
      }
      thead.appendChild(hr)
      table.appendChild(thead)
      const tbody = document.createElement('tbody')
      for (const r of rows) {
        const tr = document.createElement('tr')
        for (const cell of r) {
          const td = document.createElement('td')
          appendInlineMarkdown(td, cell)
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      wrap.appendChild(table)
      container.appendChild(wrap)
      continue
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const ul = document.createElement('ul')
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li')
        appendInlineMarkdown(li, lines[i].trim().replace(/^[-*]\s+/, ''))
        ul.appendChild(li)
        i += 1
      }
      container.appendChild(ul)
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = document.createElement('ol')
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const li = document.createElement('li')
        appendInlineMarkdown(li, lines[i].trim().replace(/^\d+\.\s+/, ''))
        ol.appendChild(li)
        i += 1
      }
      container.appendChild(ol)
      continue
    }

    // Paragraph (join contiguous plain lines)
    const paraLines = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(?:#{1,4}\s|```|:::|>|[-*]\s|\d+\.\s|<details|<!--|\||---$)/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    if (paraLines.length > 0) {
      const p = document.createElement('p')
      appendInlineMarkdown(p, paraLines.join(' '))
      container.appendChild(p)
    } else {
      i += 1
    }
  }
}

function highlightActiveDocNav() {
  document.querySelectorAll('.docs-nav-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.docId === activeDocId)
  })
}

async function openDoc(docId) {
  activeDocId = docId
  highlightActiveDocNav()
  const contentEl = $('docs-content')
  const eyebrowEl = $('docs-eyebrow')
  if (!contentEl) return

  try {
    const doc = await requestJson(`/api/desktop/docs/${encodeURIComponent(docId)}`)
    if (eyebrowEl) eyebrowEl.textContent = doc.eyebrow || 'Docs'
    clearChildren(contentEl)
    renderMarkdownBlocks(contentEl, doc.markdown || '')
    const reader = document.querySelector('.docs-reader')
    if (reader) reader.scrollTop = 0
  } catch (error) {
    clearChildren(contentEl)
    contentEl.appendChild(
      createEl('div', 'empty-card', error instanceof Error ? error.message : 'Could not load document.'),
    )
  }
}

async function loadDocsIndex() {
  try {
    const data = await requestJson('/api/desktop/docs')
    docsIndex = Array.isArray(data.docs) ? data.docs : []
    docsLoaded = true

    const manifestoNav = $('docs-manifesto-nav')
    const guideNav = $('docs-guide-nav')
    if (manifestoNav) clearChildren(manifestoNav)
    if (guideNav) clearChildren(guideNav)

    for (const item of docsIndex) {
      const btn = createEl('button', 'docs-nav-btn', item.label || item.title)
      btn.type = 'button'
      btn.dataset.docId = item.id
      btn.addEventListener('click', () => void openDoc(item.id))
      if (item.section === 'manifesto') {
        manifestoNav?.appendChild(btn)
      } else {
        guideNav?.appendChild(btn)
      }
    }

    if (docsIndex.length > 0) {
      await openDoc(activeDocId ?? docsIndex[0].id)
    }
  } catch (error) {
    const contentEl = $('docs-content')
    if (contentEl) {
      clearChildren(contentEl)
      contentEl.appendChild(
        createEl('div', 'empty-card', error instanceof Error ? error.message : 'Could not load docs index.'),
      )
    }
  }
}

/* ── App Status Rendering (Rail + Space 2 Studio + Space 5 Settings & Node) ── */

function renderStudio(studio) {
  const activeFolder = studio.activeFolder
  $('studio-active-title').textContent = activeFolder ? activeFolder.title : 'No folder selected'
  $('studio-active-path').textContent = activeFolder ? activeFolder.path : '—'
  $('studio-active-badge').textContent = activeFolder?.valid ? `Pal v${activeFolder.language}` : 'Unconfigured'
  $('studio-entry-count').textContent = String(activeFolder?.entryCount ?? 0)
  $('studio-media-count').textContent = String(activeFolder?.mediaCount ?? 0)
  $('studio-rig-state').textContent = activeFolder?.hasRig ? 'rig.pal active' : 'Standard'

  const select = $('studio-folder-select')
  if (select) {
    clearChildren(select)
    if (!studio.folders.length) {
      const opt = createEl('option', '', 'No Scape folder selected')
      opt.value = ''
      select.appendChild(opt)
    } else {
      for (const folder of studio.folders) {
        const opt = createEl('option', '', folder.title)
        opt.value = folder.path
        if (activeFolder && activeFolder.path === folder.path) opt.selected = true
        select.appendChild(opt)
      }
    }
  }

  const running = Boolean(studio.studioServer.running)
  const managed = Boolean(studio.studioServer.managed)
  const mismatch = Boolean(studio.studioServer.folderMismatch)

  $('studio-server-dot').classList.toggle('is-live', running)
  $('studio-server-state').textContent = running ? (managed ? 'Live (Managed)' : 'Live') : 'Off'
  $('studio-server-url').textContent = studio.studioServer.url
  $('studio-output-link').href = studio.studioServer.outputUrl
  $('studio-remote-link').href = studio.studioServer.remoteUrl
  $('studio-popout-link').href = studio.studioServer.url

  const toggleBtn = $('studio-toggle-btn')
  if (toggleBtn) {
    toggleBtn.textContent = running ? (managed ? 'Stop Studio' : 'Live') : 'Start Studio'
    toggleBtn.className = running ? 'btn btn-secondary' : 'btn btn-primary'
    toggleBtn.disabled = running && !managed
  }

  $('studio-reload-folder-btn')?.classList.toggle('hidden', !mismatch)

  const viewerLink = $('studio-viewer-link')
  if (viewerLink) {
    viewerLink.href = studio.viewerUrl
    viewerLink.classList.toggle('hidden', !studio.viewerAvailable)
  }

  const liveWrap = $('studio-live-wrap')
  const emptyWrap = $('studio-launch-empty')
  const frame = $('studio-frame')
  if (running) {
    liveWrap?.classList.remove('hidden')
    emptyWrap?.classList.add('hidden')
    if (frame && studioFrameLoadedUrl !== studio.studioServer.url) {
      studioFrameLoadedUrl = studio.studioServer.url
      frame.src = studio.studioServer.url
    }
  } else {
    liveWrap?.classList.add('hidden')
    emptyWrap?.classList.remove('hidden')
    if (frame && studioFrameLoadedUrl !== null) {
      studioFrameLoadedUrl = null
      frame.removeAttribute('src')
    }
  }
}

function renderAppStatus(status) {
  latestStatus = status
  const { activeNode, localNode, studio, engine } = status

  // Left rail status pill
  const railDot = $('rail-node-dot')
  const railLabel = $('rail-node-label')
  const railLocalHint = $('rail-local-hint')
  if (railLabel) railLabel.textContent = activeNode.label
  if (railDot) {
    const isLocalLive = activeNode.mode === 'local' && localNode.running
    const isRemote = activeNode.mode !== 'local'
    railDot.classList.toggle('is-live', isLocalLive || isRemote)
    railDot.classList.toggle('is-warn', activeNode.mode === 'local' && !localNode.running)
  }
  if (railLocalHint) {
    const engLabel = localNode.engine === 'rust' ? 'Rust' : 'TS'
    railLocalHint.textContent = localNode.running
      ? `Local Node (${engLabel}) · 127.0.0.1:${localNode.port}`
      : 'Local Node · Off'
  }

  // Space 4: Embedded Live Studio + Trying Prompt Banner
  renderStudio(studio)
  renderStudioTryBanner(status.activeTryPrompt ?? null)

  // Space 5: Settings & Node
  const rustAvailable = Boolean(engine.rust.available)
  if (localNode.running && localNode.engine) {
    selectedLocalNodeEngine = localNode.engine
  } else if (!rustAvailable && selectedLocalNodeEngine === 'rust') {
    selectedLocalNodeEngine = 'typescript'
  }

  const tsChoiceBtn = $('engine-select-ts')
  const rsChoiceBtn = $('engine-select-rs')
  if (tsChoiceBtn) tsChoiceBtn.classList.toggle('is-active', selectedLocalNodeEngine === 'typescript')
  if (rsChoiceBtn) {
    rsChoiceBtn.disabled = !rustAvailable
    rsChoiceBtn.classList.toggle('is-active', selectedLocalNodeEngine === 'rust')
    rsChoiceBtn.title = rustAvailable ? 'Run built-in Local Node using the Rust version' : engine.rust.buildHint
  }

  const engineHint = $('local-node-engine-hint')
  if (engineHint) {
    if (!rustAvailable) {
      engineHint.textContent = `Rust version optional · compile with: ${engine.rust.buildHint}`
      engineHint.classList.remove('hidden')
    } else {
      engineHint.classList.add('hidden')
    }
  }

  const localDot = $('local-node-dot')
  localDot.classList.toggle('is-live', Boolean(localNode.running))
  const runningEngineName = localNode.engine === 'rust' ? 'Rust version' : 'TypeScript version'
  $('local-node-headline').textContent = localNode.running
    ? `Built-in Local Node (${runningEngineName}) · 127.0.0.1:${localNode.port}`
    : 'Built-in Local Node · Off'
  $('local-node-subline').textContent = localNode.running
    ? `Serving xpscapes-node@1 locally at ${localNode.url}. Data stored in ${localNode.dataDir}.`
    : `Starts a local loopback node on 127.0.0.1:${localNode.configuredPort} for hosting repos, Curated Venues, and encrypted Vault backups on this computer.`

  const keyEl = $('local-node-key')
  if (localNode.running && localNode.nodeKey) {
    keyEl.textContent = `Node Key · ${localNode.nodeKey}`
    keyEl.classList.remove('hidden')
  } else {
    keyEl.classList.add('hidden')
  }

  const toggleBtn = $('local-node-toggle-btn')
  toggleBtn.textContent = localNode.running ? 'Stop Local Node' : 'Start Local Node'
  toggleBtn.className = localNode.running ? 'btn btn-secondary btn-lg' : 'btn btn-primary btn-lg'

  $('count-repos').textContent = String(localNode.counts.repos)
  $('count-venues').textContent = String(localNode.counts.venues)
  $('count-vault').textContent = String(localNode.counts.vaultObjects)
  $('count-releases').textContent = String(localNode.counts.releases)
  $('count-expressions').textContent = String(localNode.counts.expressions)
  $('count-identities').textContent = String(localNode.counts.identities)

  $('active-mode-badge').textContent = activeNode.label
  document.querySelectorAll('.mode-option').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.nodeMode === activeNode.mode)
  })
  const customInput = $('custom-node-input')
  if (activeNode.customNodeUrl && customInput && document.activeElement !== customInput) {
    customInput.value = activeNode.customNodeUrl
  }

  $('bench-ts-runtime').textContent = engine.typescript.runtime
  $('bench-rs-dot').classList.toggle('is-live', rustAvailable)
  $('bench-rs-status').textContent = rustAvailable ? 'Built' : 'Not compiled'
  if (!rustAvailable) {
    $('bench-rs-detail').textContent = `Optional Rust version · build with: ${engine.rust.buildHint}`
  }
}

async function loadStatus() {
  const status = await requestJson('/api/desktop/status')
  renderAppStatus(status)
  return status
}

async function loadExplore() {
  const data = await requestJson('/api/desktop/explore')
  latestExplore = data

  $('explore-source-meta').textContent = data.activeNodeUrl ? `${data.label} · ${data.activeNodeUrl}` : data.label
  $('explore-status-dot').classList.toggle('is-live', Boolean(data.reachable))
  $('explore-status-dot').classList.toggle('is-warn', !data.reachable)
  $('explore-status-text').textContent = data.reachable ? 'Connected' : 'Offline'

  const noteEl = $('explore-note')
  if (data.note) {
    noteEl.textContent = data.note
    noteEl.classList.remove('hidden')
  } else {
    noteEl.classList.add('hidden')
  }

  // Space 1 (Explore): Human-centered discovery via Curated Venues ONLY
  const venuesGrid = $('explore-venues-grid')
  clearChildren(venuesGrid)
  if (!data.venues.length) {
    venuesGrid.appendChild(createEl('div', 'empty-card', 'No Curated Venues published on this node yet.'))
  } else {
    for (const venue of data.venues) {
      const card = createEl('div', 'card')
      const head = createEl('div', 'card-head')
      head.appendChild(createEl('h3', '', venue.title ?? venue.venue ?? venue.id ?? 'Curated Venue'))
      const items = Array.isArray(venue.items) ? venue.items : []
      const badgeLabel =
        items.length > 0 ? `${venue.status ?? 'active'} · ${items.length} works` : (venue.status ?? 'active')
      head.appendChild(createEl('span', 'badge', badgeLabel))
      card.appendChild(head)
      if (venue.description) card.appendChild(createEl('p', 'muted', venue.description))

      if (items.length > 0) {
        const worksWrap = createEl('div', 'venue-works')
        for (const item of items) {
          const itemKind = item.kind || 'scape'
          const row = createEl('div', 'work-row')
          const main = createEl('div', 'work-row-main')
          const rowHead = createEl('div', 'work-row-head')
          rowHead.appendChild(createEl('span', 'work-row-title', item.title || item.project || item.slug || 'Scape'))
          rowHead.appendChild(createEl('span', 'badge badge-kind', kindDisplayLabel(itemKind)))
          if (item.version) rowHead.appendChild(createEl('span', 'badge', `v${item.version}`))
          if (item.license) rowHead.appendChild(createEl('span', 'badge', item.license))
          if (item.topic) rowHead.appendChild(createEl('span', 'badge', item.topic))
          main.appendChild(rowHead)
          if (item.note) main.appendChild(createEl('p', 'muted', item.note))
          row.appendChild(main)

          const target = {
            title: item.title || item.project || item.slug || 'Scape',
            slug: item.slug || undefined,
            releaseId: item.release || undefined,
            manifest: item.manifest || undefined,
          }
          const hasLocator = Boolean(target.slug || target.releaseId || target.manifest)

          const actions = createEl('div', 'work-row-actions')
          if (itemKind === 'prompt') {
            const tryBtn = createEl('button', 'btn btn-primary', 'Try')
            tryBtn.type = 'button'
            tryBtn.addEventListener('click', () => {
              void stagePromptTry({
                id: item.release || undefined,
                title: item.title || undefined,
                text: item.note || item.title || item.project || 'New Scape',
              })
            })
            actions.appendChild(tryBtn)
          } else if (itemKind !== 'scape') {
            const libBtn = createEl('button', 'btn btn-primary', 'View in Library')
            libBtn.type = 'button'
            libBtn.addEventListener('click', () => {
              libraryKindFilter = itemKind
              librarySearchQuery = item.slug || item.title || ''
              const searchInput = $('library-search-input')
              if (searchInput) searchInput.value = librarySearchQuery
              updateLibraryFilterPills()
              setSpace('library')
            })
            actions.appendChild(libBtn)
          } else {
            const playBtn = createEl('button', 'btn btn-primary', 'Play')
            playBtn.type = 'button'
            playBtn.disabled = !hasLocator
            playBtn.addEventListener('click', () => void playExploreTarget(target))

            const inspectBtn = createEl('button', 'btn btn-secondary', 'Inspect')
            inspectBtn.type = 'button'
            inspectBtn.disabled = !hasLocator
            inspectBtn.addEventListener('click', () => void inspectExploreTarget(target))

            actions.appendChild(playBtn)
            actions.appendChild(inspectBtn)
          }
          row.appendChild(actions)
          worksWrap.appendChild(row)
        }
        card.appendChild(worksWrap)
      }

      venuesGrid.appendChild(card)
    }
  }

  // Space 5 (Settings & Node → Developer & Advanced → Raw Node Catalog)
  const devCatalogGrid = $('dev-catalog-grid')
  if (devCatalogGrid) {
    clearChildren(devCatalogGrid)
    if (!data.repos.length) {
      devCatalogGrid.appendChild(createEl('div', 'empty-card', 'No repositories listed on this node catalog yet.'))
    } else {
      for (const repo of data.repos) {
        const card = createEl('div', 'card scape-card')
        const top = createEl('div', '')
        const head = createEl('div', 'card-head')
        head.appendChild(createEl('h3', '', repo.title ?? repo.slug ?? repo.name ?? 'Scape'))
        head.appendChild(createEl('span', 'badge', repo.releaseBranch ?? 'main'))
        top.appendChild(head)
        const subtitle = repo.slug || repo.name || ''
        if (subtitle) top.appendChild(createEl('p', 'mono muted', subtitle))
        if (repo.latest?.manifest) {
          top.appendChild(createEl('p', 'mono muted', `${repo.latest.manifest.slice(0, 22)}…`))
        }
        card.appendChild(top)

        const target = {
          title: repo.title ?? repo.slug ?? repo.name ?? 'Scape',
          slug: repo.slug || repo.name || undefined,
          releaseId: repo.latest?.id || undefined,
          manifest: repo.latest?.manifest || undefined,
        }
        const canOpen = Boolean(repo.latest?.packageUrl || repo.latest?.manifest || target.slug)

        const actions = createEl('div', 'scape-card-actions')
        const playBtn = createEl('button', 'btn btn-primary', 'Play')
        playBtn.type = 'button'
        playBtn.disabled = !canOpen
        playBtn.addEventListener('click', () => void playExploreTarget(target))

        const inspectBtn = createEl('button', 'btn btn-secondary', 'Inspect')
        inspectBtn.type = 'button'
        inspectBtn.disabled = !canOpen
        inspectBtn.addEventListener('click', () => void inspectExploreTarget(target))

        actions.appendChild(playBtn)
        actions.appendChild(inspectBtn)
        card.appendChild(actions)
        devCatalogGrid.appendChild(card)
      }
    }
  }
}

/* ── Space 2: Library (Subscribed Venue Channels + Local Lockfile Attribution) ── */

function setLibraryMode(mode) {
  $('library-browse-view')?.classList.toggle('hidden', mode !== 'browse')
  $('library-inspector-view')?.classList.toggle('hidden', mode !== 'inspect')
}

function updateLibraryFilterPills() {
  document.querySelectorAll('[data-lib-kind]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.libKind === libraryKindFilter)
  })
}

function openPackageInspector(pkg) {
  inspectedPackage = pkg
  setLibraryMode('inspect')

  $('lib-insp-eyebrow').textContent = `${kindDisplayLabel(pkg.kind)} · Package Inspector`
  $('lib-insp-title').textContent = pkg.title || pkg.name
  $('lib-insp-slug').textContent = pkg.name
  $('lib-insp-desc').textContent = pkg.description || 'No description provided.'
  $('lib-insp-cmd').textContent = pkg.installCommand || `xpscapes pkg add ${pkg.name}`

  const badges = $('lib-insp-badges')
  clearChildren(badges)
  badges.appendChild(createEl('span', 'badge badge-kind', kindDisplayLabel(pkg.kind)))
  badges.appendChild(createEl('span', 'badge', `v${pkg.version}`))
  if (pkg.runtime) badges.appendChild(createEl('span', 'badge', pkg.runtime))
  badges.appendChild(createEl('span', 'badge', pkg.license))
  if (pkg.installed) badges.appendChild(createEl('span', 'badge', 'Locked in Studio folder'))
  if (pkg.venueTitle) badges.appendChild(createEl('span', 'badge', pkg.venueTitle))

  const attrEl = $('lib-insp-attribution')
  clearChildren(attrEl)
  const primaryRow = createEl('div', 'list-item')
  const primaryMain = createEl('div', 'list-item-main')
  primaryMain.appendChild(createEl('span', 'list-item-title', pkg.attribution?.author || 'Independent Creator'))
  primaryMain.appendChild(
    createEl(
      'span',
      'muted',
      pkg.attribution?.person ? `${pkg.license} · ${pkg.attribution.person}` : `License: ${pkg.license}`,
    ),
  )
  primaryRow.appendChild(primaryMain)
  attrEl.appendChild(primaryRow)

  const sources = Array.isArray(pkg.attribution?.sources) ? pkg.attribution.sources : []
  for (const src of sources) {
    const row = createEl('div', 'list-item')
    const main = createEl('div', 'list-item-main')
    main.appendChild(createEl('span', 'list-item-title', src.label))
    main.appendChild(createEl('span', 'muted', src.author ? `${src.author} · ${src.license}` : src.license))
    row.appendChild(main)
    const safeUrl = safeHttpsLink(src.url)
    if (safeUrl) {
      const link = createEl('a', 'ext-link', 'Source ↗')
      link.href = safeUrl
      link.target = '_blank'
      link.rel = 'noreferrer'
      row.appendChild(link)
    }
    attrEl.appendChild(row)
  }

  const refsEl = $('lib-insp-references')
  clearChildren(refsEl)
  const refs = Array.isArray(pkg.references) ? pkg.references : []
  if (!refs.length) {
    refsEl.appendChild(createEl('div', 'empty-inline', 'No external references declared in this package.'))
  } else {
    for (const ref of refs) {
      const row = createEl('div', 'list-item')
      const main = createEl('div', 'list-item-main')
      main.appendChild(createEl('span', 'list-item-title', ref.title))
      const metaParts = [ref.kind]
      if (ref.publisher) metaParts.push(ref.publisher)
      if (ref.notes) metaParts.push(ref.notes)
      if (ref.ref) metaParts.push(ref.ref)
      main.appendChild(createEl('span', 'muted', metaParts.join(' · ')))
      row.appendChild(main)
      if (ref.kind !== 'package') {
        const safeUrl = safeHttpsLink(ref.url)
        if (safeUrl) {
          const link = createEl('a', 'ext-link', 'Open ↗')
          link.href = safeUrl
          link.target = '_blank'
          link.rel = 'noreferrer'
          row.appendChild(link)
        }
      }
      refsEl.appendChild(row)
    }
  }

  const pinsEl = $('lib-insp-pins')
  clearChildren(pinsEl)
  const pinPairs = [
    ['Install Reference', pkg.installRef || pkg.name],
    ['Package ID', pkg.pkgId || '—'],
    ['Release Statement', pkg.releaseId || '—'],
    ['Tree Digest', pkg.tree || '—'],
    ['Manifest Digest', pkg.manifestDigest || '—'],
  ]
  for (const [label, value] of pinPairs) {
    const cell = createEl('div', 'kv-cell')
    cell.appendChild(createEl('span', 'stat-label', label))
    cell.appendChild(createEl('span', 'mono', value))
    pinsEl.appendChild(cell)
  }
}

function renderLibraryGrid() {
  const data = latestLibrary
  const grid = $('library-packages-grid')
  if (!grid) return
  clearChildren(grid)

  if (!data) {
    grid.appendChild(createEl('div', 'empty-card', 'Loading Library…'))
    return
  }

  const combined = libraryKindFilter === 'installed' ? [...data.installed] : [...data.installed, ...data.available]
  const seen = new Set()
  const deduped = []
  for (const pkg of combined) {
    const key = `${pkg.name}:${pkg.version}:${pkg.installed ? 'i' : 'a'}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(pkg)
  }

  const needle = librarySearchQuery.trim().toLowerCase()
  const filtered = deduped.filter((pkg) => {
    if (libraryKindFilter !== 'all' && libraryKindFilter !== 'installed' && pkg.kind !== libraryKindFilter) {
      return false
    }
    if (!needle) return true
    const hay = [
      pkg.title,
      pkg.name,
      pkg.description,
      pkg.license,
      pkg.attribution?.author || '',
      pkg.venueTitle || '',
      ...(pkg.tags || []),
    ]
      .join(' ')
      .toLowerCase()
    return hay.includes(needle)
  })

  if (!filtered.length) {
    grid.appendChild(
      createEl(
        'div',
        'empty-card',
        deduped.length === 0
          ? 'No packages locked in your active Studio folder or published in this Venue channel yet. Scaffold one with: xpscapes pkg init --kind skill'
          : 'No packages match your current filter.',
      ),
    )
    return
  }

  for (const pkg of filtered) {
    const card = createEl('div', 'card scape-card')
    const top = createEl('div', '')
    const badges = createEl('div', 'pill-wrap')
    badges.appendChild(createEl('span', 'badge badge-kind', kindDisplayLabel(pkg.kind)))
    badges.appendChild(createEl('span', 'badge', `v${pkg.version}`))
    badges.appendChild(createEl('span', 'badge', pkg.license))
    if (pkg.installed) badges.appendChild(createEl('span', 'badge', 'Installed'))
    top.appendChild(badges)

    top.appendChild(createEl('h3', '', pkg.title || pkg.name))
    top.appendChild(createEl('p', 'mono muted', pkg.name))
    if (pkg.description) top.appendChild(createEl('p', 'muted', pkg.description))
    top.appendChild(
      createEl(
        'p',
        'muted',
        `By ${pkg.attribution?.author || 'Creator'}${pkg.venueTitle ? ` · ${pkg.venueTitle}` : ''}`,
      ),
    )
    card.appendChild(top)

    const actions = createEl('div', 'scape-card-actions')
    const inspectBtn = createEl('button', 'btn btn-primary', 'Inspect')
    inspectBtn.type = 'button'
    inspectBtn.addEventListener('click', () => openPackageInspector(pkg))

    const copyBtn = createEl('button', 'btn btn-secondary', 'Copy CLI')
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => void copyTextToClipboard(pkg.installCommand, 'Copied pkg add command.'))

    actions.appendChild(inspectBtn)
    actions.appendChild(copyBtn)
    card.appendChild(actions)
    grid.appendChild(card)
  }
}

async function loadLibrary() {
  try {
    const data = await requestJson('/api/desktop/library')
    latestLibrary = data
    const meta = $('library-source-meta')
    if (meta) {
      meta.textContent = `${data.label}${data.activeNodeUrl ? ` · ${data.activeNodeUrl}` : ''} · ${data.installed.length} locked · ${data.available.length} from channels`
    }

    const attrCard = $('library-attribution-card')
    const attrSummary = $('library-attribution-summary')
    const installedCount = $('library-installed-count')
    const rollup = data.attributions
    const hasRollup =
      rollup &&
      (rollup.creators.length > 0 ||
        rollup.licenses.length > 0 ||
        rollup.references.length > 0 ||
        data.installed.length > 0)
    if (attrCard && attrSummary) {
      attrCard.classList.toggle('hidden', !hasRollup)
      if (installedCount) installedCount.textContent = `${data.installed.length} locked`
      clearChildren(attrSummary)
      if (hasRollup) {
        const creatorsTile = createEl('div', 'stat-cell')
        creatorsTile.appendChild(createEl('span', 'stat-label', 'Credited Creators'))
        creatorsTile.appendChild(
          createEl('span', 'muted', rollup.creators.length ? rollup.creators.map((c) => c.author).join(', ') : '—'),
        )
        const licensesTile = createEl('div', 'stat-cell')
        licensesTile.appendChild(createEl('span', 'stat-label', 'Licenses'))
        licensesTile.appendChild(createEl('span', 'mono', rollup.licenses.length ? rollup.licenses.join(', ') : '—'))
        const refsTile = createEl('div', 'stat-cell')
        refsTile.appendChild(createEl('span', 'stat-label', 'Sources & References'))
        refsTile.appendChild(createEl('span', 'stat-value', String(rollup.sources.length + rollup.references.length)))
        attrSummary.appendChild(creatorsTile)
        attrSummary.appendChild(licensesTile)
        attrSummary.appendChild(refsTile)
      }
    }

    renderLibraryGrid()
  } catch (error) {
    const grid = $('library-packages-grid')
    if (grid) {
      clearChildren(grid)
      grid.appendChild(
        createEl('div', 'empty-card', error instanceof Error ? error.message : 'Could not load Library.'),
      )
    }
  }
}

/* ── Space 3: Prompts (Local Notebook + Channel Prompts + 1-Click Studio Try Handoff) ── */

function renderStudioTryBanner(handoff) {
  const banner = $('studio-try-banner')
  if (!banner) return
  if (!handoff || !handoff.text) {
    banner.classList.add('hidden')
    return
  }
  banner.classList.remove('hidden')
  $('studio-try-title').textContent = handoff.title || 'Fresh Scape from Prompt'
  $('studio-try-text').textContent = handoff.text
  const skillsWrap = $('studio-try-skills')
  clearChildren(skillsWrap)
  const refs = [...(handoff.skills || []), ...(handoff.packages || [])]
  for (const ref of refs) {
    skillsWrap.appendChild(createEl('span', 'badge mono', ref))
  }
}

async function stagePromptTry(payload) {
  try {
    const res = await requestJson('/api/desktop/prompts/try', {
      method: 'POST',
      body: payload,
    })
    renderStudioTryBanner(res.activeTry)
    if (latestStatus) latestStatus.activeTryPrompt = res.activeTry
    setSpace('studio')
    showToast('Prompt staged in Studio — start or open Studio to build from scratch.')
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not stage prompt.')
  }
}

function renderPromptCard(item) {
  const card = createEl('div', 'card scape-card')
  const top = createEl('div', '')
  const head = createEl('div', 'card-head')
  const badges = createEl('div', 'pill-wrap')
  badges.appendChild(createEl('span', 'badge badge-kind', item.source === 'local' ? item.visibility : 'Channel'))
  if (item.channelTitle) badges.appendChild(createEl('span', 'badge', item.channelTitle))
  head.appendChild(badges)
  if (item.source === 'local') {
    const delBtn = createEl('button', 'btn btn-secondary', 'Delete')
    delBtn.type = 'button'
    delBtn.addEventListener('click', () => void deleteLocalPrompt(item.id))
    head.appendChild(delBtn)
  }
  top.appendChild(head)

  if (item.title) top.appendChild(createEl('h3', '', item.title))
  top.appendChild(createEl('p', 'prompt-body', item.text))

  const refs = [...(item.skills || []), ...(item.packages || [])]
  if (refs.length) {
    const refWrap = createEl('div', 'pill-wrap')
    for (const ref of refs) refWrap.appendChild(createEl('span', 'badge mono', ref))
    top.appendChild(refWrap)
  }

  if (Array.isArray(item.tags) && item.tags.length) {
    const tagWrap = createEl('div', 'pill-wrap')
    for (const tag of item.tags) tagWrap.appendChild(createEl('span', 'badge', `#${tag}`))
    top.appendChild(tagWrap)
  }
  card.appendChild(top)

  const actions = createEl('div', 'scape-card-actions')
  const tryBtn = createEl('button', 'btn btn-primary', 'Try')
  tryBtn.type = 'button'
  tryBtn.addEventListener('click', () => {
    void stagePromptTry({
      id: item.id,
      title: item.title || undefined,
      text: item.text,
      skills: item.skills || [],
      packages: item.packages || [],
    })
  })
  actions.appendChild(tryBtn)

  if (item.attachment?.slug || item.attachment?.release) {
    const playBtn = createEl('button', 'btn btn-secondary', 'Play Scape')
    playBtn.type = 'button'
    playBtn.addEventListener('click', () => {
      void playExploreTarget({
        title: item.attachment.title || item.title || 'Attached Scape',
        slug: item.attachment.slug || undefined,
        releaseId: item.attachment.release || undefined,
        manifest: item.attachment.manifest || undefined,
      })
    })
    actions.appendChild(playBtn)
  }

  card.appendChild(actions)
  return card
}

async function loadPrompts() {
  try {
    const data = await requestJson('/api/desktop/prompts')
    latestPrompts = data
    renderStudioTryBanner(data.activeTry ?? null)

    const localGrid = $('prompts-local-grid')
    if (localGrid) {
      clearChildren(localGrid)
      if (!data.local.length) {
        localGrid.appendChild(
          createEl('div', 'empty-card', 'No saved prompts yet. Draft one above and save or click Try.'),
        )
      } else {
        for (const item of data.local) localGrid.appendChild(renderPromptCard(item))
      }
    }

    const channelMeta = $('prompts-channel-meta')
    if (channelMeta) {
      channelMeta.textContent = `${data.label}${data.activeNodeUrl ? ` · ${data.activeNodeUrl}` : ''} · ${data.channel.length} prompts`
    }

    const channelGrid = $('prompts-channel-grid')
    if (channelGrid) {
      clearChildren(channelGrid)
      if (!data.channel.length) {
        channelGrid.appendChild(createEl('div', 'empty-card', 'No signed prompts published in this Venue channel yet.'))
      } else {
        for (const item of data.channel) channelGrid.appendChild(renderPromptCard(item))
      }
    }
  } catch (error) {
    const channelGrid = $('prompts-channel-grid')
    if (channelGrid) {
      clearChildren(channelGrid)
      channelGrid.appendChild(
        createEl('div', 'empty-card', error instanceof Error ? error.message : 'Could not load Prompts.'),
      )
    }
  }
}

async function deleteLocalPrompt(id) {
  try {
    await requestJson(`/api/desktop/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' })
    showToast('Removed prompt from local notebook.')
    await loadPrompts()
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not delete prompt.')
  }
}

async function openStudioFolder(folderPath) {
  try {
    await requestJson('/api/desktop/studio/open', { method: 'POST', body: { path: folderPath } })
    $('studio-open-form')?.classList.add('hidden')
    await loadStatus()
    showToast('Opened Scape folder.')
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not open folder.')
  }
}

async function startLiveStudio(restart = false) {
  const toggleBtn = $('studio-toggle-btn')
  const heroBtn = $('studio-hero-start-btn')
  const reloadBtn = $('studio-reload-folder-btn')
  if (toggleBtn) toggleBtn.disabled = true
  if (heroBtn) {
    heroBtn.disabled = true
    heroBtn.textContent = 'Starting Live Studio…'
  }
  if (reloadBtn) reloadBtn.disabled = true

  try {
    if (restart) studioFrameLoadedUrl = null
    await requestJson('/api/desktop/studio/start', { method: 'POST', body: { restart } })
    await loadStatus()
    showToast(restart ? 'Live Studio reloaded on active folder.' : 'Live Studio is running.')
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not start Live Studio.')
  } finally {
    if (toggleBtn) {
      toggleBtn.disabled = Boolean(
        latestStatus?.studio?.studioServer?.running && !latestStatus?.studio?.studioServer?.managed,
      )
    }
    if (heroBtn) {
      heroBtn.disabled = false
      heroBtn.textContent = 'Start Live Studio'
    }
    if (reloadBtn) reloadBtn.disabled = false
  }
}

async function stopLiveStudio() {
  const toggleBtn = $('studio-toggle-btn')
  if (toggleBtn) toggleBtn.disabled = true
  try {
    await requestJson('/api/desktop/studio/stop', { method: 'POST', body: {} })
    await loadStatus()
    showToast('Live Studio stopped.')
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not stop Live Studio.')
  } finally {
    if (toggleBtn) toggleBtn.disabled = false
  }
}

async function toggleLocalNode() {
  const btn = $('local-node-toggle-btn')
  btn.disabled = true
  try {
    const isRunning = Boolean(latestStatus?.localNode?.running)
    if (isRunning) {
      await requestJson('/api/desktop/local-node/stop', { method: 'POST', body: {} })
      showToast('Built-in Local Node stopped.')
    } else {
      await requestJson('/api/desktop/local-node/start', {
        method: 'POST',
        body: { engine: selectedLocalNodeEngine },
      })
      showToast(
        `Built-in Local Node (${selectedLocalNodeEngine === 'rust' ? 'Rust version' : 'TypeScript version'}) running.`,
      )
    }
    await loadStatus()
    await loadExplore()
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Local Node toggle failed.')
  } finally {
    btn.disabled = false
  }
}

async function selectLocalNodeEngine(engine) {
  selectedLocalNodeEngine = engine
  $('engine-select-ts')?.classList.toggle('is-active', engine === 'typescript')
  $('engine-select-rs')?.classList.toggle('is-active', engine === 'rust')

  if (latestStatus?.localNode?.running && latestStatus.localNode.engine !== engine) {
    try {
      await requestJson('/api/desktop/local-node/start', {
        method: 'POST',
        body: { engine },
      })
      await loadStatus()
      await loadExplore()
      showToast(`Switched Local Node to ${engine === 'rust' ? 'Rust version' : 'TypeScript version'}.`)
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not switch Local Node version.')
      await loadStatus()
    }
  }
}

async function switchNodeMode(mode, customUrl) {
  try {
    await requestJson('/api/desktop/node-mode', {
      method: 'POST',
      body: customUrl !== undefined ? { mode, customUrl } : { mode },
    })
    await loadStatus()
    await loadExplore()
    showToast(`Switched network to ${mode}.`)
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not switch network mode.')
  }
}

async function runBenchmark() {
  const btn = $('benchmark-run-btn')
  btn.disabled = true
  btn.textContent = 'Running…'
  try {
    const result = await requestJson('/api/desktop/benchmark', { method: 'POST', body: { iterations: 25 } })
    $('bench-ts-p50').textContent = `${result.typescript.total.p50Ms} ms`
    $('bench-ts-p95').textContent = `${result.typescript.total.p95Ms} ms`
    $('bench-ts-ops').textContent = `${result.typescript.total.opsPerSec}/s`
    $('bench-ts-detail').textContent =
      `pack p50 ${result.typescript.pack.p50Ms} ms · parse+eval p50 ${result.typescript.parseEval.p50Ms} ms · ${result.fileCount} files (${result.packageBytes} B)`

    if (result.rust.available) {
      $('bench-rs-dot').classList.add('is-live')
      $('bench-rs-dot').classList.remove('is-warn')
      $('bench-rs-status').textContent = 'Measured'
      $('bench-rs-p50').textContent = result.rust.parsed.p50Ms !== null ? `${result.rust.parsed.p50Ms} ms` : '—'
      $('bench-rs-p95').textContent = result.rust.parsed.p95Ms !== null ? `${result.rust.parsed.p95Ms} ms` : '—'
      $('bench-rs-speedup').textContent =
        result.comparison.rustSpeedupVsTsP50 !== null ? `${result.comparison.rustSpeedupVsTsP50}x` : '—'
      $('bench-rs-detail').textContent = `Binary · ${result.rust.binaryPath}`
    } else if (result.rust.error) {
      $('bench-rs-dot').classList.remove('is-live')
      $('bench-rs-dot').classList.add('is-warn')
      $('bench-rs-status').textContent = 'Error'
      $('bench-rs-p50').textContent = '—'
      $('bench-rs-p95').textContent = '—'
      $('bench-rs-speedup').textContent = '—'
      $('bench-rs-detail').textContent = `Error · ${result.rust.error}`
    } else {
      $('bench-rs-dot').classList.remove('is-live')
      $('bench-rs-dot').classList.remove('is-warn')
      $('bench-rs-status').textContent = 'Not compiled'
      $('bench-rs-p50').textContent = '—'
      $('bench-rs-p95').textContent = '—'
      $('bench-rs-speedup').textContent = '—'
      $('bench-rs-detail').textContent = `Build hint · ${result.rust.buildHint}`
    }

    const manifestLine = $('bench-manifest-line')
    manifestLine.textContent = `${result.scapeTitle} · manifest ${result.manifestDigest}`
    manifestLine.classList.remove('hidden')
    showToast('Benchmark complete.')
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Benchmark failed.')
  } finally {
    btn.disabled = false
    btn.textContent = 'Run Benchmark'
  }
}

function wireEvents() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const space = btn.dataset.space
      if (space) setSpace(space)
    })
  })

  $('rail-node-pill')?.addEventListener('click', () => setSpace('node'))

  // Space 1: Explore (Curated Venues), Local .scape File, Player Stage, Inspector
  $('explore-refresh-btn')?.addEventListener('click', () => void loadExplore())
  $('explore-open-local-btn')?.addEventListener('click', () => {
    const input = $('explore-local-file-input')
    if (input) {
      input.value = ''
      input.click()
    }
  })
  $('explore-local-file-input')?.addEventListener('change', (event) => {
    const file = event.target?.files?.[0]
    if (file) void playLocalScapeFile(file)
  })
  $('explore-player-back-btn')?.addEventListener('click', () => closeExplorePlayer())
  $('explore-player-inspect-btn')?.addEventListener('click', () => {
    if (activeExploreTarget) {
      cancelPlayerHandoff()
      const mount = $('explore-player-mount')
      if (mount) clearChildren(mount)
      void inspectExploreTarget(activeExploreTarget)
    }
  })
  $('inspector-back-btn')?.addEventListener('click', () => setExploreMode('browse'))
  $('inspector-play-btn')?.addEventListener('click', () => {
    if (activeExploreTarget) void playExploreTarget(activeExploreTarget)
  })

  // Space 2: Library filter pills, search, and inspector controls
  $('library-refresh-btn')?.addEventListener('click', () => void loadLibrary())
  document.querySelectorAll('[data-lib-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      libraryKindFilter = btn.dataset.libKind || 'all'
      updateLibraryFilterPills()
      renderLibraryGrid()
    })
  })
  $('library-search-input')?.addEventListener('input', (event) => {
    librarySearchQuery = event.target?.value ?? ''
    renderLibraryGrid()
  })
  $('lib-insp-back-btn')?.addEventListener('click', () => setLibraryMode('browse'))
  $('lib-insp-copy-btn')?.addEventListener('click', () => {
    if (inspectedPackage) {
      void copyTextToClipboard(inspectedPackage.installCommand, 'Copied pkg add command.')
    }
  })

  // Space 3: Prompts notebook & 1-click Studio Try handoff
  $('prompts-refresh-btn')?.addEventListener('click', () => void loadPrompts())
  document.querySelectorAll('[data-prompt-vis]').forEach((btn) => {
    btn.addEventListener('click', () => {
      promptVisibility = btn.dataset.promptVis || 'private'
      document.querySelectorAll('[data-prompt-vis]').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.promptVis === promptVisibility)
      })
    })
  })
  $('prompt-composer-form')?.addEventListener('submit', async (event) => {
    event.preventDefault()
    const errEl = $('prompt-form-error')
    errEl?.classList.add('hidden')
    const title = $('prompt-title-input')?.value.trim() || undefined
    const text = $('prompt-text-input')?.value ?? ''
    const tagsRaw = $('prompt-tags-input')?.value ?? ''
    const skillsRaw = $('prompt-skills-input')?.value ?? ''
    try {
      await requestJson('/api/desktop/prompts', {
        method: 'POST',
        body: {
          title,
          text,
          tags: tagsRaw ? tagsRaw.split(/[,\s]+/).filter(Boolean) : [],
          skills: skillsRaw
            ? skillsRaw
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : [],
          visibility: promptVisibility,
        },
      })
      if ($('prompt-title-input')) $('prompt-title-input').value = ''
      if ($('prompt-text-input')) $('prompt-text-input').value = ''
      if ($('prompt-tags-input')) $('prompt-tags-input').value = ''
      if ($('prompt-skills-input')) $('prompt-skills-input').value = ''
      showToast('Prompt saved to local notebook.')
      await loadPrompts()
    } catch (error) {
      if (errEl) {
        errEl.textContent = error instanceof Error ? error.message : 'Could not save prompt.'
        errEl.classList.remove('hidden')
      }
    }
  })
  $('prompt-try-draft-btn')?.addEventListener('click', () => {
    const text = $('prompt-text-input')?.value.trim() ?? ''
    if (!text) {
      showToast('Write a prompt first to try it in Studio.')
      $('prompt-text-input')?.focus()
      return
    }
    const title = $('prompt-title-input')?.value.trim() || undefined
    const skillsRaw = $('prompt-skills-input')?.value ?? ''
    void stagePromptTry({
      title,
      text,
      skills: skillsRaw
        ? skillsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    })
  })

  // Space 4: Studio Try Banner actions
  $('studio-try-copy-btn')?.addEventListener('click', () => {
    const text = latestStatus?.activeTryPrompt?.text || latestPrompts?.activeTry?.text || ''
    if (text) void copyTextToClipboard(text, 'Prompt copied.')
  })
  $('studio-try-open-btn')?.addEventListener('click', () => {
    if (!latestStatus?.studio?.studioServer?.running) {
      void startLiveStudio(false)
    } else {
      showToast('Live Studio is ready below.')
    }
  })
  $('studio-try-dismiss-btn')?.addEventListener('click', async () => {
    try {
      await requestJson('/api/desktop/prompts/try', { method: 'DELETE' })
      renderStudioTryBanner(null)
      if (latestStatus) latestStatus.activeTryPrompt = null
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not dismiss prompt banner.')
    }
  })

  // Space 2: Embedded Live Studio & Folder Switcher
  $('studio-folder-select')?.addEventListener('change', (event) => {
    const value = event.target?.value
    if (value) void openStudioFolder(value)
  })
  $('studio-open-toggle-btn')?.addEventListener('click', () => {
    const form = $('studio-open-form')
    if (!form) return
    form.classList.toggle('hidden')
    if (!form.classList.contains('hidden')) $('studio-folder-input')?.focus()
  })
  $('studio-open-cancel-btn')?.addEventListener('click', () => {
    $('studio-open-form')?.classList.add('hidden')
  })
  $('studio-open-form')?.addEventListener('submit', (event) => {
    event.preventDefault()
    const value = $('studio-folder-input').value.trim()
    if (value) void openStudioFolder(value)
  })
  $('studio-toggle-btn')?.addEventListener('click', () => {
    if (latestStatus?.studio?.studioServer?.running) {
      void stopLiveStudio()
    } else {
      void startLiveStudio(false)
    }
  })
  $('studio-hero-start-btn')?.addEventListener('click', () => void startLiveStudio(false))
  $('studio-reload-folder-btn')?.addEventListener('click', () => void startLiveStudio(true))
  $('studio-pack-btn')?.addEventListener('click', async () => {
    try {
      const packed = await requestJson('/api/desktop/studio/pack-active', { method: 'POST', body: {} })
      const notice = $('studio-pack-result')
      notice.textContent = `Verified pack · ${packed.title} · ${packed.manifestDigest} (${packed.packageBytes} bytes)`
      notice.classList.remove('hidden')
      showToast('Scape packed & hashed.')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Pack failed.')
    }
  })

  // Space 5: Settings & Node + Developer & Advanced drawer
  $('engine-select-ts')?.addEventListener('click', () => void selectLocalNodeEngine('typescript'))
  $('engine-select-rs')?.addEventListener('click', () => void selectLocalNodeEngine('rust'))
  $('local-node-toggle-btn')?.addEventListener('click', () => void toggleLocalNode())

  $('dev-advanced-toggle-btn')?.addEventListener('click', () => {
    const panel = $('dev-advanced-panel')
    const btn = $('dev-advanced-toggle-btn')
    if (!panel || !btn) return
    const nextOpen = panel.classList.contains('hidden')
    panel.classList.toggle('hidden', !nextOpen)
    btn.setAttribute('aria-expanded', String(nextOpen))
    btn.textContent = nextOpen ? 'Hide Developer Tools' : 'Show Developer Tools'
  })

  $('dev-catalog-refresh-btn')?.addEventListener('click', () => void loadExplore())

  document.querySelectorAll('.mode-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.nodeMode
      if (mode === 'custom') {
        const customUrl = $('custom-node-input').value.trim()
        if (!customUrl) {
          $('custom-node-input').focus()
          showToast('Enter a custom node URL below and press Use Custom Node.')
          return
        }
        void switchNodeMode('custom', customUrl)
      } else if (mode === 'official' || mode === 'local') {
        void switchNodeMode(mode)
      }
    })
  })

  $('custom-node-form')?.addEventListener('submit', (event) => {
    event.preventDefault()
    const customUrl = $('custom-node-input').value.trim()
    void switchNodeMode('custom', customUrl)
  })

  $('benchmark-run-btn')?.addEventListener('click', () => void runBenchmark())
}

wireEvents()
void Promise.all([loadStatus(), loadExplore()])
