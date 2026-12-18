import { draftCopy, draftInfo, reopenDraft, type DraftInfo } from '../_domain/drafts.ts'

// Create storage only after the visitor explicitly opens the list or chooses to save.
function connect() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('xpscapes-explorer-drafts', 1)
    let blocked = false
    request.addEventListener('upgradeneeded', () => {
      request.result.createObjectStore('drafts')
      request.result.createObjectStore('packages')
    })
    request.addEventListener('blocked', () => {
      blocked = true
      reject(Error('Close other Explorer tabs and try again.'))
    })
    request.addEventListener('error', () => reject(request.error))
    request.addEventListener('success', () => {
      const db = request.result
      db.addEventListener('versionchange', () => db.close())
      if (blocked) db.close()
      else resolve(db)
    })
  })
}

// A request can succeed before its transaction fails, for example if storage is full.
async function transact<T>(stores: string[], mode: IDBTransactionMode, run: (tx: IDBTransaction) => IDBRequest<T>) {
  const db = await connect()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode)
      tx.addEventListener('abort', () => reject(tx.error ?? Error('The browser cancelled the operation.')))
      try {
        const result = run(tx)
        tx.addEventListener('complete', () => resolve(result.result))
      } catch (error) {
        tx.abort()
        reject(error)
      }
    })
  } finally {
    db.close()
  }
}

export async function saveDraft(id: string, name: string, file: File) {
  const { info, body } = draftCopy(id, name, file, Date.now())
  await transact(['drafts', 'packages'], 'readwrite', (tx) => {
    tx.objectStore('packages').put(body, id)
    return tx.objectStore('drafts').put(info, id)
  })
  return info
}
export async function listDrafts() {
  const rows: DraftInfo[] = await transact(['drafts'], 'readonly', (tx) => tx.objectStore('drafts').getAll())
  return rows.map((row) => draftInfo(row.id, row.name, row.size, row.savedAt)).toSorted((a, b) => b.savedAt - a.savedAt)
}
export async function loadDraft(info: DraftInfo) {
  const body: unknown = await transact(['packages'], 'readonly', (tx) => tx.objectStore('packages').get(info.id))
  return reopenDraft(info, body)
}
// Check both records before closing the only open copy. Another tab may have
// removed them even when the saved list has not been refreshed.
export async function stillStored(id: string) {
  try {
    const info: DraftInfo | undefined = await transact(['drafts'], 'readonly', (tx) => tx.objectStore('drafts').get(id))
    if (!info || info.id !== id) return false
    await loadDraft(info)
    return true
  } catch {
    // If storage is unavailable, ask before discarding work.
    return false
  }
}

export async function removeDraft(id: string) {
  await transact(['drafts', 'packages'], 'readwrite', (tx) => {
    tx.objectStore('packages').delete(id)
    return tx.objectStore('drafts').delete(id)
  })
}
export function storageMessage(error: unknown) {
  if (error instanceof DOMException && error.name === 'QuotaExceededError')
    return 'Browser storage is full. Download your copy or remove an older saved version.'
  if (error instanceof Error && error.name === 'Error') return error.message
  return 'Browser storage is unavailable. You can still open and download files.'
}
