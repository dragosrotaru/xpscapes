const csrf = document.querySelector('meta[name="xp-csrf"]')?.getAttribute('content') ?? ''

let toastTimer = null
let latestStatus = null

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

function setSpace(spaceName) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    const active = btn.dataset.space === spaceName
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  })
  document.querySelectorAll('.space').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `space-${spaceName}`)
  })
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

function renderUnifiedStatus(status) {
  latestStatus = status
  const { activeNode, localNode, vault, studio, engine } = status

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
    railLocalHint.textContent = localNode.running ? `Local Node · 127.0.0.1:${localNode.port}` : 'Local Node · Off'
  }

  // Space 2: Studio
  const activeFolder = studio.activeFolder
  $('studio-active-title').textContent = activeFolder ? activeFolder.title : 'No folder selected'
  $('studio-active-path').textContent = activeFolder ? activeFolder.path : '—'
  $('studio-active-badge').textContent = activeFolder?.valid ? `Pal v${activeFolder.language}` : 'Unconfigured'
  $('studio-entry-count').textContent = String(activeFolder?.entryCount ?? 0)
  $('studio-media-count').textContent = String(activeFolder?.mediaCount ?? 0)
  $('studio-rig-state').textContent = activeFolder?.hasRig ? 'rig.pal active' : 'Standard'

  const studioDot = $('studio-server-dot')
  studioDot.classList.toggle('is-live', Boolean(studio.studioServer.running))
  $('studio-server-state').textContent = studio.studioServer.running ? 'Live' : 'Not running'
  $('studio-server-url').textContent = studio.studioServer.url
  $('studio-open-link').href = studio.studioServer.url
  $('studio-output-link').href = studio.studioServer.outputUrl
  $('studio-remote-link').href = studio.studioServer.remoteUrl
  const viewerLink = $('studio-viewer-link')
  if (viewerLink) {
    viewerLink.href = studio.viewerUrl
    viewerLink.classList.toggle('hidden', !studio.viewerAvailable)
  }

  const foldersList = $('studio-folders-list')
  clearChildren(foldersList)
  if (!studio.folders.length) {
    foldersList.appendChild(createEl('div', 'empty-inline', 'No recent local Scape folders yet.'))
  } else {
    for (const folder of studio.folders) {
      const row = createEl('div', 'list-item')
      const main = createEl('div', 'list-item-main')
      main.appendChild(createEl('span', 'list-item-title', folder.title))
      main.appendChild(createEl('span', 'mono muted', folder.path))
      row.appendChild(main)
      const isCurrent = activeFolder && activeFolder.path === folder.path
      const actionBtn = createEl(
        'button',
        isCurrent ? 'btn btn-primary' : 'btn btn-secondary',
        isCurrent ? 'Active' : 'Open',
      )
      actionBtn.type = 'button'
      actionBtn.disabled = Boolean(isCurrent)
      actionBtn.addEventListener('click', () => {
        void openStudioFolder(folder.path)
      })
      row.appendChild(actionBtn)
      foldersList.appendChild(row)
    }
  }

  // Space 3: Vault
  $('vault-identity-name').textContent =
    vault.identity.displayName ?? (vault.identity.initialized ? 'Unnamed Identity' : 'Not initialized yet')
  $('vault-identity-person').textContent = vault.identity.person ?? 'Set up or import your local key log in Vault.'
  $('vault-identity-state').textContent = vault.identity.initialized ? 'Verified' : 'Setup needed'
  $('vault-identity-dot').classList.toggle('is-live', Boolean(vault.identity.initialized))
  if (vault.identity.displayName && !$('vault-display-name-input').value) {
    $('vault-display-name-input').value = vault.identity.displayName
  }

  $('vault-lock-state').textContent = vault.vault.unlocked
    ? 'Unlocked'
    : vault.vault.initialized
      ? 'Locked'
      : 'Not created'
  $('vault-lock-dot').classList.toggle('is-live', Boolean(vault.vault.unlocked))
  $('vault-item-count').textContent = String(vault.vault.itemCount)
  $('vault-people-count').textContent = String(vault.contactsCount)
  $('vault-inbox-count').textContent = String(vault.inboxOfferCount)
  $('vault-home-path').textContent = vault.homeDir

  // Space 4: Local Node & Engine
  const localDot = $('local-node-dot')
  localDot.classList.toggle('is-live', Boolean(localNode.running))
  $('local-node-headline').textContent = localNode.running
    ? `Built-in Local Node · Running on 127.0.0.1:${localNode.port}`
    : 'Built-in Local Node · Off'
  $('local-node-subline').textContent = localNode.running
    ? `Serving xpscapes-node@1 locally at ${localNode.url}. Data stored in ${localNode.dataDir}.`
    : `Starts an embedded loopback node on 127.0.0.1:${localNode.configuredPort} for hosting repos, Curated Venues, and encrypted Vault backups locally.`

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

  // Active mode buttons
  $('active-mode-badge').textContent = activeNode.label
  document.querySelectorAll('.mode-option').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.nodeMode === activeNode.mode)
  })
  const customInput = $('custom-node-input')
  if (activeNode.customNodeUrl && customInput && document.activeElement !== customInput) {
    customInput.value = activeNode.customNodeUrl
  }

  // Engine availability
  $('bench-ts-runtime').textContent = engine.typescript.runtime
  $('bench-rs-dot').classList.toggle('is-live', Boolean(engine.rust.available))
  $('bench-rs-status').textContent = engine.rust.available ? 'Built' : 'Not compiled'
  if (!engine.rust.available) {
    $('bench-rs-detail').textContent = `Optional native engine · build with: ${engine.rust.buildHint}`
  }
}

async function loadStatus() {
  const status = await requestJson('/api/desktop/status')
  renderUnifiedStatus(status)
  return status
}

async function loadExplore() {
  const data = await requestJson('/api/desktop/explore')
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

  const venuesGrid = $('explore-venues-grid')
  clearChildren(venuesGrid)
  if (!data.venues.length) {
    venuesGrid.appendChild(createEl('div', 'empty-card', 'No Curated Venues published on this node yet.'))
  } else {
    for (const venue of data.venues) {
      const card = createEl('div', 'card')
      const head = createEl('div', 'card-head')
      head.appendChild(createEl('h3', '', venue.title ?? venue.venue ?? venue.id ?? 'Curated Venue'))
      const itemCount = Array.isArray(venue.items) ? venue.items.length : 0
      const badgeLabel = itemCount > 0 ? `${venue.status ?? 'active'} · ${itemCount} works` : (venue.status ?? 'active')
      head.appendChild(createEl('span', 'badge', badgeLabel))
      card.appendChild(head)
      if (venue.description) card.appendChild(createEl('p', 'muted', venue.description))
      venuesGrid.appendChild(card)
    }
  }

  const scapesGrid = $('explore-scapes-grid')
  clearChildren(scapesGrid)
  if (!data.repos.length) {
    scapesGrid.appendChild(createEl('div', 'empty-card', 'No public Scapes listed on this node yet.'))
  } else {
    for (const repo of data.repos) {
      const card = createEl('div', 'card')
      const head = createEl('div', 'card-head')
      head.appendChild(createEl('h3', '', repo.title ?? repo.name ?? 'Scape'))
      head.appendChild(createEl('span', 'badge', repo.releaseBranch ?? 'main'))
      card.appendChild(head)
      if (repo.name) card.appendChild(createEl('p', 'mono muted', repo.name))
      scapesGrid.appendChild(card)
    }
  }
}

async function loadVaultLists() {
  const [published, backups] = await Promise.all([
    requestJson('/vault-api/api/scapes/published').catch(() => ({ projects: [] })),
    requestJson('/vault-api/api/backup/list').catch(() => ({ backups: [] })),
  ])

  const projects = Array.isArray(published.projects) ? published.projects : []
  $('vault-published-count').textContent = String(projects.length)
  const pubList = $('vault-published-list')
  clearChildren(pubList)
  if (!projects.length) {
    pubList.appendChild(createEl('div', 'empty-inline', 'No published Scapes tracked yet.'))
  } else {
    for (const proj of projects) {
      const row = createEl('div', 'list-item')
      const main = createEl('div', 'list-item-main')
      main.appendChild(createEl('span', 'list-item-title', proj.repo ?? proj.project ?? 'Scape'))
      main.appendChild(createEl('span', 'mono muted', proj.nodeUrl ?? ''))
      row.appendChild(main)
      pubList.appendChild(row)
    }
  }

  const backupItems = Array.isArray(backups.backups) ? backups.backups : []
  $('vault-backups-count').textContent = String(backupItems.length)
  const bList = $('vault-backups-list')
  clearChildren(bList)
  if (!backupItems.length) {
    bList.appendChild(createEl('div', 'empty-inline', 'No local snapshots yet.'))
  } else {
    for (const item of backupItems) {
      const row = createEl('div', 'list-item')
      const main = createEl('div', 'list-item-main')
      main.appendChild(createEl('span', 'list-item-title', item.name ?? 'Snapshot'))
      main.appendChild(createEl('span', 'mono muted', item.createdAt ?? ''))
      row.appendChild(main)
      bList.appendChild(row)
    }
  }
}

async function openStudioFolder(folderPath) {
  try {
    await requestJson('/api/desktop/studio/open', { method: 'POST', body: { path: folderPath } })
    await loadStatus()
    showToast('Opened Scape folder.')
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not open folder.')
  }
}

async function toggleLocalNode() {
  const btn = $('local-node-toggle-btn')
  btn.disabled = true
  try {
    const isRunning = Boolean(latestStatus?.localNode?.running)
    const endpoint = isRunning ? '/api/desktop/local-node/stop' : '/api/desktop/local-node/start'
    await requestJson(endpoint, { method: 'POST', body: {} })
    await loadStatus()
    await loadExplore()
    showToast(isRunning ? 'Built-in Local Node stopped.' : 'Built-in Local Node running.')
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Local Node toggle failed.')
  } finally {
    btn.disabled = false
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
  $('explore-refresh-btn')?.addEventListener('click', () => void loadExplore())
  $('studio-refresh-btn')?.addEventListener('click', () => void loadStatus())
  $('vault-refresh-btn')?.addEventListener('click', () => {
    void Promise.all([loadStatus(), loadVaultLists()])
  })

  $('studio-open-form')?.addEventListener('submit', (event) => {
    event.preventDefault()
    const value = $('studio-folder-input').value.trim()
    if (value) void openStudioFolder(value)
  })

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

  $('vault-name-form')?.addEventListener('submit', async (event) => {
    event.preventDefault()
    const displayName = $('vault-display-name-input').value.trim()
    try {
      await requestJson('/vault-api/api/identity/config', {
        method: 'POST',
        body: { displayName },
      })
      await loadStatus()
      showToast('Display name saved.')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not update display name.')
    }
  })

  $('vault-backup-btn')?.addEventListener('click', async () => {
    try {
      await requestJson('/vault-api/api/backup/create', { method: 'POST', body: {} })
      await loadVaultLists()
      showToast('Local backup snapshot created.')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Backup failed.')
    }
  })

  $('local-node-toggle-btn')?.addEventListener('click', () => void toggleLocalNode())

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
void Promise.all([loadStatus(), loadExplore(), loadVaultLists()])
