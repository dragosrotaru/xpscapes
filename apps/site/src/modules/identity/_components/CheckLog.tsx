'use client'
import { useState } from 'react'
import { checkPublicLog, fileLimit } from '../_services/public-log'
import { Icon } from '@/app/Icons'

export function CheckLog() {
  const [result, setResult] = useState<Awaited<ReturnType<typeof checkPublicLog>>>()
  const [reading, setReading] = useState(false)
  const [message, show] = useState('')
  const [copied, copy] = useState(false)
  async function check(file: File) {
    setResult(undefined)
    copy(false)
    show('')
    setReading(true)
    try {
      if (file.size > fileLimit) throw Error('Choose a file under 2 MiB.')
      setResult(await checkPublicLog(await file.text()))
    } catch (error) {
      show(
        error instanceof Error && error.name === 'Error' ? error.message : 'Choose the signed public keylog.json file.',
      )
    } finally {
      setReading(false)
    }
  }
  async function copyId() {
    if (!result) return
    try {
      await navigator.clipboard.writeText(result.person)
      copy(true)
      show('')
    } catch {
      show('Select the ID above and copy it.')
    }
  }
  return (
    <div className="log-check">
      <label>
        Public key log (.json)
        <input
          type="file"
          accept=".json"
          disabled={reading}
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void check(file)
          }}
        />
      </label>
      <div role="status">
        {reading && <p>Checking the signatures…</p>}
        {result && (
          <div className="result">
            <p className="eyebrow">
              <Icon name="tick" />
              Signed key log verified
            </p>
            <code>{result.person}</code>
            <button type="button" onClick={copyId} className="text-link">
              <Icon name={copied ? 'tick' : 'copy'} size={17} />
              {copied ? 'Copied' : 'Copy public ID'}
            </button>
            <p>
              Compare this ID with the one in your companion. The check covers this file. It cannot tell whether a newer
              version exists.
            </p>
          </div>
        )}
      </div>
      {message && <p role="alert">{message}</p>}
    </div>
  )
}
