const csrf = document.querySelector('meta[name="xp-csrf"]')?.getAttribute('content') ?? ''
let vaultSessionToken = ''
let defaultNodeUrl = 'http://127.0.0.1:4180'

function showToast(message) {
  const el = document.getElementById('toast')
  if (!el) return
  el.textContent = message
  el.classList.remove('hidden')
  setTimeout(() => el.classList.add('hidden'), 4500)
}

async function api(path, options = {}) {
  const method = options.method ?? 'GET'
  const headers = { ...(options.headers ?? {}) }
  if (method !== 'GET' && method !== 'HEAD') {
    headers['X-XP-Token'] = csrf
    headers['Content-Type'] = 'application/json'
    if (vaultSessionToken && path.startsWith('/api/vault')) {
      headers['X-XP-Vault-Session'] = vaultSessionToken
    }
  }
  const res = await fetch(path, { ...options, method, headers })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`)
  }
  return data
}

function activateTab(name) {
  for (const btn of document.querySelectorAll('.tab')) {
    btn.classList.toggle('active', btn.dataset.tab === name)
  }
  for (const panel of document.querySelectorAll('.panel')) {
    panel.classList.toggle('active', panel.id === `tab-${name}`)
  }
}

for (const btn of document.querySelectorAll('.tab')) {
  btn.addEventListener('click', () => {
    const name = btn.dataset.tab
    window.location.hash = name
    activateTab(name)
  })
}

function syncHashTab() {
  const h = window.location.hash.replace(/^#/, '')
  if (['identity', 'scapes', 'people', 'inbox', 'vault'].includes(h)) activateTab(h)
}
window.addEventListener('hashchange', syncHashTab)
syncHashTab()

async function refreshIdentity() {
  const [id, doc] = await Promise.all([api('/api/identity'), api('/api/doctor')])
  const strip = document.getElementById('status-strip')
  if (strip) {
    strip.textContent = id.initialized
      ? `Signed in locally as ${id.config.displayName ?? id.person.slice(0, 18)} (${id.hasHardwareKey ? 'Hardware Key' : 'Software Key'})`
      : 'No local key log yet — run xpscapes init or import your key log.'
  }
  if (id.config.defaultNode) defaultNodeUrl = id.config.defaultNode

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

  const docList = document.getElementById('doctor-list')
  if (docList) {
    docList.replaceChildren()
    for (const check of doc.checks) {
      const li = document.createElement('li')
      li.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      const badge = document.createElement('span')
      badge.className = check.status === 'ok' ? 'pill-ok' : 'pill-warn'
      badge.textContent = `[${check.status.toUpperCase()}] `
      title.append(badge, `${check.tool} (${check.found ?? 'missing'})`)
      const detail = document.createElement('div')
      detail.className = 'muted'
      detail.textContent = check.detail
      li.append(title, detail)
      docList.append(li)
    }
  }
}

async function refreshCheckpoints() {
  const { checkpoints } = await api('/api/scapes/checkpoints')
  const el = document.getElementById('checkpoints-list')
  if (!el) return
  el.replaceChildren()
  if (!checkpoints.length) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = 'No accepted Scape checkpoints yet.'
    el.append(empty)
    return
  }
  for (const cp of checkpoints) {
    const div = document.createElement('div')
    div.className = 'item'
    div.textContent = `${cp.project} (${cp.branch}) — seq ${cp.sequence} — ${cp.manifest.slice(0, 24)}...`
    el.append(div)
  }
}

async function refreshContacts() {
  const data = await api('/api/contacts')
  const el = document.getElementById('contacts-list')
  if (!el) return
  el.replaceChildren()
  if (!data.contacts.length) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = 'No contacts saved yet.'
    el.append(empty)
    return
  }
  for (const c of data.contacts) {
    const div = document.createElement('div')
    div.className = 'item'
    const title = document.createElement('div')
    title.className = 'item-title'
    title.textContent = c.vaultPublicKey ? `${c.displayName} · PQ Vault Ready` : c.displayName
    const sub = document.createElement('div')
    sub.className = 'muted'
    sub.textContent = `${c.person} · seq ${c.seq}`
    const btnRow = document.createElement('div')
    btnRow.className = 'row'
    const btn = document.createElement('button')
    btn.className = 'btn'
    btn.type = 'button'
    btn.textContent = 'Record In-Person Meeting'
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
    refreshBtn.textContent = 'Refresh Key Log'
    refreshBtn.addEventListener('click', async () => {
      try {
        const res = await api('/api/contacts/refresh-node', {
          method: 'POST',
          body: JSON.stringify({ nodeUrl: defaultNodeUrl, person: c.person }),
        })
        showToast(
          res.updated
            ? `Updated ${c.displayName}'s key log to seq ${res.contact.seq}.`
            : `${c.displayName}'s key log is already up to date (seq ${res.contact.seq}).`,
        )
        await refreshContacts()
      } catch (err) {
        showToast(err.message)
      }
    })
    btnRow.append(btn, refreshBtn)
    div.append(title, sub, btnRow)
    el.append(div)
  }

  const contactNameMap = new Map((data.contacts ?? []).map((c) => [c.person, c.displayName]))

  const peerSelect = document.getElementById('discovery-peer-select')
  if (peerSelect) {
    const prevValue = peerSelect.value
    peerSelect.replaceChildren()
    const placeholder = document.createElement('option')
    placeholder.value = ''
    placeholder.textContent = data.contacts.length ? 'Select a trusted contact...' : 'Add a contact first...'
    peerSelect.append(placeholder)
    for (const c of data.contacts ?? []) {
      const opt = document.createElement('option')
      opt.value = c.person
      opt.textContent = `${c.displayName} (${c.person.slice(0, 18)}...)`
      peerSelect.append(opt)
    }
    if (prevValue && (data.contacts ?? []).some((c) => c.person === prevValue)) {
      peerSelect.value = prevValue
    }
  }

  const excludeEl = document.getElementById('discovery-exclude-list')
  if (excludeEl) {
    excludeEl.replaceChildren()
    for (const c of data.contacts ?? []) {
      const label = document.createElement('label')
      label.className = 'row'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.name = 'excludePerson'
      cb.value = c.person
      label.append(cb, document.createTextNode(` Exclude ${c.displayName}`))
      excludeEl.append(label)
    }
  }

  const metsEl = document.getElementById('mets-list')
  if (metsEl) {
    metsEl.replaceChildren()
    const withdrawnSet = new Set(data.withdrawnMetIds ?? [])
    for (const m of data.mets ?? []) {
      const div = document.createElement('div')
      div.className = 'item'
      const isWithdrawn = withdrawnSet.has(m.id)
      const subjectLabel = contactNameMap.get(m.met.subject) ?? `${m.met.subject.slice(0, 20)}...`
      const label = document.createElement('div')
      label.textContent = `${m.met.channel} · ${subjectLabel} (${isWithdrawn ? 'withdrawn' : 'active'})`
      const row = document.createElement('div')
      row.className = 'row'
      const copyBtn = document.createElement('button')
      copyBtn.className = 'btn accent'
      copyBtn.type = 'button'
      copyBtn.textContent = 'Copy Receipt'
      copyBtn.addEventListener('click', async () => {
        const receipt = JSON.stringify({ kind: 'met', bytesBase64: m.bytesBase64, signer: m.signer }, null, 2)
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(receipt)
          showToast('Copied signed meeting receipt JSON to clipboard.')
        } else {
          showToast('Signed meeting receipt ready.')
        }
      })
      row.append(copyBtn)
      if (!isWithdrawn) {
        const wBtn = document.createElement('button')
        wBtn.className = 'btn warn'
        wBtn.type = 'button'
        wBtn.textContent = 'Withdraw Record'
        wBtn.addEventListener('click', async () => {
          try {
            await api('/api/contacts/withdraw', { method: 'POST', body: JSON.stringify({ metIds: [m.id] }) })
            showToast('Published salted withdrawal record locally.')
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

  const discEl = document.getElementById('discoveries-list')
  if (discEl) {
    discEl.replaceChildren()
    for (const d of data.discoveries ?? []) {
      const div = document.createElement('div')
      div.className = 'item'
      const peerLabel = contactNameMap.get(d.discovery.peer) ?? `${d.discovery.peer.slice(0, 20)}...`
      const label = document.createElement('div')
      label.textContent = `Mutual discovery via ${peerLabel} · expires ${String(d.discovery.expires).slice(0, 10)}`
      const copyBtn = document.createElement('button')
      copyBtn.className = 'btn accent'
      copyBtn.type = 'button'
      copyBtn.textContent = 'Copy Consent Receipt'
      copyBtn.addEventListener('click', async () => {
        const receipt = JSON.stringify({ kind: 'discovery', bytesBase64: d.bytesBase64, signer: d.signer }, null, 2)
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(receipt)
          showToast('Copied signed discovery consent receipt JSON to clipboard.')
        } else {
          showToast('Signed discovery receipt ready.')
        }
      })
      div.append(label, copyBtn)
      discEl.append(div)
    }
  }

  const recipEl = document.getElementById('vault-recipients-list')
  if (recipEl) {
    recipEl.replaceChildren()
    const pqContacts = (data.contacts ?? []).filter((c) => Boolean(c.vaultPublicKey))
    if (!pqContacts.length) {
      const empty = document.createElement('div')
      empty.className = 'muted'
      empty.textContent = 'Import a contact Identity & PQ Vault Card in People to share encrypted items.'
      recipEl.append(empty)
    } else {
      for (const c of pqContacts) {
        const label = document.createElement('label')
        label.className = 'row'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.name = 'recipientPerson'
        cb.value = c.person
        label.append(cb, document.createTextNode(` ${c.displayName} (${c.vaultPublicKey.id.slice(0, 18)}...)`))
        recipEl.append(label)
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
    empty.textContent = 'Nothing waiting here.'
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
    meta.textContent = `By ${item.authorName} · via ${item.route}`
    const muteBtn = document.createElement('button')
    muteBtn.className = 'btn warn'
    muteBtn.type = 'button'
    muteBtn.textContent = 'Mute Locally'
    muteBtn.addEventListener('click', async () => {
      await api('/api/inbox/mute', { method: 'POST', body: JSON.stringify({ author: item.author }) })
      showToast('Muted on this device only.')
      await refreshInbox()
    })
    div.append(title, meta, muteBtn)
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
      empty.textContent = 'No curated venue works yet. Pull signed venues from a node above.'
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
        const muteBtn = document.createElement('button')
        muteBtn.className = 'btn warn'
        muteBtn.type = 'button'
        muteBtn.textContent = 'Mute Venue Locally'
        muteBtn.addEventListener('click', async () => {
          await api('/api/inbox/venues/preference', {
            method: 'POST',
            body: JSON.stringify({ venue: w.venueId, muted: true }),
          })
          showToast(`Muted venue "${w.venueTitle}" on this device only.`)
          await refreshInbox()
        })
        div.append(title, meta, muteBtn)
        venuesEl.append(div)
      }
    }
  }
}

async function refreshVault() {
  const data = await api('/api/vault')
  const lockStatus = document.getElementById('vault-lock-status')
  const setupForm = document.getElementById('vault-setup-form')
  const unlockForm = document.getElementById('vault-unlock-form')
  const lockBtn = document.getElementById('vault-lock-btn')
  const rotateBtn = document.getElementById('vault-rotate-key-btn')
  const isUnlocked = data.initialized && !data.locked && Boolean(vaultSessionToken)

  if (setupForm) setupForm.classList.toggle('hidden', data.initialized)
  if (unlockForm) unlockForm.classList.toggle('hidden', !data.initialized || isUnlocked)
  if (lockBtn) lockBtn.classList.toggle('hidden', !isUnlocked)
  if (rotateBtn) rotateBtn.classList.toggle('hidden', !isUnlocked)

  if (lockStatus) {
    if (!data.initialized) {
      lockStatus.textContent = data.hasLegacyPlaintextKey
        ? 'Legacy plaintext vault key detected. Set a primary + independent recovery passphrase to encrypt and migrate it.'
        : 'Not initialized yet. Create an encrypted vault keystore with a primary and an independent recovery passphrase.'
    } else if (isUnlocked) {
      lockStatus.textContent = `Unlocked via ${data.unlockedVia?.label ?? 'passphrase'} (${data.wraps.length} independent wraps, ${data.retiredKeyIds.length} retired key(s)).`
    } else {
      lockStatus.textContent = `Locked (${data.wraps.length} independent wraps on disk). Enter your primary or recovery passphrase to unlock.`
    }
  }

  const pkBox = document.getElementById('vault-pubkey-box')
  if (pkBox) {
    pkBox.textContent = data.publicKey
      ? `Vault Key: ${data.publicKey.id} (${data.publicKey.suite})${data.locked ? ' · LOCKED' : ' · UNLOCKED'}`
      : 'Vault Key: Not initialized yet'
  }
  const el = document.getElementById('vault-items')
  if (!el) return
  el.replaceChildren()
  if (!data.items.length) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = 'No encrypted items stored yet.'
    el.append(empty)
    return
  }
  for (const item of data.items) {
    const div = document.createElement('div')
    div.className = 'item'
    const title = document.createElement('div')
    title.className = 'item-title'
    title.textContent = item.label
    const meta = document.createElement('div')
    meta.className = 'muted'
    meta.textContent = `${item.ciphertextId.slice(0, 24)}... · ${item.cipherBytes} bytes · ${item.recipients.length} recipient(s)`
    const row = document.createElement('div')
    row.className = 'row'
    const openBtn = document.createElement('button')
    openBtn.className = 'btn primary'
    openBtn.type = 'button'
    openBtn.textContent = 'Decrypt Locally'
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
    syncBtn.textContent = 'Sync Ciphertext to Node'
    syncBtn.addEventListener('click', async () => {
      try {
        await api('/api/vault/sync-node', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, nodeUrl: defaultNodeUrl }),
        })
        showToast(`Synced opaque ciphertext & PQ envelope to ${defaultNodeUrl}.`)
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    const rewrapBtn = document.createElement('button')
    rewrapBtn.className = 'btn'
    rewrapBtn.type = 'button'
    rewrapBtn.textContent = 'Add Checked Contacts (Re-wrap)'
    rewrapBtn.addEventListener('click', async () => {
      try {
        const checked = [...document.querySelectorAll('#vault-recipients-list input[name="recipientPerson"]:checked')]
          .map((input) => input.value)
          .filter(Boolean)
        await api('/api/vault/rewrap', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, recipientPersons: checked }),
        })
        showToast(`Re-wrapped key envelope without changing cipher1: (${checked.length} contact(s) selected).`)
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    const rekeyBtn = document.createElement('button')
    rekeyBtn.className = 'btn warn'
    rekeyBtn.type = 'button'
    rekeyBtn.textContent = 'Rekey for Checked Contacts Only'
    rekeyBtn.addEventListener('click', async () => {
      try {
        const checked = [...document.querySelectorAll('#vault-recipients-list input[name="recipientPerson"]:checked')]
          .map((input) => input.value)
          .filter(Boolean)
        const res = await api('/api/vault/rekey', {
          method: 'POST',
          body: JSON.stringify({ itemId: item.id, recipientPersons: checked }),
        })
        showToast(res.note ?? 'Re-encrypted item with a fresh symmetric content key.')
        await refreshVault()
      } catch (err) {
        showToast(err.message)
      }
    })
    row.append(openBtn, syncBtn, rewrapBtn, rekeyBtn)
    div.append(title, meta, row)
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
    showToast(
      res.migratedLegacyKey
        ? 'Encrypted and migrated legacy vault keypair with 2 independent wraps.'
        : 'Created encrypted PQ vault keystore with 2 independent wraps.',
    )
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
    showToast(`Vault unlocked via ${res.unlockedVia?.label ?? 'passphrase'}.`)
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
    showToast('Vault locked and private keys cleared from memory.')
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('vault-rotate-key-btn')?.addEventListener('click', async () => {
  const currentSecret = window.prompt('Enter an existing vault unlock passphrase to confirm PQ keypair rotation:')
  if (!currentSecret) return
  try {
    const res = await api('/api/vault/rotate-key', { method: 'POST', body: JSON.stringify({ currentSecret }) })
    showToast(res.note ?? `Rotated PQ vault key to ${res.publicKey?.id}.`)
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
    showToast('Saved local identity settings.')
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
    showToast(`Registered verified key log on ${nodeUrl}.`)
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

document.getElementById('export-card-btn')?.addEventListener('click', async () => {
  try {
    const card = await api('/api/identity/card/sign', { method: 'POST', body: JSON.stringify({}) })
    const json = JSON.stringify(card, null, 2)
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(json)
      showToast('Copied hardware-signed public identity & PQ vault card JSON to clipboard.')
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
    showToast('Choose or paste a verified keylog.json file first.')
    return
  }
  try {
    const parsed = JSON.parse(rawText)
    const log = Array.isArray(parsed) ? parsed : parsed?.log
    const configForm = document.getElementById('config-form')
    await api('/api/identity/import', {
      method: 'POST',
      body: JSON.stringify({
        log,
        displayName: configForm?.elements.displayName.value || undefined,
        primaryKeyPath: configForm?.elements.primaryKeyPath.value || undefined,
        defaultNode: configForm?.elements.defaultNode.value || undefined,
      }),
    })
    form.reset()
    showToast('Key log verified and saved to your local store.')
    await refreshIdentity()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('catalog-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const nodeUrl = String(new FormData(e.currentTarget).get('nodeUrl') ?? '').replace(/\/+$/, '')
  try {
    const data = await api('/api/scapes/catalog', { method: 'POST', body: JSON.stringify({ nodeUrl }) })
    const el = document.getElementById('catalog-list')
    if (!el) return
    el.replaceChildren()
    for (const repo of data.repos ?? []) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = repo.latest ? `${repo.latest.title} (${repo.name})` : repo.name
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent = repo.latest
        ? `Release #${repo.latest.sequence} · ${repo.latest.expressionCount} shared words`
        : 'No signed release yet'
      div.append(title, meta)
      if (repo.latest) {
        const btn = document.createElement('button')
        btn.className = 'btn primary'
        btn.type = 'button'
        btn.textContent = 'Verify & Pin Checkpoint'
        btn.addEventListener('click', async () => {
          try {
            const res = await api('/api/scapes/verify-remote', {
              method: 'POST',
              body: JSON.stringify({
                scapeUrl: `${nodeUrl}${repo.latest.scapeUrl}`,
                proofUrl: `${nodeUrl}${repo.latest.proofUrl}`,
                trustUrl: `${nodeUrl}${repo.latest.trustUrl}`,
                accept: true,
              }),
            })
            showToast(`Verified and pinned ${res.title} (seq ${res.sequence}).`)
            await refreshCheckpoints()
          } catch (err) {
            showToast(err.message)
          }
        })
        div.append(btn)
      }
      el.append(div)
    }
  } catch (err) {
    showToast(err.message)
  }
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
    showToast('Contact key log verified and saved.')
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
    showToast('Paste a Public Identity & PQ Vault Card JSON first.')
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
    showToast('Verified contact identity & PQ vault key imported.')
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
    showToast('Paste a signed meeting, discovery, or withdrawal receipt JSON first.')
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
    showToast(`Verified and imported friend's ${kind ?? 'met'} receipt.`)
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
      box.textContent = `${preview.explanation}\n\nKnown second-hop people: ${names}`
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
    showToast('Signed mutual discovery consent locally. Copy its receipt to send to your contact.')
    await refreshContacts()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('pull-venues-btn')?.addEventListener('click', async () => {
  const form = document.getElementById('pull-inbox-form')
  const nodeUrl = String(form?.elements.nodeUrl.value || defaultNodeUrl).trim()
  try {
    const res = await api('/api/inbox/venues/pull-node', { method: 'POST', body: JSON.stringify({ nodeUrl }) })
    showToast(`Verified ${res.verified} curated venue(s) locally (${res.skipped} skipped).`)
    await refreshInbox()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('pull-inbox-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const nodeUrl = String(new FormData(e.currentTarget).get('nodeUrl') ?? '')
  try {
    const res = await api('/api/inbox/pull-node', { method: 'POST', body: JSON.stringify({ nodeUrl }) })
    showToast(`Pulled ${res.added} new update(s) into your local inbox.`)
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
    for (const expr of data.expressions ?? []) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = `${expr.entry} (${expr.repo} · lang ${expr.language})`
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent = expr.id
      div.append(title, meta)
      el.append(div)
    }
    showToast(`Loaded ${(data.expressions ?? []).length} shared word(s) from ${nodeUrl}.`)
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
        ? `Encrypted locally for you + ${recipientPersons.length} PQ contact(s).`
        : 'Encrypted locally with ML-KEM-1024 + X25519.',
    )
    await refreshVault()
  } catch (err) {
    showToast(err.message)
  }
})

async function refreshNodes() {
  const data = await api('/api/nodes')
  const box = document.getElementById('nodes-status-box')
  if (box) {
    const regLine =
      data.registryStatus === 'active'
        ? `Signed Registry active (seq ${data.signedRegistry.releaseSequence}, expires ${data.signedRegistry.registry.expires})`
        : data.registryStatus === 'expired'
          ? `Signed Registry EXPIRED: ${data.registryReason}`
          : 'No signed Node Registry imported yet (using personal nodes).'
    box.textContent = `${regLine} · Active pool: ${data.activeNodes.length} node(s) · Hedged Parallel K=${data.failoverPolicy.fanoutK} (${data.failoverPolicy.hedgeDelayMs}ms hedge)`
  }
  const form = document.getElementById('personal-nodes-form')
  if (form) {
    form.elements.urls.value = (data.personalNodes ?? []).join('\n')
  }
}

document.getElementById('personal-nodes-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const raw = String(new FormData(e.currentTarget).get('urls') ?? '')
  const urls = raw
    .split(/[\n,]/)
    .map((u) => u.trim())
    .filter(Boolean)
  try {
    await api('/api/nodes/personal', { method: 'POST', body: JSON.stringify({ urls }) })
    showToast(`Saved ${urls.length} personal node URL(s).`)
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
        ? `[LIVE] ${r.origin} · ${r.latencyMs}ms · ${r.nodeKeyVerified ? 'Ed25519 nodeKey verified' : 'unpinned'}`
        : `[DOWN/REJECTED] ${r.origin} · ${r.error ?? 'unreachable'}`
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent = r.nodeKey ? `${r.source} · ${r.nodeKey}` : `${r.source}`
      div.append(title, meta)
      el.append(div)
    }
    showToast(`Probed ${(data.results ?? []).length} node(s).`)
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('failover-catalog-btn')?.addEventListener('click', async () => {
  try {
    const res = await api('/api/nodes/catalog', { method: 'POST', body: JSON.stringify({}) })
    const repos = res.catalog?.repos ?? []
    showToast(`Loaded ${repos.length} repo(s) via K=3 failover from ${res.nodeOrigin}.`)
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
          ? `EQUIVOCATION ALARM on ${res.repo}: conflicting release IDs at sequence ${res.result.conflicts.map((c) => c.sequence).join(', ')}!`
          : `Consistent across ${res.observedCount}/${res.targetQuorum} node(s): highest seq ${res.result.highestSequence ?? 'none'} (${res.result.latestId ?? '—'})`
      el.prepend(div)
    }
    showToast(
      res.result.status === 'equivocation'
        ? `Equivocation detected for ${res.repo}!`
        : `${res.repo} consistent across ${res.observedCount} node(s).`,
    )
  } catch (err) {
    showToast(err.message)
  }
})

void Promise.all([
  refreshIdentity(),
  refreshCheckpoints(),
  refreshNodes(),
  refreshContacts(),
  refreshInbox(),
  refreshVault(),
])
