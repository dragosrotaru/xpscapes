import { useRef, useState } from 'react'
import { sourceCommand, progressLabel, noComparison } from '../../source/_domain/report'
import type { compareArchive } from '../../source/_services/compare'
import type { Inspection } from '../_services/inspect'
import { useInspection } from './useInspection'

type Comparison = Awaited<ReturnType<typeof compareArchive>>

const groups = [
  ['absent', 'Missing from the source'],
  ['differs', 'Different file contents'],
  ['link', 'Links in the source'],
  ['omitted', 'Left out of the package'],
] as const

function PackageFiles({ check }: { check: NonNullable<Comparison['packageCheck']> }) {
  const differences = groups.filter(([key]) => check[key].paths.length || check[key].more)
  const changed = differences.length > 0
  return (
    <section aria-label="Package compared with source">
      <p role="status" data-match={changed ? 'different' : 'same'}>
        {changed ? 'Package differences found. ' : 'Package files match. '}
        Files with the same path and contents in the source and package · {check.same} of {check.files}.
      </p>
      {differences.map(([key, label]) => {
        const { paths, more } = check[key]
        return (
          <details key={key}>
            <summary>
              {label} · {paths.length + more}
            </summary>
            <ul>
              {paths.map((path) => (
                <li key={path}>
                  <code>{path}</code>
                </li>
              ))}
            </ul>
            {more > 0 && (
              <p>
                {more} more {more === 1 ? 'path' : 'paths'} in this group.
              </p>
            )}
          </details>
        )
      })}
      {changed && (
        <p>The signatures still cover this package. Ask the publisher about the differences before using it.</p>
      )}
    </section>
  )
}

export function SourceFiles({
  expected,
  commit,
  rows,
}: {
  expected: string
  commit: string
  rows: Inspection['sourceRows']
}) {
  const { start, pending, error, clear } = useInspection()
  const [result, setResult] = useState<Comparison>()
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
            if (file) start({ op: 'sourceArchive', file, expected, commit, rows }, setResult, update)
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
      {result?.packageCheck && <PackageFiles check={result.packageCheck} />}
      <p>
        {rows?.some(([path]) => path === 'scape.pal')
          ? 'When the archive matches, Explorer also compares the packaged files with the source. It never follows links.'
          : 'A match confirms the source archive. Only Scapes have a separate package comparison.'}{' '}
        <a className="text-link" href="/docs#source-files" target="_blank" rel="noreferrer">
          How to check the source ↗
        </a>
      </p>
    </>
  )
}
