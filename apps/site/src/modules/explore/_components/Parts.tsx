'use client'
import { useId, useState } from 'react'
import { Icon } from '@/app/Icons'
import { download, Snippet } from '@/modules/docs/_components/Tools'
import type { Selection } from '@/modules/player/_components/Player'
import type { Edit, Entry, Field, Inspection, combine, selection } from '../_services/inspect'
import { mediaExample } from '../_domain/media'
import { ExpressionForm } from './Create'
import { Assistant } from './Assistant'
import { useInspection } from './useInspection'
import s from './Inspect.module.css'

type Review = (edit: Edit) => void
type Content = NonNullable<Inspection['content']>
const number = (n: number) => String(+n.toPrecision(7))
function Adjust({ field, review }: { field: Field; review: Review }) {
  const [mode, setMode] = useState<'local' | 'shared'>('local')
  const [text, update] = useState(String(field.current))
  const { min, max } = mode === 'shared' && field.shared ? field.shared : field
  const value = Number(text)
  const valid = text.trim() !== '' && Number.isFinite(value) && value >= min && value <= max
  const id = useId()
  return (
    <div className={s.adjust}>
      <div className={s.actions}>
        <label htmlFor={id}>
          {field.key === 'value' ? field.entry : field.key} {field.unit}
        </label>
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          step="any"
          value={text}
          onChange={(event) => update(event.target.value)}
        />
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={field.step || 'any'}
        value={valid ? value : field.current}
        aria-label={field.key + ' slider'}
        onChange={(event) => update(event.target.value)}
      />
      <div className={s.ends}>
        <span>{number(min)}</span>
        <span>{number(max)}</span>
      </div>
      {field.shared && (
        <fieldset className={s.scope}>
          <legend>Which file should change?</legend>
          <label>
            <input type="radio" name={id} checked={mode === 'local'} onChange={() => setMode('local')} />
            <span>This expression · {field.entry}</span>
          </label>
          <label>
            <input type="radio" name={id} checked={mode === 'shared'} onChange={() => setMode('shared')} />
            <span>Shared input · {field.shared.name}</span>
          </label>
        </fieldset>
      )}
      {!valid && (
        <p role="alert">
          Enter a number from {number(min)} to {number(max)}.
        </p>
      )}
      <button
        className={s.action}
        disabled={!valid || field.current === value}
        onClick={() => review({ kind: 'control', id: field.id, value, mode })}
      >
        Review change <Icon name="next" size={16} />
      </button>
    </div>
  )
}

function Controls({ entry, review, packageId }: { entry: Entry; review: Review; packageId: string }) {
  const [picked, set] = useState('')
  const fields = entry.controls
  if (!fields.length && entry.name.startsWith('screen/'))
    return (
      <p>
        This entry names a custom screen. Its controls come from the page that opens in the player. Reusing this entry
        copies the name only.
      </p>
    )
  if (!fields.length) return <p>This entry has no numeric controls.</p>
  const control =
    fields.find((c) => c.id === picked) ??
    fields.find((c) => !!c.shared) ??
    fields.find((c) => c.current !== undefined) ??
    fields[0]!
  return (
    <>
      <div className={s.label}>Controls from this expression</div>
      {fields.length > 1 && (
        <div className={s.fields}>
          {fields.map((field) => (
            <button key={field.id} aria-pressed={control.id === field.id} onClick={() => set(field.id)}>
              <span>{field.key === 'value' ? field.entry : field.group + ' · ' + field.key}</span>
              <strong>{field.current === undefined ? 'Live' : number(field.current) + ' ' + field.unit}</strong>
            </button>
          ))}
        </div>
      )}
      {control.current === undefined ? (
        <p>The player needs live inputs for this value. Open the Scape in the player to try it.</p>
      ) : (
        <>
          <Adjust key={control.id} field={control} review={review} />
          <Assistant key={'ask-' + control.id} field={control} packageId={packageId} review={review} />
        </>
      )}
    </>
  )
}

export function Parts({
  packageId,
  content,
  name,
  choose,
  review,
}: {
  packageId: string
  content: Content
  name: string
  choose: (name: string) => void
  review: Review
}) {
  const [query, filter] = useState('')
  const selected = content.entries.find((item) => item.name === name)
  const media = content.assets.find((item) => item.name === name)
  const names = [...content.entries, ...content.assets].map((entry) => entry.name).toSorted()
  const example = media && mediaExample(media.kind, media.name)
  const taken = example && names.includes(example.name)
  const matching = names.filter((n) => n.includes(query.toLowerCase().trim()))
  function go(next: string) {
    filter('')
    choose(next)
  }
  function links(label: string, paths?: string[]) {
    if (!paths?.length) return null
    return (
      <div className={s.links}>
        <span>{label}</span>
        {paths.map((n) =>
          names.includes(n) ? (
            <button key={n} onClick={() => go(n)}>
              {n}
            </button>
          ) : (
            <span key={n}>{n}</span>
          ),
        )}
      </div>
    )
  }
  return (
    <div className={s.grid}>
      <aside className={s.entries} aria-label="Package contents">
        <label>
          Find a part
          <input type="search" value={query} placeholder="Search by name" onChange={(e) => filter(e.target.value)} />
        </label>
        <div className={s.list}>
          {matching.map((n) => (
            <button key={n} aria-pressed={n === name} onClick={() => go(n)}>
              {n}
            </button>
          ))}
          {!matching.length && <p>No matching parts.</p>}
        </div>
      </aside>
      <div className={s.detail} key={name}>
        <h3>{name}</h3>
        {media && example && (
          <>
            <p>Media · {media.kind}</p>
            <Snippet
              title={example.layer && taken ? 'Layer for your picture' : 'Example for ' + example.name}
              code={example.layer && taken ? example.layer : example.text}
            />
            {taken ? (
              <p>
                {example.layer
                  ? 'Edit picture to add this layer inside its stack.'
                  : 'Choose a new play/ name under Add an expression and paste this example.'}
              </p>
            ) : (
              <button
                className={s.action}
                onClick={() => review({ kind: 'expression', name: example.name, text: example.text, create: true })}
              >
                Review {example.name}
              </button>
            )}
            <p className={s.hint}>
              {media.kind === 'sound'
                ? 'This plays the sound at the start of each bar.'
                : media.kind === 'video'
                  ? 'The video loops without sound.'
                  : 'This adds the file to the picture.'}
            </p>
          </>
        )}
        {selected?.fault && <p role="alert">{selected.fault}</p>}
        {!!selected?.missing.length && <p role="alert">Missing files · {selected.missing.join(', ')}</p>}
        {links('Reads', selected?.reads)}
        {links('Used by', selected?.usedBy ?? media?.usedBy)}
        {selected && (
          <>
            <pre>{selected.source}</pre>
            <ExpressionForm entry={selected} review={review} />
            <Controls packageId={packageId} entry={selected} review={review} />
            {selected.controls.length > 0 && (
              <p className={s.hint}>Values show the starting settings. Live inputs can change them during playback.</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function List({ name, values }: { name: string; values: string[] }) {
  return values.length ? (
    <p>
      <strong>{name}</strong> · {values.join(', ')}
    </p>
  ) : null
}

export function Reuse({
  name,
  view,
  play,
  evidence,
}: {
  name: string
  view: Inspection
  evidence: Selection
  play: (s: Selection) => void
}) {
  const { start, clear, pending, error } = useInspection()
  const [include, requestRelease] = useState(false)
  const [part, setPart] = useState<Awaited<ReturnType<typeof selection>>>()
  const [preview, show] = useState<Awaited<ReturnType<typeof combine>>>()
  const signed =
    view.approval && evidence.proof && evidence.trust
      ? { release: view.approval.id, proof: evidence.proof, trust: evidence.trust, later: evidence.later }
      : undefined
  const source = { file: view.file, pin: view.id, signed: part?.reference.mode === '@dynamic' ? signed : undefined }
  // The filename is fixed. The entry name and digest come from the core's strict package reader.
  return (
    <details
      className={s.disclosure}
      onToggle={(event) => {
        if (!event.currentTarget.open) clear()
        else if (!part) start({ op: 'part', source, entry: name }, setPart)
      }}
    >
      <summary>Reuse {name}</summary>
      {part && (
        <>
          <p>Keep these files together. Check that you have permission to reuse them.</p>
          <ul className={s.paths}>
            {part.paths.map((p) => (
              <li key={p}>
                <code>{p}</code>
              </li>
            ))}
          </ul>
          <List name="Settings from the receiving Scape" values={part.context} />
          <List name="Live inputs" values={part.signals} />
          <p>
            Part ID <code>{part.reference.closure}</code>
          </p>
          {signed && view.approval && (
            <div>
              <label>
                <input
                  type="checkbox"
                  checked={pending === 'part' ? include : part.reference.mode === '@dynamic'}
                  disabled={!!pending}
                  onChange={(e) => {
                    clear()
                    show(undefined)
                    requestRelease(e.target.checked)
                    start(
                      {
                        op: 'part',
                        source: { file: view.file, pin: view.id, signed: e.target.checked ? signed : undefined },
                        entry: name,
                      },
                      setPart,
                    )
                  }}
                />{' '}
                Include the project, branch and release in the source record
              </label>
              {part.reference.mode === '@dynamic' && (
                <>
                  <p>
                    The reference and any remix you save will name <bdi>{part.reference.project}</bdi> ·{' '}
                    <bdi>{part.reference.branch}</bdi> · release {part.reference.sequence}. They leave out your trust
                    file.
                  </p>
                  <p>
                    To check for a change, choose a reference you saved for this part in this release or the one before
                    it. Keep its original file name. The comparison never updates your work.
                  </p>
                  <label>
                    Earlier source record
                    <input
                      type="file"
                      accept=".json"
                      disabled={!!pending}
                      onChange={(e) => {
                        const saved = e.target.files?.[0]
                        e.target.value = ''
                        if (saved) {
                          clear()
                          setPart({ ...part, update: 'selected' })
                          start({ op: 'part', source, entry: name, saved }, setPart)
                        }
                      }}
                    />
                  </label>
                  {part.update === 'available' && (
                    <p role="status" className={s.notice}>
                      The part or one of its dependencies changed. Try it in a copy before deciding.
                    </p>
                  )}
                  {part.update === 'unchanged' && (
                    <p role="status" className={s.notice}>
                      The part and its dependencies have the same ID as before.
                    </p>
                  )}
                </>
              )}
            </div>
          )}
          <p>
            The part ID can stay the same when comments or file extensions change. Keep the reference and the source
            package to check the exact files.
          </p>
          <div className={s.actions}>
            <button
              className={s.action}
              onClick={() => download(new File([view.file], 'source.scape', { type: 'application/octet-stream' }))}
            >
              Save source.scape <Icon name="download" size={16} />
            </button>
            <button
              className={s.action}
              disabled={!!pending}
              onClick={() => download(new File([part.record.body], part.record.name, { type: 'application/json' }))}
            >
              Save reference <Icon name="download" size={16} />
            </button>
          </div>
          <h3>Try it in another Scape</h3>
          <p>
            Choose the Scape that will receive this part. The preview leaves both files intact. It keeps the receiving
            Scape’s ideas and adds a record of the part you borrowed.
          </p>
          <label>
            Receiving Scape
            <input
              key={part.reference.mode}
              disabled={!!pending && pending !== 'combine'}
              type="file"
              accept=".scape"
              onChange={(e) => {
                clear()
                show(undefined)
                const host = e.target.files?.[0]
                if (host) start({ op: 'combine', source, entry: name, host }, show)
              }}
            />
          </label>
          {preview && (
            <div className={s.notice}>
              <List name="Adds" values={preview.added} />
              <List name="Replaces" values={preview.changed} />
              <List name="Can affect" values={preview.affected} />
              {!preview.added.length && !preview.changed.length && <p>This Scape already contains the same files.</p>}
              {preview.contextChanged && (
                <p>The receiving Scape supplies different settings. This part may behave differently.</p>
              )}
              {preview.added.includes(name) && !preview.affected.length && (
                <p>The new part may need a connection before you can see or hear it.</p>
              )}
              {preview.omitted > 0 && <p>The copy leaves out {preview.omitted} files for custom screens.</p>}
              <p>The new copy has no owner signature. The source record identifies the part by its ID.</p>
              <div className={s.actions}>
                <button className={s.action} onClick={() => play({ file: preview.file, pin: preview.pin })}>
                  Open preview <Icon name="enter" size={16} />
                </button>
                <button className={s.action} onClick={() => download(preview.file)}>
                  Save remix <Icon name="download" size={16} />
                </button>
              </div>
            </div>
          )}
          <h3>Use the command line</h3>
          <p>
            Save <code>source.scape</code> next to your project folder. Run this inside the project. It lists the
            changes without writing any files.
          </p>
          <Snippet
            title="Preview with the client"
            code={
              'xpscapes borrow ../source.scape ' +
              part.reference.entry +
              ' --pin ' +
              part.reference.manifest +
              ' --dry-run'
            }
          />
          <p>
            The ID checks that the package matches the one you opened. It cannot tell you who made it.{' '}
            <a href="/docs#reuse" target="_blank" rel="noreferrer">
              How reuse works ↗
            </a>
          </p>
        </>
      )}
      {pending && (
        <p role="status">
          Checking files… <button onClick={clear}>Cancel</button>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  )
}
