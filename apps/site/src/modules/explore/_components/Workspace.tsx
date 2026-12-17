'use client'
import { useState, useRef } from 'react'
import { encodeReference } from '../../../../../../packages/scape-core/src/modules/package/_domain/reuse'
import { Icon } from '@/app/Icons'
import type { Selection } from '@/modules/player/_components/Player'
import { download } from '@/modules/docs/_components/Tools'
import type { Release, ListedPart } from '../_services/catalog'
import type { Inspection, Edit, change } from '../_services/inspect'
import { useInspection } from './useInspection'
import { Parts, Reuse } from './Parts'
import s from './Inspect.module.css'

type Props = {
  original: Inspection
  source: Selection & { listing?: Release; part?: ListedPart }
  play: (value: Selection) => void
  changed: (value: boolean) => void
}
type Revision = Awaited<ReturnType<typeof change>>
const asFile = (file: File, name: string) => new File([file], name, { type: 'application/octet-stream' })

function Proof({
  view,
  source,
  verified,
}: {
  view: Inspection
  source: Selection & { listing?: Release }
  verified: (source: Selection, view: Inspection) => void
}) {
  const [proof, chooseProof] = useState(source.proof)
  const [trust, chooseTrust] = useState<File>()
  const { start, pending, error, clear } = useInspection()
  if (view.approval) {
    const record = view.approval
    return (
      <div className={s.verified} role="status">
        <b>
          <Icon name="tick" size={16} /> Owner approval verified against your trust file
        </b>
        <p>
          {record.project} · {record.branch} · Release {record.sequence}
        </p>
        <p>
          {record.freshness === 'same'
            ? 'This matches the release in your trust file.'
            : record.freshness === 'next'
              ? 'This follows the release in your trust file.'
              : 'Your file has no previous release to compare.'}{' '}
          A newer release may exist.
        </p>
      </div>
    )
  }
  return (
    <details className={s.disclosure}>
      <summary>Check owner approval</summary>
      <p>
        The file checks passed. You still need to check who approved these files. Get the proof with the Scape. Use a
        trust file that lists owners you have checked separately.
      </p>
      <p>
        <a href="/docs#releases" target="_blank" rel="noreferrer">
          How to check a release ↗
        </a>
      </p>
      <div className={s.pair}>
        {source.proof ? (
          <span>The node supplied a proof. Check it against your own records.</span>
        ) : (
          <label>
            Release proof{' '}
            <input
              type="file"
              accept=".json"
              onChange={(e) => {
                clear()
                chooseProof(e.target.files?.[0])
              }}
            />
          </label>
        )}
        <label>
          Your trust file{' '}
          <input
            type="file"
            accept=".json"
            onChange={(e) => {
              clear()
              chooseTrust(e.target.files?.[0])
            }}
          />
        </label>
      </div>
      <button
        className={s.action}
        disabled={!proof || !trust || !!pending}
        onClick={() => {
          if (proof && trust)
            start(
              {
                op: 'open',
                source: { file: view.file, pin: view.id },
                evidence: { proof, trust, listing: source.listing },
              },
              (result) => verified({ file: source.file, pin: source.pin, proof, trust }, result),
            )
        }}
      >
        {pending ? 'Checking…' : 'Check signature'}
      </button>
      {error && <p role="alert">Owner approval failed. {error}</p>}
    </details>
  )
}

function Ideas({ view, review }: { view: Inspection; review: (edit: Edit) => void }) {
  const [parent, choose] = useState('')
  const [text, write] = useState('')
  const ideas = view.ideas
  const numberOf = (id: string) => ideas.findIndex((idea) => idea.id === id) + 1
  return (
    <details className={s.disclosure}>
      <summary>Ideas behind this work · {ideas.length}</summary>
      {ideas.length > 0 && (
        <ol className={s.trail}>
          {ideas.map((idea) => (
            <li key={idea.id}>
              <bdi>{idea.text}</bdi>
              {idea.parents.length > 0 && (
                <small>Replies to {idea.parents.map((id) => '#' + numberOf(id)).join(', ')}</small>
              )}
              <details>
                <summary>Show IDs</summary>
                <p>
                  Idea <code>{idea.id}</code>
                </p>
                {idea.work && (
                  <p>
                    Source package <code>{idea.work}</code>
                  </p>
                )}
              </details>
            </li>
          ))}
        </ol>
      )}
      <p>
        Write the idea you want to share. Anyone who gets your copy can read these words and see the ID of the version
        you started from.
      </p>
      {ideas.length > 0 && (
        <label>
          Reply to
          <select value={parent} onChange={(e) => choose(e.target.value)}>
            <option value="">Start a new idea</option>
            {ideas.map((idea, i) => (
              <option key={idea.id} value={idea.id}>
                #{i + 1} · {idea.text.slice(0, 70)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Your public idea
        <textarea
          rows={3}
          maxLength={4096}
          value={text}
          onChange={(e) => write(e.target.value)}
          placeholder="What made you change this Scape?"
        />
      </label>
      <button className={s.action} disabled={!text.trim()} onClick={() => review({ kind: 'idea', parent, text })}>
        Review idea
      </button>
    </details>
  )
}

function Page({ text, review }: { text: string; review: (edit: Edit) => void }) {
  const [value, type] = useState(text)
  return (
    <>
      <label>
        Page text
        <textarea rows={9} value={value} onChange={(event) => type(event.target.value)} />
      </label>
      <button
        disabled={!value.trim() || value === text}
        className={s.action}
        onClick={() => review({ kind: 'page', text: value })}
      >
        Review page
      </button>
    </>
  )
}

function Review({
  revision,
  play,
  accept,
  cancel,
}: {
  revision: Revision
  play: Props['play']
  accept: () => void
  cancel: () => void
}) {
  const { detail, next } = revision
  return (
    <section className={s.review} aria-label="Review your change">
      <p className={s.kicker}>One file changes</p>
      <h3>{detail.path}</h3>
      {detail.affected.length > 0 && (
        <p>
          Also affects <b>{detail.affected.join(', ')}</b>
        </p>
      )}
      {detail.differences.length > 0 && (
        <ul className={s.changes}>
          {detail.differences.slice(0, 16).map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      {detail.differences.length > 16 && <small>Showing 16 of {detail.differences.length} controls.</small>}
      <div className={s.pair}>
        {detail.before && (
          <div>
            Before<pre>{detail.before}</pre>
          </div>
        )}
        <div>
          After<pre>{detail.after}</pre>
        </div>
      </div>
      <p>The edited copy has no owner signature. It keeps the other files from this package.</p>
      <div className={s.actions}>
        <button className={s.primary} onClick={accept}>
          Keep change <Icon name="tick" size={16} />
        </button>
        <button className={s.action} onClick={() => play({ file: next.file, pin: next.id })}>
          Preview copy <Icon name="enter" size={16} />
        </button>
        <button onClick={cancel}>Discard change</button>
      </div>
    </section>
  )
}

function Records({ view, choose }: { view: Inspection; choose: (name: string) => void }) {
  const { credits, invalid } = view.sources
  const [query, filter] = useState('')
  const [limit, more] = useState(12)
  if (!credits.length && !invalid.length) return null
  const matches = credits.filter(({ reference: r }) =>
    [r.entry, r.closure, r.manifest, r.mode === '@dynamic' ? r.project : ''].some((v) =>
      v.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  )
  return (
    <details className={s.disclosure}>
      <summary>
        Source credits · {credits.length}
        {invalid.length ? ' · Check records' : ''}
      </summary>
      <p>
        The author included these references. A reference records an earlier part. The copy here may have changed. Check
        the original package and its approval separately.
      </p>
      {invalid.length > 0 && (
        <p role="alert">
          Could not check {invalid.length} source {invalid.length === 1 ? 'record' : 'records'}. The first is{' '}
          <code>{invalid[0]}</code>. Check the file name and contents before you reuse the package.
        </p>
      )}
      {credits.length > 12 && (
        <label>
          Search credits
          <input
            type="search"
            value={query}
            onChange={(e) => {
              filter(e.target.value)
              more(12)
            }}
          />
        </label>
      )}
      {matches.slice(0, limit).map(({ name, reference: r }) => {
        const present =
          view.content?.entries.some((e) => e.name === r.entry) || view.content?.assets.some((a) => a.name === r.entry)
        return (
          <article key={name}>
            <h3>{r.entry}</h3>
            <p>
              Part ID <code>{r.closure}</code>
              <br />
              Source package <code>{r.manifest}</code>
            </p>
            {r.mode === '@dynamic' && (
              <p>
                Recorded release · <bdi>{r.project}</bdi> · <bdi>{r.branch}</bdi> · #{r.sequence}
                <br />
                <code>{r.release}</code>
              </p>
            )}
            <div className={s.actions}>
              {present && (
                <button className={s.action} onClick={() => choose(r.entry)}>
                  Inspect current part
                </button>
              )}
              <button
                className={s.action}
                onClick={() => download(new File([encodeReference(r)], name, { type: 'application/json' }))}
              >
                Save source record
              </button>
            </div>
          </article>
        )
      })}
      {limit < matches.length && <button onClick={() => more(limit + 12)}>More credits</button>}
      {!matches.length && !!query && <p>No matching credits.</p>}
    </details>
  )
}
function Screens({ view }: { view: Inspection }) {
  if (!view.screens.length) return null
  return (
    <div className={s.notice}>
      <strong>{view.screens.length === 1 ? 'Custom screen' : 'Custom screens'}</strong>
      <p>A screen can contain its own code and controls. Explorer reads its file list without running that code.</p>
      <ul className={s.paths}>
        {view.screens.map(({ name, count, hasPage }) => (
          <li key={name}>
            <code>{name}</code> · {count === 1 ? '1 file' : count + ' files'}
            {hasPage ? (
              <p>
                To check compatibility in the player, choose <strong>Open {name.replaceAll('-', ' ')}</strong>. The
                player can reject unsupported pages or scripts it has not reviewed.
              </p>
            ) : (
              <p>
                The package has no <code>public/screens/{name}/index.html</code>. Ask the author for the screen files or
                the source branch to see this part.
              </p>
            )}
          </li>
        ))}
      </ul>
      <p>Keeping an edit preserves these files. Reusing an expression leaves out the screen program.</p>
    </div>
  )
}

export function Workspace({ source, original, play, changed }: Props) {
  const [base, verify] = useState(original)
  const [evidence, saveEvidence] = useState(source)
  const [revisions, update] = useState<Inspection[]>([])
  const [proposal, show] = useState<Revision>()
  const [entry, choose] = useState(source.part?.entry ?? '')
  const { start, pending, error, clear } = useInspection()
  const focus = useRef<HTMLDivElement>(null)
  const view = revisions.at(-1) ?? base
  const edited = view !== base
  const content = view.content
  const name =
    entry ||
    content?.entries.find((e) => e.name.startsWith('control/') && e.controls.length)?.name ||
    content?.entries[0]?.name ||
    content?.assets[0]?.name
  function move() {
    requestAnimationFrame(() => {
      focus.current?.focus({ preventScroll: true })
      focus.current?.scrollIntoView({ block: 'start' })
    })
  }
  function apply(history: Inspection[]) {
    clear()
    show(undefined)
    update(history)
    changed(history.length > 0)
    move()
  }
  const current = { file: view.file, pin: view.id }
  function review(edit: Edit) {
    start({ op: 'edit', source: current, edit }, (result) => {
      show(result)
      changed(true)
      move()
    })
  }
  function commit(next: Inspection) {
    // Bound undo history for large media. The original always remains available.
    const history = [...revisions, next]
    let total = 0
    for (let i = history.length - 1; i >= 0; i--) {
      total += history[i]!.file.size
      if (i < history.length - 1 && (total > 96 * 1024 * 1024 || history.length - i > 12)) {
        history.splice(0, i + 1)
        break
      }
    }
    apply(history)
  }
  const approved = !!view.approval
  return (
    <div className={s.workspace} data-workspace ref={focus} tabIndex={-1}>
      <div className={s.top}>
        <div>
          <div className={s.kicker}>
            {edited
              ? 'Edited copy · Unsigned'
              : approved
                ? 'Original · Approval checked'
                : 'Original · Owner not verified'}
          </div>
          <h2>
            <bdi>{content?.title ?? view.file.name}</bdi>
          </h2>
          <span className={s.stats}>
            {view.files.length} {view.files.length === 1 ? 'file' : 'files'}{' '}
            {content && (
              <>
                {' '}
                · Pal {content.language} · {content.entries.length}{' '}
                {content.entries.length === 1 ? 'expression' : 'expressions'}
                {content.assets.length > 0 &&
                  ' · ' + content.assets.length + ' media ' + (content.assets.length === 1 ? 'file' : 'files')}
              </>
            )}
          </span>
        </div>
        {!proposal && (
          <div className={s.actions}>
            <button className={s.primary} onClick={() => play(approved ? { ...evidence, ...current } : current)}>
              {content ? 'Open in player' : 'Read page'} <Icon name="enter" size={16} />
            </button>
            <button
              className={s.action}
              onClick={() => download(asFile(view.file, edited ? 'copy.scape' : 'source.scape'))}
            >
              {edited ? 'Download copy' : 'Download original'} <Icon name="download" size={16} />
            </button>
            {edited && (
              <button onClick={() => apply(revisions.slice(0, -1))}>
                {revisions.length === 1 ? 'Back to original' : 'Undo'}
              </button>
            )}
            {revisions.length > 1 && <button onClick={() => apply([])}>Back to original</button>}
          </div>
        )}
      </div>
      {!edited && source.part && (
        <div className={s.notice}>
          <p>
            Checked the ID of <strong>{source.part.entry}</strong> and its dependencies. Choose{' '}
            <strong>Reuse {source.part.entry}</strong> below the editor to try this part in another Scape.
          </p>
          <code>{source.part.id}</code>
        </div>
      )}
      <Screens view={view} />
      {proposal ? (
        <Review
          revision={proposal}
          accept={() => commit(proposal.next)}
          play={play}
          cancel={() => {
            show(undefined)
            changed(edited)
            move()
          }}
        />
      ) : (
        <div key={view.id}>
          {!edited && (
            <Proof
              view={view}
              source={source}
              verified={(inputs, verified) => {
                saveEvidence(inputs)
                verify(verified)
              }}
            />
          )}
          <details className={s.disclosure}>
            <summary>Package ID and file list</summary>
            <p>
              Package ID <code>{view.id}</code>
            </p>
            {content && content.requires.length > 0 && <p>Required features · {content.requires.join(', ')}</p>}
            {source.proof && !edited && (
              <button className={s.action} onClick={() => download(asFile(source.proof!, 'source.proof.json'))}>
                Download proof
              </button>
            )}
            <ul className={s.inventory}>
              {view.files.map((file) => (
                <li key={file.path}>
                  <code>{file.path}</code>
                  <span>
                    {file.role} · {file.size.toLocaleString('en-US')} B
                  </span>
                </li>
              ))}
            </ul>
          </details>
          <Records
            view={view}
            choose={(selectedEntry) => {
              clear()
              choose(selectedEntry)
              requestAnimationFrame(() =>
                focus.current?.querySelector('[data-editor]')?.scrollIntoView({ block: 'start' }),
              )
            }}
          />
          <div className={s.content} data-editor>
            {content && name ? (
              <Parts
                packageId={view.id}
                content={content}
                name={name}
                choose={(newName) => {
                  clear()
                  choose(newName)
                }}
                review={review}
              />
            ) : view.book !== undefined ? (
              <Page text={view.book} review={review} />
            ) : (
              <p>No Pal entries to edit. You can still check the files or add an idea.</p>
            )}
          </div>
          {pending && (
            <p role="status">
              Preparing your change… <button onClick={clear}>Cancel</button>
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {name && (
            <Reuse key={name + (view.approval?.id ?? '')} view={view} evidence={evidence} name={name} play={play} />
          )}
          <Ideas view={view} review={review} />
        </div>
      )}
    </div>
  )
}
