'use client'
import { useRef } from 'react'
import { MAX_LATER_FILES } from '../../../lib/later-proofs'
import s from './LaterProofs.module.css'

type Props = { subject: string; files: readonly File[]; choose: (files: File[]) => void }

export function LaterProofs({ subject, files, choose }: Props) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <details className={s.extra}>
      <summary>
        <strong>Later {subject} proofs</strong> {files.length ? '(' + files.length + ' selected)' : '(optional)'}
      </summary>
      <p>
        If an owner removed a signing device, their key history may keep a later release signed with that device. Select
        the proofs that link this release to the one they kept. Include every release from the next one through the kept
        release. You can select the files in any order. Leave this empty if you need no extra proofs.
      </p>
      <label>
        Choose {subject} proofs (.json)
        <input
          ref={input}
          type="file"
          accept=".json"
          multiple
          onChange={(event) => choose(Array.from(event.currentTarget.files ?? []))}
        />
      </label>
      <p>Up to 1,024 files, 2 MiB each and 32 MiB in total. These files stay on this device.</p>
      {!!files.length && (
        <>
          {files.length <= MAX_LATER_FILES && (
            <ol className={s.names}>
              {files.map((file, index) => (
                <li key={index}>
                  <bdi>{file.name}</bdi>
                </li>
              ))}
            </ol>
          )}
          <button
            type="button"
            onClick={() => {
              if (input.current) input.current.value = ''
              choose([])
              input.current?.focus()
            }}
          >
            Clear later proofs
          </button>
        </>
      )}
    </details>
  )
}
