'use client'
import { useEffect, useState, useRef } from 'react'
import { Review as OwnershipReview, VerifiedOwners, offerNotes, readyToVerify } from './OwnerReview'
import type { OwnerReview } from '../_services/owner-review'
import { noSourceId } from '../../source/_domain/report'
import { SourceFiles } from './SourceFiles'
import { LaterProofs } from './LaterProofs'
import { Publish } from './Publish'
import { SaveVersion } from './Drafts'
import { Assistant } from './Assistant'
import { ExpressionForm, MediaForm } from './Create'
import { Records } from './Records'
import { Icon } from '@/app/Icons'
import type { Selection } from '@/modules/player/_components/Player'
import { download } from '@/modules/docs/_components/Tools'
import type { Release, ListedPart } from '../_services/catalog'
import type { TrustSource } from '../_domain/venues-view'
import type { Inspection, Edit, change } from '../_services/inspect'
import { useInspection } from './useInspection'
import { Parts, Reuse } from './Parts'
import s from './Inspect.module.css'

type Props = {
  original: Inspection
  source: Selection & { created?: boolean; restored?: string; listing?: Release; part?: ListedPart }
  trustSource?: TrustSource
  play: (value: Selection) => void
  changed: (value: boolean, id?: string) => void
  saved: (id: string) => void
  stored: ReadonlySet<string>
}
type Revision = Awaited<ReturnType<typeof change>>
type Freshness = NonNullable<Inspection['approval']>['freshness']

// `openRelease` rejects `jump`, `fork`, `rollback` and `conflict` before approval reaches the UI.
// Map every protocol freshness value explicitly so none falls through to the `unknown` message.
const FRESHNESS: Record<Freshness, string> = {
  same: 'This matches the release in your trust file.',
  next: 'This follows the release in your trust file.',
  resolved:
    'Two releases had the same number. The owners signed this update to settle the split. It names both releases, including the one in your trust file.',
  unknown: 'Your file has no previous release to compare.',
  jump: 'This skips releases after the one in your trust file.',
  fork: 'This follows a different release than the one in your trust file.',
  rollback: 'This release is older than the one in your trust file.',
  conflict: 'This release has the same number as a different release in your trust file.',
}

const asFile = (file: File, name: string) => new File([file], name, { type: 'application/octet-stream' })

function Proof({
  view,
  source,
  trustSource,
  verified,
}: {
  view: Inspection
  source: Selection & { listing?: Release }
  trustSource: TrustSource
  verified: (source: Selection, view: Inspection) => void
}) {
  const [later, chooseLater] = useState<File[]>([])
  const [proof, chooseProof] = useState(source.proof)
  const [trust, chooseTrust] = useState<File>()
  const [review, showOwners] = useState<OwnerReview>()
  const [useNode, askNode] = useState(false)
  const from = source.listing?.reportSource
  const { start, pending, error, clear: cancel } = useInspection()
  function clear() {
    cancel()
    showOwners(undefined)
  }
  function check(verify: boolean) {
    if (!trust) return
    function checked(reading: OwnerReview) {
      showOwners(reading)
      if (!verify || !readyToVerify(reading) || !proof) return
      const evidence = { proof, trust: reading.file, later }
      start(
        {
          op: 'open',
          source: { file: view.file, pin: view.id },
          evidence: { ...evidence, listing: source.listing, notes: offerNotes(reading) },
        },
        (result) => verified({ file: source.file, pin: source.pin, ...evidence }, result),
      )
    }
    if (verify && review) return checked(review)
    clear()
    start({ op: 'owners', input: { file: trust, expected: source.listing, from: useNode ? from : undefined } }, checked)
  }
  const record = view.approval
  const isPersonalTrust = !!record && trustSource === 'user-trust'
  const isNodePreview = !!record && trustSource === 'node-preview'

  return (
    <>
      {record && (
        <div className={s.verified}>
          <b role="status">
            <Icon name="tick" size={16} />{' '}
            {isPersonalTrust
              ? 'Owner approval verified against your trust file'
              : 'Signed release verified (node preview)'}
          </b>
          <p>
            <bdi>{record.project}</bdi> · <bdi>{record.branch}</bdi> · Release {record.sequence}
          </p>
          {isPersonalTrust ? (
            <p>{FRESHNESS[record.freshness]} A newer release may exist.</p>
          ) : (
            <p>
              Verified against the preview trust record supplied by this node. Supply your own trust file below to
              confirm owner approval independently.
            </p>
          )}
          <VerifiedOwners record={record} allowSaveTrust={isPersonalTrust} />
          <details className={s.signed}>
            <summary>Signed release details</summary>
            <dl>
              <dt>Release ID</dt>
              <dd>
                <code>{record.id}</code>
              </dd>
              <dt>Git commit</dt>
              <dd>
                <code>{record.commit.id}</code>
              </dd>
              <dt>Source tree named by the owners</dt>
              <dd>
                {record.sourceTree ? (
                  <>
                    <code>{record.sourceTree}</code>
                    <SourceFiles
                      key={record.id}
                      expected={record.sourceTree}
                      commit={record.commit.id}
                      rows={view.sourceRows}
                    />
                  </>
                ) : (
                  noSourceId
                )}
              </dd>
              <dt>First ownership policy</dt>
              <dd>
                <code>{record.owners.first}</code>
              </dd>
              <dt>Policy that approved this release</dt>
              <dd>
                <code>{record.owners.applied}</code>
              </dd>
              {record.owners.rotation && (
                <>
                  <dt>Policy change</dt>
                  <dd>
                    <code>{record.owners.rotation}</code>
                  </dd>
                </>
              )}
              {record.previous && (
                <>
                  <dt>Previous release</dt>
                  <dd>
                    <code>{record.previous}</code>
                  </dd>
                </>
              )}
              {record.resolves && (
                <>
                  <dt>Releases named in the resolution</dt>
                  {record.resolves.map((id) => (
                    <dd key={id}>
                      <code>{id}</code>
                    </dd>
                  ))}
                </>
              )}
            </dl>
          </details>
        </div>
      )}
      {(!record || isNodePreview) && (
        <details
          className={s.disclosure}
          onToggle={(event) => {
            if (!event.currentTarget.open && pending) cancel()
          }}
        >
          <summary>{isNodePreview ? 'Verify with your own trust file' : 'Check owner approval'}</summary>
          <p>
            {isNodePreview
              ? 'The node supplied a preview trust record. To confirm owner identity independently, choose your own trust file below.'
              : 'The file checks passed. You still need to check who approved these files. Get the proof with the Scape. Use a trust file that lists owners you have checked separately.'}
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
          {from && (
            <div className={s.signed}>
              <label>
                <input
                  type="checkbox"
                  checked={useNode}
                  onChange={(event) => {
                    clear()
                    askNode(event.target.checked)
                  }}
                />{' '}
                Check public ownership records from <bdi>{from.origin}</bdi>
              </label>
              <p>
                The server can see which branch you ask about. Your trust file stays here. Explorer checks new records
                against it and keeps your own choices.
              </p>
            </div>
          )}
          <LaterProofs
            subject="Scape"
            files={later}
            choose={(files) => {
              clear()
              chooseLater(files)
            }}
          />
          <div className={s.actions}>
            <button className={s.action} type="button" disabled={!trust || !!pending} onClick={() => check(false)}>
              Review ownership
            </button>
            <button
              className={s.action}
              type="button"
              disabled={!trust || !proof || !!pending || (!!review && !readyToVerify(review))}
              onClick={() => check(true)}
            >
              {pending ? 'Checking…' : 'Check signature'}
            </button>
          </div>
          {review && (
            <OwnershipReview
              review={review}
              busy={!!pending}
              choose={(id) =>
                start({ op: 'choose', input: { file: review.file, expected: source.listing }, id }, download)
              }
            />
          )}
          {error && <p role="alert">Owner approval failed. {error}</p>}
        </details>
      )}
    </>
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

export function Workspace({ source, original, trustSource: initialTrustSource, play, changed, saved, stored }: Props) {
  const [base, verify] = useState(original)
  const [trustSource, setTrustSource] = useState<TrustSource>(initialTrustSource ?? 'user-trust')
  const [evidence, saveEvidence] = useState(source)
  const [revisions, update] = useState<Inspection[]>([])
  const [proposal, show] = useState<Revision>()
  const [entry, choose] = useState(source.part?.entry ?? '')
  const { start, pending, error, clear } = useInspection()
  const focus = useRef<HTMLDivElement>(null)
  const notice = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (error) notice.current?.scrollIntoView({ block: 'nearest' })
  }, [error])
  const view = revisions.at(-1) ?? base
  const edited = view !== base
  const content = view.content
  const name =
    (content?.entries.some((n) => n.name === entry) || content?.assets.some((n) => n.name === entry)
      ? entry
      : undefined) ||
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
    changed(!!source.created || !!source.restored || history.length > 0, (history.at(-1) ?? base).id)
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
    if (proposal?.focus) choose(proposal.focus)
    apply(history)
  }
  const local = !!source.created
  const approved = !!view.approval
  return (
    <div
      className={s.workspace}
      data-workspace
      ref={focus}
      tabIndex={-1}
      onInputCapture={(event) => {
        const input = event.target
        if (
          (input instanceof HTMLTextAreaElement || (input instanceof HTMLInputElement && input.type === 'text')) &&
          !input.closest('[data-save], [data-publish]')
        )
          changed(true)
      }}
    >
      <div className={s.top}>
        <div>
          <div className={s.kicker}>
            {local
              ? 'Local draft · Unsigned'
              : edited
                ? 'Edited copy · Unsigned'
                : approved
                  ? trustSource === 'node-preview'
                    ? 'Original · Signed release verified (node preview)'
                    : 'Original · Approval checked'
                  : source.restored
                    ? 'Reopened draft · Owner not verified'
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
              onClick={() =>
                download(
                  asFile(view.file, local || source.restored ? 'draft.scape' : edited ? 'copy.scape' : 'source.scape'),
                )
              }
            >
              {local || source.restored ? 'Download draft' : edited ? 'Download copy' : 'Download original'}{' '}
              <Icon name="download" size={16} />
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
      {!proposal && (
        <SaveVersion
          key={'save-' + view.id}
          id={view.id}
          file={view.file}
          title={source.restored || content?.title}
          onSave={saved}
          stored={stored.has(view.id)}
        />
      )}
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
            changed(local || !!source.restored || edited, view.id)
            move()
          }}
        />
      ) : (
        <div key={view.id}>
          {!local && !edited && (
            <Proof
              view={view}
              source={source}
              trustSource={trustSource}
              verified={(inputs, verified) => {
                saveEvidence(inputs)
                setTrustSource('user-trust')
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
          <Publish view={view} />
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
          {content && <Assistant key={view.id} language={content.language} packageId={view.id} review={review} />}
          {content && <MediaForm review={review} />}
          {content && <ExpressionForm review={review} first={!name} />}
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
              <p>Add an expression above. The controls will come from what you write.</p>
            )}
          </div>
          {pending && (
            <p role="status">
              Preparing your change… <button onClick={clear}>Cancel</button>
            </p>
          )}
          {error && (
            <p ref={notice} role="alert">
              {error}
            </p>
          )}
          {name && (
            <Reuse key={name + (view.approval?.id ?? '')} view={view} evidence={evidence} name={name} play={play} />
          )}
          <Ideas view={view} review={review} />
        </div>
      )}
    </div>
  )
}
