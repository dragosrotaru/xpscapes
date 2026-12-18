'use client'
import { useState } from 'react'
import { changedText, type DraftDiff } from '../_domain/draft-diff'
import type { DraftInfo } from '../_domain/drafts'
import { useInspection } from './useInspection'
import s from './Inspect.module.css'

function delta(bytes: number) {
  return (bytes > 0 ? '+' : '') + bytes.toLocaleString() + (Math.abs(bytes) === 1 ? ' byte' : ' bytes')
}

function Pick({
  label,
  value,
  items,
  select,
}: {
  label: string
  value: DraftInfo
  items: DraftInfo[]
  select: (item: DraftInfo) => void
}) {
  return (
    <div>
      <label>
        {label}
        <select value={value.id} onChange={(event) => select(items[event.currentTarget.selectedIndex]!)}>
          {items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} · {item.id.slice(7, 19)} · {new Date(item.savedAt).toLocaleString()}
            </option>
          ))}
        </select>
      </label>
      <code>{value.id}</code>
    </div>
  )
}

function FileChange({ change }: { change: DraftDiff['changes'][number] }) {
  const { path, kind, before, after } = change
  const preview = (before?.text !== undefined || !before) && (after?.text !== undefined || !after)
  const range = preview ? changedText(before?.text ?? '', after?.text ?? '') : undefined
  return (
    <li>
      <div className={s.actions}>
        <strong data-kind={kind}>{kind}</strong>
        <code>{path}</code>
        <small>{delta(change.delta)}</small>
      </div>
      {range ? (
        <div className={s.versionsPair}>
          {before && (
            <div>
              <small>Before · {before.size.toLocaleString()} bytes</small>
              <pre>
                {range.prefix}
                <del>{range.removed}</del>
                {range.suffix}
              </pre>
            </div>
          )}
          {after && (
            <div>
              <small>After · {after.size.toLocaleString()} bytes</small>
              <pre>
                {range.prefix}
                <ins>{range.added}</ins>
                {range.suffix}
              </pre>
            </div>
          )}
        </div>
      ) : (
        <details>
          <summary>File sizes and IDs</summary>
          {before && (
            <p>
              Before · {before.size.toLocaleString()} bytes
              <br />
              <code>{before.hash}</code>
            </p>
          )}
          {after && (
            <p>
              After · {after.size.toLocaleString()} bytes
              <br />
              <code>{after.hash}</code>
            </p>
          )}
        </details>
      )}
    </li>
  )
}

const perPage = 8
function Result({ diff: { counts, changes }, size }: { diff: DraftDiff; size: number }) {
  const [start, page] = useState(0)
  return (
    <>
      <p role="status">
        {counts.Added} added · {counts.Edited} edited · {counts.Removed} removed · {counts.Unchanged} unchanged
        <br />
        Package size change including the file list and shared data · {delta(size)}
      </p>
      {changes.length > perPage && (
        <div className={s.actions}>
          <button disabled={!start} onClick={() => page(start - perPage)}>
            Previous files
          </button>
          <span>
            {start + 1}–{Math.min(start + perPage, changes.length)} of {changes.length}
          </span>
          <button disabled={start + perPage >= changes.length} onClick={() => page(start + perPage)}>
            Next files
          </button>
        </div>
      )}
      <ul className={s.fileChanges}>
        {changes.slice(start, start + perPage).map((entry) => (
          <FileChange key={entry.path} change={entry} />
        ))}
      </ul>
      <p className={s.hint}>
        Highlights run from the first difference to the last in each text file. For media, programs and files outside
        the text preview limit, check the sizes and file IDs. A file can change without changing size.
      </p>
    </>
  )
}

export function DraftComparison({ items }: { items: DraftInfo[] }) {
  const [from, setFrom] = useState(items[1]!)
  const [to, setTo] = useState(items[0]!)
  const [diff, show] = useState<DraftDiff>()
  const { start, pending, clear, error } = useInspection()
  function choose(first: DraftInfo, second: DraftInfo) {
    clear()
    show(undefined)
    setFrom(first)
    setTo(second)
  }
  function compare() {
    show(undefined)
    start({ op: 'draftDiff', from, to }, show)
  }
  return (
    <details
      className={s.compare}
      data-draft-compare
      onToggle={(event) => {
        if (event.target === event.currentTarget && !event.currentTarget.open) choose(from, to)
      }}
    >
      <summary>Compare two saved drafts</summary>
      <p>Check the files in two versions on this device. This leaves your work in the editor untouched.</p>
      <div className={s.versionsPair}>
        <Pick label="Before" items={items} value={from} select={(v) => choose(v, to)} />
        <Pick label="After" items={items} value={to} select={(v) => choose(from, v)} />
      </div>
      <div className={s.actions}>
        <button className={s.action} disabled={!!pending || from.id === to.id} onClick={compare}>
          Compare files
        </button>
        <button onClick={() => choose(to, from)}>Swap versions</button>
        {pending && <button onClick={clear}>Cancel comparison</button>}
      </div>
      {from.id === to.id && <p role="status">Choose two different versions.</p>}
      {pending && <p role="status">Checking both packages…</p>}
      {error && <p role="alert">{error}</p>}
      {diff && <Result diff={diff} size={to.size - from.size} />}
    </details>
  )
}
