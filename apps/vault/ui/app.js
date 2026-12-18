const csrf = document.querySelector('meta[name="xp-csrf"]')?.getAttribute('content') ?? ''
let vaultSessionToken = ''
let defaultNodeUrl = 'http://127.0.0.1:4180'
let currentMeetUri = ''
let currentReceiptQrUri = ''
let pendingMeetImport = null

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
    headers['Content-Type'] = options.body instanceof Blob ? 'application/octet-stream' : 'application/json'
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
      const qrBtn = document.createElement('button')
      qrBtn.className = 'btn'
      qrBtn.type = 'button'
      qrBtn.textContent = 'Show Offline QR'
      qrBtn.addEventListener('click', () => {
        void openOfflineReceiptQr('met', m.bytesBase64, m.signer, `Offline Meeting Receipt · ${subjectLabel}`)
      })
      row.append(qrBtn)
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

  const withdrawsEl = document.getElementById('withdraws-list')
  if (withdrawsEl) {
    withdrawsEl.replaceChildren()
    for (const w of data.withdraws ?? []) {
      const div = document.createElement('div')
      div.className = 'item'
      const label = document.createElement('div')
      label.textContent = `Withdrawal seq ${w.withdraw.sequence} · ${w.withdraw.withdrawn.length} salted hash(es)`
      const row = document.createElement('div')
      row.className = 'row'
      const copyBtn = document.createElement('button')
      copyBtn.className = 'btn accent'
      copyBtn.type = 'button'
      copyBtn.textContent = 'Copy Withdrawal'
      copyBtn.addEventListener('click', async () => {
        const receipt = JSON.stringify({ kind: 'withdraw', bytesBase64: w.bytesBase64, signer: w.signer }, null, 2)
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(receipt)
          showToast('Copied signed withdrawal receipt JSON to clipboard.')
        } else {
          showToast('Signed withdrawal receipt ready.')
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
          `Offline Withdrawal Receipt · seq ${w.withdraw.sequence}`,
        )
      })
      row.append(copyBtn, qrBtn)
      div.append(label, row)
      withdrawsEl.append(div)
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
      const row = document.createElement('div')
      row.className = 'row'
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
      const qrBtn = document.createElement('button')
      qrBtn.className = 'btn'
      qrBtn.type = 'button'
      qrBtn.textContent = 'Show Offline QR'
      qrBtn.addEventListener('click', () => {
        void openOfflineReceiptQr('discovery', d.bytesBase64, d.signer, `Offline Discovery Consent · ${peerLabel}`)
      })
      row.append(copyBtn, qrBtn)
      div.append(label, row)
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
    meta.textContent = item.nodeUrl
      ? `The node lists ${item.authorName} as the author. Vault has not confirmed this.`
      : `By ${item.authorName} · via ${item.route}`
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
      lockStatus.textContent =
        'Not initialized yet. Create an encrypted vault keystore with a primary and an independent recovery passphrase.'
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
    showToast('Created encrypted PQ vault keystore with 2 independent wraps.')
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
    if (subEl) subEl.textContent = `${subtitle} (${encoded.chars} uppercase Alphanumeric chars · 100% offline)`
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
    showToast('Copied offline compact receipt URI to clipboard.')
  } else {
    showToast('Offline compact receipt URI ready.')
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
      svgBox.replaceChildren(window.XpQr.renderQrSvg(data.uri, { label: 'Your XP Scapes pinned Meet QR code' }))
    }
    if (metaEl) {
      const pqLabel = data.vaultKeyId ? `PQ vault key pinned (${data.vaultKeyId})` : 'No PQ vault key bound yet'
      metaEl.textContent = `Node: ${data.nodeOrigin} · Pin: ${data.pinHash.slice(0, 14)}... · ${pqLabel}`
    }
    if (uriBox) uriBox.textContent = data.uri
    if (panel) panel.classList.remove('hidden')
    showToast('Generated pinned Meet URI and inline SVG QR.')
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('copy-meet-uri-btn')?.addEventListener('click', async () => {
  if (!currentMeetUri) return
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(currentMeetUri)
    showToast('Copied pinned Meet URI to clipboard.')
  } else {
    showToast('Meet URI ready.')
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
  showToast('Import cancelled — no network request was made.')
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
        ? `Verified pin and saved contact ${imported.contact.displayName}.`
        : `Verified and imported offline ${imported.kind} receipt.`,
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
    showToast('Paste a Meet URI (xpscapes://meet?...) or offline receipt URI (XPSCAPES://R/1/...) first.')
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
      titleEl.textContent =
        preview.kind === 'meet'
          ? 'Confirm Network Fetch for Meet URI'
          : `Confirm Offline ${preview.kind.toUpperCase()} Receipt Import`
    }
    if (warnEl) warnEl.textContent = preview.warning
    if (detailsEl) {
      detailsEl.replaceChildren()
      const rows = [
        ['Kind', preview.kind === 'meet' ? 'Tier 1 Pinned Meet Pointer' : `Tier 2 Offline Receipt (${preview.kind})`],
        ['Person ID', preview.person || '—'],
        ['Node Origin', preview.nodeOrigin ?? 'None (100% offline)'],
        ['Display Name', preview.displayName ?? '—'],
        ['Pin Hash (h)', preview.pinHash ?? '—'],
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
      acceptBtn.textContent = preview.kind === 'meet' ? 'Confirm & Fetch from Node' : 'Confirm & Verify Offline Receipt'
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
        ? `Release #${repo.latest.sequence}${repo.latest.expressionCount === undefined ? '' : ' · ' + repo.latest.expressionCount + ' shared words'} · Author unconfirmed`
        : 'No signed release yet'
      div.append(title, meta)
      if (repo.latest && !repo.latest.trustUrl) {
        meta.textContent += ' · This node has no valid link to the owner records.'
      }
      if (repo.latest?.trustUrl) {
        const btn = document.createElement('button')
        btn.className = 'btn primary'
        btn.type = 'button'
        btn.textContent = 'Verify & Pin Checkpoint'
        const verifiedDetails = document.createElement('div')
        verifiedDetails.className = 'muted mono hidden'
        btn.addEventListener('click', async () => {
          try {
            const res = await api('/api/scapes/verify-remote', {
              method: 'POST',
              body: JSON.stringify({
                expected: {
                  id: repo.latest.id,
                  manifest: repo.latest.manifest,
                  sequence: repo.latest.sequence,
                  project: repo.latest.project,
                  branch: repo.latest.branch,
                },
                scapeUrl: repo.latest.scapeUrl,
                proofUrl: repo.latest.proofUrl,
                trustUrl: repo.latest.trustUrl,
                accept: true,
              }),
            })
            const details = []
            if (res.commit?.id) {
              const alg = res.commit.algorithm ? `${res.commit.algorithm}:` : ''
              details.push(`commit ${alg}${res.commit.id.slice(0, 12)}`)
            }
            if (res.sourceTree) {
              details.push(`sourceTree ${res.sourceTree.slice(0, 18)}...`)
            }
            if (res.policyVersion !== undefined) {
              details.push(`policy v${res.policyVersion}`)
            }
            if (Array.isArray(res.resolves) && res.resolves.length > 0) {
              details.push(`resolves ${res.resolves.length} release(s)`)
            }
            const summary = details.join(' · ')
            verifiedDetails.textContent = summary ? `Verified: ${summary}` : 'Verified and pinned.'
            verifiedDetails.classList.remove('hidden')
            showToast(
              summary
                ? `Verified and pinned ${res.title} (seq ${res.sequence} · ${summary}).`
                : `Verified and pinned ${res.title} (seq ${res.sequence}).`,
            )
            await refreshCheckpoints()
          } catch (err) {
            showToast(err.message)
          }
        })
        const note = document.createElement('p')
        note.className = 'muted'
        note.textContent =
          'For a first release, Vault uses the owner records from this node. Check them independently before saving a checkpoint.'
        div.append(note, btn, verifiedDetails)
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
  pullVenuesButton.disabled = true
  nextVenuesButton.disabled = true
  try {
    const res = await api('/api/inbox/venues/pull-node', { method: 'POST', body: JSON.stringify({ nodeUrl, cursor }) })
    if (selectedInboxNode() === nodeUrl) setVenuePage(nodeUrl, res.nextCursor)
    showToast(`Verified ${res.verified} curated venue(s) locally (${res.skipped} skipped).`)
    await refreshInbox()
  } catch (err) {
    showToast(err.message)
  } finally {
    pullVenuesButton.disabled = false
    nextVenuesButton.disabled = false
  }
}
pullVenuesButton?.addEventListener('click', () => pullVenues(false))
nextVenuesButton?.addEventListener('click', () => pullVenues(true))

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
      const primary = Array.isArray(expr.sources) ? expr.sources[0] : null
      title.textContent = primary
        ? `${primary.entry} (${primary.repo} · lang ${expr.language})`
        : `${expr.entry} (lang ${expr.language})`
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

async function refreshPublishedScapes() {
  const el = document.getElementById('published-projects-list')
  if (!el) return
  try {
    const data = await api('/api/scapes/published')
    el.textContent = ''
    const projects = data.projects ?? []
    for (const p of projects) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('strong')
      title.textContent = `${p.repo} (${p.branch})`
      const meta = document.createElement('div')
      meta.className = 'muted mono'
      meta.textContent = `${p.project} · ${p.nodeUrl}`
      div.append(title, meta)
      el.append(div)
    }
  } catch {
    // Ignore when not initialized
  }
}

const publishForm = document.getElementById('publish-scape-form')
const packageInput = document.getElementById('publish-scape-file')
const publishButton = publishForm.querySelector('button[type="submit"]')
const fileReview = document.getElementById('publish-file-review')
const fileInventory = document.getElementById('publish-file-inventory')
const clearPackage = document.getElementById('clear-publish-file')
let reviewedFile
clearPackage.addEventListener('click', () => {
  packageInput.value = ''
  packageInput.dispatchEvent(new Event('change'))
})
packageInput.addEventListener('change', async () => {
  const file = packageInput.files[0]
  reviewedFile = undefined
  fileInventory.textContent = ''
  fileInventory.parentElement.open = false
  fileInventory.parentElement.classList.add('hidden')
  document.getElementById('publish-result-box').classList.add('hidden')
  fileReview.textContent = ''
  clearPackage.hidden = !file
  publishForm.elements.folderPath.disabled = !!file
  publishButton.disabled = !!file
  if (!file) return
  packageInput.disabled = true
  clearPackage.disabled = true
  fileReview.textContent = 'Checking the package on this device…'
  try {
    if (!file.size || file.size > 256 * 1024 * 1024) throw new Error('Choose a nonempty package up to 256 MiB.')
    const { manifest, files } = await api('/api/scapes/review-package', { method: 'POST', body: file })
    fileInventory.textContent = files
      .map(({ path, size, role }) => path + ' · ' + role + ' · ' + size.toLocaleString() + ' B')
      .join('\n')
    fileInventory.parentElement.classList.remove('hidden')
    fileReview.textContent = `Checked locally · ${files.length} ${files.length === 1 ? 'file' : 'files'} · ${file.size.toLocaleString()} bytes. Compare this ID with the package ID in Explorer before publishing.\n${manifest}`
    reviewedFile = { file, manifest }
    publishButton.disabled = false
  } catch (err) {
    fileReview.textContent = 'Cannot publish this file. ' + err.message
  } finally {
    packageInput.disabled = false
    clearPackage.disabled = false
  }
})

publishForm.addEventListener('submit', async (e) => {
  e.preventDefault()
  if (publishButton.disabled) return
  const form = e.currentTarget
  const fd = new FormData(form)
  const repoName = String(fd.get('repoName') ?? '').trim()
  const nodeUrl = String(fd.get('nodeUrl') ?? '').trim()
  const folderPath = String(fd.get('folderPath') ?? '').trim()
  const file = packageInput.files[0]
  const box = document.getElementById('publish-result-box')
  if (!!file === !!folderPath) return showToast('Choose one package file or one folder.')
  if (file && file !== reviewedFile?.file) return showToast('Choose the package again to check its files.')
  const fields = [...form.elements].filter((field) => !field.disabled)
  for (const field of fields) field.disabled = true
  try {
    box.classList.remove('hidden')
    box.textContent = 'Publishing Scape… Touch your hardware key if prompted.'
    const res = await api(
      '/api/scapes/publish',
      file
        ? {
            method: 'POST',
            body: file,
            headers: { 'X-XP-Manifest': reviewedFile.manifest, 'X-XP-Repo': repoName, 'X-XP-Node': nodeUrl },
          }
        : { method: 'POST', body: JSON.stringify({ repoName, nodeUrl, folderPath }) },
    )
    box.textContent = `Published ${res.repo} seq ${res.sequence} (${res.releaseId}) — manifest ${res.manifest}`
    showToast(`Published ${res.repo} (sequence ${res.sequence})!`)
    await Promise.all([refreshCheckpoints(), refreshPublishedScapes()])
  } catch (err) {
    box.textContent = `Publish failed: ${err.message}`
    showToast(err.message)
  } finally {
    for (const field of fields) field.disabled = false
  }
})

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
      empty.textContent = 'No local backup snapshots yet.'
      listEl.append(empty)
      return
    }
    for (const snap of backups) {
      const div = document.createElement('div')
      div.className = 'item'
      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = `${snap.name} · ${snap.ok ? 'SHA-256 VERIFIED' : 'INTEGRITY ERROR'}`
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent = `${snap.fileCount} files · ${snap.totalBytes} bytes · ${snap.encryptedKeystoreVerified ? 'encrypted key file format checked' : 'no encrypted key file'}`
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'btn accent'
      btn.textContent = 'Verify SHA-256'
      btn.addEventListener('click', async () => {
        try {
          const res = await api('/api/backup/verify', { method: 'POST', body: JSON.stringify({ name: snap.name }) })
          showToast(
            res.ok
              ? `Verified ${res.name} (${res.fileCount} files, SHA-256 intact).`
              : `Verification failed for ${res.name}: ${(res.errors ?? []).join('; ')}`,
          )
          await refreshBackups()
        } catch (err) {
          showToast(err.message)
        }
      })
      div.append(title, meta, btn)
      listEl.append(div)
    }
  } catch {
    // Ignore transient load error
  }
}

document.getElementById('create-backup-btn')?.addEventListener('click', async () => {
  try {
    const res = await api('/api/backup/create', { method: 'POST', body: '{}' })
    showToast(`Created verified backup ${res.name} (${res.manifest.fileCount} files).`)
    await refreshBackups()
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('refresh-backups-btn')?.addEventListener('click', () => {
  void refreshBackups()
})

void Promise.all([
  refreshIdentity(),
  refreshCheckpoints(),
  refreshPublishedScapes(),
  refreshNodes(),
  refreshContacts(),
  refreshInbox(),
  refreshVault(),
  refreshBackups(),
])
