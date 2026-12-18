import { useRef, useState } from 'react'
import { sourceCommand, progressLabel, noComparison } from '../../source/_domain/report'
import type { compareArchive } from '../../source/_services/compare'
import { useInspection } from './useInspection'

export function SourceFiles({ expected, commit }: { expected: string; commit: string }) {
  const { start, pending, error, clear } = useInspection()
  const [result, setResult] = useState<Awaited<ReturnType<typeof compareArchive>>>()
  const [percent, update] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  function stop() {
    clear()
    if (input.current) {
      input.current.value = ''
      input.current.focus()
    }
  }
  return (
    <>
      <p>
        The owners signed this ID. To compare the source files on your device, run this command inside the Git
        repository. Start with a clone without a .git/info/attributes file. Use a fresh output name if source.tar
        already exists. Choose the resulting file below (up to 5 GiB).
      </p>
      <pre>{sourceCommand(commit)}</pre>
      <label>
        Compare source files (.tar)
        <input
          type="file"
          accept=".tar"
          ref={input}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            clear()
            setResult(undefined)
            update(0)
            if (file) start({ op: 'sourceArchive', file, expected, commit }, setResult, update)
          }}
        />
      </label>
      <p role="status" data-match={error || result?.matches === false ? 'different' : result ? 'same' : undefined}>
        {pending ? progressLabel(percent) : error || result?.message || noComparison}
      </p>
      {pending && (
        <button type="button" onClick={stop}>
          Stop comparison
        </button>
      )}
      <p>
        A match confirms the source archive. Explorer checks the package separately. It does not compare each packaged
        file with the source.{' '}
        <a className="text-link" href="/docs#source-files" target="_blank" rel="noreferrer">
          How to check the source ↗
        </a>
      </p>
    </>
  )
}
