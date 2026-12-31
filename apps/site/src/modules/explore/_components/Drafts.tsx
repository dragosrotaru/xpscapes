'use client'
import { useEffect, useRef, useState } from 'react'
import type { DraftInfo } from '../_domain/drafts'
import { listDrafts, removeDraft, saveDraft, storageMessage } from '../_repo/drafts'
import { DraftComparison } from './DraftComparison'
import s from './Inspect.module.css'

export function SaveVersion({
  file,
  id,
  title,
  onSave,
  stored,
}: {
  file: File
  id: string
  title?: string
  stored: boolean
  onSave: (id: string) => void
}) {
  const [name, rename] = useState(title?.slice(0, 120) || 'My page')
  const [pending, wait] = useState(false)
  const [message, report] = useState('')
  async function save() {
    wait(true)
    report('')
    try {
      const info = await saveDraft(id, name, file)
      onSave(info.id)
      report('')
    } catch (error) {
      report(storageMessage(error))
    } finally {
      wait(false)
    }
  }
  return (
    <details className={s.saveDraft} data-save>
      <summary>Save on this device</summary>
      <p>
        This saves the files you kept. Choose <strong>Keep change</strong> first to include edits. Anyone using this
        browser profile can read the draft. Proofs and trust files stay separate.
      </p>
      <div className={s.actions}>
        <label>
          Draft name
          <input
            type="text"
            value={name}
            maxLength={120}
            disabled={pending}
            onChange={(e) => {
              rename(e.currentTarget.value)
              report('')
            }}
          />
        </label>
        <button className={s.action} onClick={save} disabled={!name.trim() || pending}>
          {pending ? 'Saving…' : 'Save version'}
        </button>
      </div>
      <p className={s.hint}>Changed files make a new version. Saving identical files updates the name and date.</p>
      <span role="status">
        {message || (!pending && stored ? 'Saved in this browser. Open Saved drafts to find this version.' : '')}
      </span>
    </details>
  )
}

export function Drafts({
  open,
  onRemove,
  onList,
  revision,
  embedded = false,
}: {
  open: (info: DraftInfo) => void
  onRemove: (id: string) => void
  onList: (rows: DraftInfo[]) => void
  revision: number
  embedded?: boolean
}) {
  const [expanded, expand] = useState(embedded)
  const [items, setItems] = useState<DraftInfo[]>([])
  const [pending, wait] = useState(false)
  const [error, report] = useState('')
  const [removing, confirm] = useState<string>()
  const panel = useRef<HTMLDetailsElement>(null)
  const request = useRef(0)
  async function refresh() {
    const key = ++request.current
    wait(true)
    report('')
    confirm(undefined)
    try {
      const rows = await listDrafts()
      if (key === request.current) {
        setItems(rows)
        onList(rows)
      }
    } catch (cause) {
      if (key === request.current) report(storageMessage(cause))
    } finally {
      if (key === request.current) wait(false)
    }
  }
  useEffect(() => {
    if (embedded || panel.current?.open) void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, embedded])
  async function forget(id: string) {
    wait(true)
    report('')
    try {
      await removeDraft(id)
      onRemove(id)
      setItems((rows) => rows.filter((item) => item.id !== id))
      confirm(undefined)
    } catch (cause) {
      report(storageMessage(cause))
    } finally {
      wait(false)
    }
  }

  const body = (
    <>
      <p className={s.hint}>
        These copies live in this browser profile. Clearing site data removes them. Open a version to check its files
        and download a separate copy.
      </p>
      <button className={s.action} disabled={pending} onClick={refresh}>
        Refresh drafts
      </button>
      {error && <p role="alert">{error}</p>}
      <div role="status">
        {pending ? 'Updating saved drafts…' : !error && !items.length ? 'No saved drafts in this browser.' : ''}
      </div>
      {(embedded || expanded) && !pending && !error && items.length > 1 && <DraftComparison items={items} />}
      <ul className={s.versions}>
        {items.map((item) => (
          <li key={item.id}>
            <div>
              <strong>
                <bdi>{item.name}</bdi>
              </strong>
              <div className={s.hint}>
                {new Date(item.savedAt).toLocaleString()} · {Math.ceil(item.size / 1024).toLocaleString()} KiB ·{' '}
                {item.id.slice(7, 19)}
              </div>
            </div>
            <div className={s.actions}>
              {removing === item.id ? (
                <>
                  <span>Remove this saved version from this browser?</span>
                  <button disabled={pending} onClick={() => confirm(undefined)}>
                    Cancel
                  </button>
                  <button className={s.action} disabled={pending} onClick={() => forget(item.id)}>
                    Remove version
                  </button>
                </>
              ) : (
                <>
                  <button className={s.action} disabled={pending} onClick={() => open(item)}>
                    Open draft
                  </button>
                  <button disabled={pending} onClick={() => confirm(item.id)}>
                    Remove
                  </button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  )

  if (embedded) {
    return (
      <section aria-label="Saved drafts">
        <strong>Saved drafts</strong>
        {body}
      </section>
    )
  }

  return (
    <details
      className={s.drafts}
      ref={panel}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return
        expand(event.currentTarget.open)
        if (event.currentTarget.open) void refresh()
      }}
    >
      <summary>Saved drafts</summary>
      {body}
    </details>
  )
}
