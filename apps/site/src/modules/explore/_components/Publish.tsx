'use client'
import { useState } from 'react'
import { download } from '@/modules/docs/_components/Tools'
import { checkVaultId, vaultFilename } from '../_domain/drafts'
import type { Inspection } from '../_services/inspect'
import { useInspection } from './useInspection'
import s from './Inspect.module.css'

export function Publish({ view }: { view: Inspection }) {
  const [id, enter] = useState('')
  const { start, clear, pending, error } = useInspection()
  const name = vaultFilename(view.id)
  const match = checkVaultId(view.id, id)
  const count = view.files.length
  function prepare() {
    start({ op: 'open', source: { file: view.file, pin: view.id } }, ({ file }) =>
      download(new File([file], name, { type: 'application/octet-stream' })),
    )
  }
  return (
    <details
      className={s.disclosure}
      data-publish
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          clear()
          enter('')
        }
      }}
    >
      <summary>Publish with Vault</summary>
      <p>
        <strong>Publishing makes this version public.</strong> Review{' '}
        {count === 1 ? 'the file' : 'all ' + count + ' files'} under <strong>Package ID and file list</strong> above.
        Include only material you can share. Select <strong>Keep change</strong> first to include an edit.
      </p>
      {view.ideas.length > 0 && (
        <p>This copy includes public ideas. Check the words and the references to earlier versions.</p>
      )}
      {!!view.programs && <p>This copy includes screen program files. Check their code before publishing.</p>}
      <p>
        Explorer checks your copy and downloads <code>{name}</code>. The website does not upload it. In the Vault
        companion, open <strong>Scapes</strong> and choose that file under <strong>Option A</strong>.
      </p>
      <button className={s.action} disabled={!!pending} onClick={prepare}>
        {pending ? 'Checking files…' : 'Download for Vault'}
      </button>
      {error && <p role="alert">{error}</p>}
      <p>Compare the entire ID shown in Vault with this package ID. The name contains only the first few digits.</p>
      <code>{view.id}</code>
      <label className={s.checkId}>
        Paste the package ID from Vault to compare
        <input
          type="text"
          value={id}
          autoComplete="off"
          spellCheck={false}
          placeholder="sha256:…"
          onChange={(event) => enter(event.currentTarget.value)}
        />
      </label>
      <div role="status" data-match={match}>
        {match === 'same' && 'The IDs match. Check the repository and node in Vault before you publish.'}
        {match === 'different' && 'The IDs differ. Stop and choose the right file in Vault.'}
        {match === 'invalid' &&
          'Use the complete ID starting with sha256: followed by 64 lowercase hexadecimal digits.'}
      </div>
      <p>
        In Vault, choose the repository and node. Select <strong>Publish Scape</strong> and use your hardware key to
        sign.{' '}
        <a href="/docs#publish" target="_blank" rel="noreferrer">
          How to publish from Vault ↗
        </a>
      </p>
    </details>
  )
}
