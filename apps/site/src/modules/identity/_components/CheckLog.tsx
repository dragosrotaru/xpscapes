'use client'
import '../../../../../player/src/lib/browser-mldsa.ts'
import { useRef, useState } from 'react'
import { checkPublicLog, fileLimit, type CheckedLog, type Comparison } from '../_services/public-log'
import { Icon } from '@/app/Icons'

function Compare({ first, second }: { first: CheckedLog; second: Comparison }) {
  const difference = Math.abs(first.count - second.count)
  const count = difference + (difference === 1 ? ' entry' : ' entries')
  switch (second.status) {
    case 'same':
      return (
        <p>
          <strong>Same history.</strong> Both copies have the same signed entries.
        </p>
      )
    case 'ahead':
      return (
        <p>
          <strong>The second copy extends the first.</strong> It adds {count}. Confirm the new last entry with the
          person before using this copy.
        </p>
      )
    case 'behind':
      return (
        <p role="alert">
          <strong>The second copy is older.</strong> It lacks {count} from the end of the first copy. It may still list
          a lost device. Keep your first copy.
        </p>
      )
    case 'other-person':
      return (
        <p role="alert">
          <strong>Different identities.</strong> The second file starts with another public ID. Check which file you
          received.<code>{second.person}</code>
        </p>
      )
    case 'conflict':
      return (
        <>
          <p role="alert">
            <strong>Same ID, conflicting histories.</strong> Both sets of signatures pass, but the copies disagree at
            entry {second.at} (counting from zero). Keep both files. Ask the person to confirm the last entry another
            way.
          </p>
          <details>
            <summary>Where the histories split</summary>
            <p>
              Last shared entry<code>{second.shared}</code>
            </p>
            <p>
              First copy · Entry {second.at}
              <code>{second.original}</code>
            </p>
            <p>
              Second copy · Entry {second.at}
              <code>{second.alternative}</code>
            </p>
          </details>
        </>
      )
  }
}

export function CheckLog() {
  const [first, setFirst] = useState<CheckedLog>()
  const [second, setSecond] = useState<Comparison>()
  const [reading, setReading] = useState(false)
  const [message, show] = useState('')
  const [copied, copy] = useState(false)
  const version = useRef(0)
  const initial = useRef<HTMLInputElement>(null)
  function reset() {
    version.current++
    setFirst(undefined)
    setSecond(undefined)
    copy(false)
    show('')
    setReading(false)
  }
  async function check(file: File, saved?: CheckedLog) {
    if (!saved) reset()
    const task = ++version.current
    setSecond(undefined)
    show('')
    setReading(true)
    try {
      if (!file.size || file.size > fileLimit) throw Error('Choose a nonempty public key log up to 2 MiB.')
      const text = await file.text()
      if (version.current !== task) return
      if (saved) {
        const result = await saved.compare(text)
        if (version.current === task) setSecond(result)
      } else {
        const result = await checkPublicLog(text)
        if (version.current === task) setFirst(result)
      }
    } catch (error) {
      if (version.current === task)
        show(
          error instanceof Error && error.name === 'Error'
            ? error.message
            : 'Choose the signed public keylog.json file.',
        )
    } finally {
      if (version.current === task) setReading(false)
    }
  }
  async function copyId() {
    if (!first) return
    const task = version.current
    try {
      await navigator.clipboard.writeText(first.person)
      if (version.current === task) copy(true)
    } catch {
      if (version.current === task) show('Select the ID above and copy it.')
    }
  }
  function choose(saved?: CheckedLog) {
    return (
      <label>
        {saved ? 'Second public key log (.json)' : 'Public key log (.json)'}
        <input
          ref={saved ? undefined : initial}
          type="file"
          accept=".json"
          disabled={reading}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) void check(file, saved)
          }}
        />
      </label>
    )
  }
  return (
    <div className="log-check">
      {choose()}
      {first && (
        <div className="result">
          <p className="eyebrow">
            <Icon name="tick" /> First file · Signatures verified
          </p>
          <p>
            Public ID<code>{first.person}</code>
          </p>
          <button type="button" onClick={copyId} className="text-link">
            <Icon name={copied ? 'tick' : 'copy'} size={17} />
            {copied ? 'Copied' : 'Copy public ID'}
          </button>
          <p>
            First copy · Last entry<code>{first.head}</code>
          </p>
          <p>
            Confirm the full public ID and last entry with the person. An offline check cannot tell you if a newer copy
            exists.
          </p>
          {choose(first)}
        </div>
      )}
      <div role="status">
        {reading && <p>Checking signatures…</p>}
        {first && second && (
          <div className="result">
            <Compare first={first} second={second} />
            <p>
              Second copy · Last entry<code>{second.head}</code>
            </p>
          </div>
        )}
      </div>
      {message && <p role="alert">{message}</p>}
      {(first || reading || message) && (
        <button
          type="button"
          className="text-link"
          onClick={() => {
            reset()
            initial.current?.focus()
          }}
        >
          Clear files
        </button>
      )}
    </div>
  )
}
