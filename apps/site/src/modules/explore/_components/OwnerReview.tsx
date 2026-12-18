import { verificationMessage } from '../../../lib/verification-message'
import { download } from '@/modules/docs/_components/Tools'
import type { OwnerReview, OfferNotes as Notes, appliedOwners } from '../_services/owner-review'
import { LogsLeftOut } from './Ownership'
import s from './Inspect.module.css'

type Applied = ReturnType<typeof appliedOwners>
type Rival = OwnerReview['rivals'][number]
type Choice = Rival | OwnerReview['changes'][number]

function Ids({ ids }: { ids: readonly string[] }) {
  return (
    <ul>
      {ids.map((id) => (
        <li key={id}>
          <code>{id}</code>
        </li>
      ))}
    </ul>
  )
}

function Missing({ need }: { need: Applied['need'] }) {
  if (!need.length) return null
  return (
    <>
      <p>Ask the owners for these missing records before relying on a later change.</p>
      <ul>
        {need.map((item, index) => (
          <li key={index}>
            {item.kind === 'keylog' ? (
              <>
                The key history of <code>{item.person}</code>
                {item.after && (
                  <>
                    {' '}
                    after <code>{item.after}</code>
                  </>
                )}
              </>
            ) : item.kind === 'change' ? (
              <>The ownership change for version {item.version}</>
            ) : (
              <>
                The record <code>{item.id}</code>
              </>
            )}
          </li>
        ))}
      </ul>
    </>
  )
}

function Cut({ cut }: { cut: NonNullable<Applied['path'][number]['cut']> }) {
  return (
    <p>
      Starts at release {cut.from}.{' '}
      {cut.effectiveAfter ? (
        <>
          Last release under the previous rules <code>{cut.effectiveAfter}</code>
        </>
      ) : (
        'The previous owners had no releases on this branch.'
      )}
    </p>
  )
}

function Decision({ item }: { item: Choice }) {
  return (
    <>
      <p>
        Record <code>{item.id}</code>
      </p>
      <p>
        Found in{' '}
        {item.sources.map((source, index) => (
          <span key={source}>
            {index > 0 && ' and '}
            {source === 'trust' ? (
              'your trust file'
            ) : (
              <>
                the reply from <bdi>{source}</bdi>
              </>
            )}
          </span>
        ))}
      </p>
      {item.kind === 'change' ? (
        <>
          <p>
            The new rules require {item.threshold} of {item.owners.length} owners to sign.
          </p>
          <Ids ids={item.owners} />
          <Cut cut={item.cut} />
          <p>
            New policy <code>{item.policy}</code>
          </p>
          {!!item.joined.length && (
            <>
              <p>Joined the new policy</p>
              <Ids ids={item.joined} />
            </>
          )}
          {item.requiredSuites && (
            <>
              <p>Required types of keys</p>
              <Ids ids={item.requiredSuites} />
            </>
          )}
        </>
      ) : (
        <>
          {item.keep && (
            <p>
              Keep the change <code>{item.keep}</code>
            </p>
          )}
          {!!item.drop.length && (
            <>
              <p>Set aside these changes</p>
              <Ids ids={item.drop} />
            </>
          )}
        </>
      )}
      {!!item.approvedBy.length && (
        <>
          <p>Approved by</p>
          <Ids ids={item.approvedBy} />
        </>
      )}
    </>
  )
}

export function readyToVerify(review: OwnerReview) {
  return !review.stale && review.walk.status === 'valid'
}

export function offerNotes({ node, forked }: OwnerReview): Notes | undefined {
  return node && { node, forked }
}

function OfferNotes({ review }: { review: Notes }) {
  const { node, forked } = review
  if (!node) return null
  const report = node.report
  return (
    <div className={s.signed}>
      <p>
        Checked public records from <bdi>{node.origin}</bdi>. The server’s choices below are for comparison only.
      </p>
      {(node.added > 0 || node.ignored > 0) && (
        <p>
          Ownership records added to this review · {node.added}. Skipped · {node.ignored}. Explorer skips duplicates,
          unreadable records and changes for other branches or projects. Each added record still needs the right
          approvals.
        </p>
      )}
      <LogsLeftOut people={node.logsLeftOut} className={s.notice} />
      {node.logsIgnored > 0 && (
        <p className={s.notice}>
          Key histories skipped · {node.logsIgnored}. Check any missing records with the owners.
        </p>
      )}
      {report.status === 'current' &&
        (report.operatorChoices.length ? (
          <>
            <p>The server operator chose these records</p>
            <Ids ids={report.operatorChoices} />
          </>
        ) : (
          <p>The operator lists no choices.</p>
        ))}
      {report.status === 'conflict' && (
        <>
          <p>The node reports a conflict at version {report.version}.</p>
          {report.previousPolicy && (
            <p>
              Last shared policy on this node <code>{report.previousPolicy}</code>
            </p>
          )}
          <Ids ids={report.ids} />
        </>
      )}
      {report.status === 'unknown' && <p>The node did not identify a current policy.</p>}
      {forked.map((item) => (
        <p className={s.notice} key={item.person}>
          Key logs disagree at entry {item.at} for <code>{item.person}</code>.{' '}
          {item.kept ? 'Explorer kept the history you already trusted.' : 'Check the correct history with this person.'}
        </p>
      ))}
      {node.forked.map((item) => (
        <p className={s.notice} key={item.person}>
          The node reports a separate copy of the key log for <code>{item.person}</code> at entry {item.at}. Confirm it
          with this person.
        </p>
      ))}
    </div>
  )
}

export function Review({ review, choose, busy }: { review: OwnerReview; choose: (id: string) => void; busy: boolean }) {
  const { walk, rivals, changes, policy } = review
  return (
    <div className={s.signed}>
      <p>
        <strong>Ownership history</strong> · <bdi>{review.project}</bdi> · <bdi>{review.branch}</bdi>
      </p>
      <p>
        Explorer starts at the first policy in your trust file and goes through each change of owners in it. This checks
        the rules for signing. Check the release separately.
      </p>
      <details>
        <summary>
          First policy · {policy.threshold} of {policy.owners.length} owners must sign
        </summary>
        <code>{review.first}</code>
        <Ids ids={policy.owners} />
      </details>
      <OfferNotes review={review} />
      {review.stale && (
        <div role="alert">
          <p>
            These owners changed the rules before or at the release you last accepted. That release no longer fits this
            history. Keep your trust file and confirm the change with the owners before continuing.
          </p>
          {review.stale.reset ? (
            <p>
              The last release before this change was #{review.stale.reset.sequence}. Compare its ID with the owners.{' '}
              <code>{review.stale.reset.id}</code>
            </p>
          ) : (
            <p>This change applies from the first release on this branch.</p>
          )}
        </div>
      )}
      {changes.map((item) => (
        <details key={item.id}>
          <summary>
            Version {item.version} · From release {item.cut.from}
          </summary>
          <Decision item={item} />
        </details>
      ))}
      {walk.status === 'valid' && (
        <>
          <p role="status">The last policy in this file is version {walk.steps.at(-1)!.version}.</p>
          {walk.steps
            .flatMap((step) => step.warnings)
            .map((text, i) => (
              <p key={i} className={s.notice}>
                {verificationMessage(text)}
              </p>
            ))}
          <Missing need={walk.pending} />
          {walk.candidates.map((item) => (
            <p key={item.id}>
              Unconfirmed change for version {item.version} from release {item.from} · <code>{item.id}</code>
            </p>
          ))}
        </>
      )}
      {walk.status === 'conflict' && (
        <>
          <p role="alert">
            Competing records for version {walk.version} prevent verification. Compare their IDs with the owners through
            a channel you already trust.
          </p>
          <p>
            Download a trust file with the change that you choose, and load it here. Your original file stays the same.
          </p>
        </>
      )}
      {walk.status === 'cannot-verify' && (
        <>
          <p role="alert">Explorer could not confirm the ownership history. Keep your last trusted copy.</p>
          {'reset' in walk && (
            <p>Your last accepted release may be on a different path. Check with the owners before you replace it.</p>
          )}
          <Missing need={walk.need} />
        </>
      )}
      {walk.status === 'invalid' && (
        <p role="alert">
          The ownership history failed its checks. Ask the owners for a current copy and verify it separately.
        </p>
      )}
      {rivals.map((item, i) => (
        <div key={item.id} className={s.rival}>
          <strong>
            {item.kind === 'change' ? 'Change' : 'Decision'} {i + 1} · Version {item.version}
            {item.chosen ? ' · Your choice' : ''}
          </strong>
          <Decision item={item} />
          {walk.status === 'conflict' && (
            <button className={s.action} type="button" disabled={busy} onClick={() => choose(item.id)}>
              Download trust file with choice {i + 1}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

export function VerifiedOwners({
  record,
  registry = false,
}: {
  record: { owners: Applied; next: File }
  registry?: boolean
}) {
  const { owners } = record
  return (
    <div className={s.signed}>
      {owners.notes && <OfferNotes review={owners.notes} />}
      <p>Policy version {owners.version} applies to this release.</p>
      {owners.warnings.map((text, i) => (
        <p key={i} className={s.notice}>
          {verificationMessage(text)}
        </p>
      ))}
      <Missing need={owners.need} />
      <details>
        <summary>Who could approve this release?</summary>
        {owners.path.map((step) => (
          <div className={s.rival} key={step.version}>
            <p>
              Version {step.version} · {step.policy.threshold} of {step.policy.owners.length} owners must sign
            </p>
            <p>
              Policy <code>{step.policy.id}</code>
            </p>
            <Ids ids={step.policy.owners} />
            {step.rotation && (
              <p>
                Change <code>{step.rotation}</code>
              </p>
            )}
            {step.cut && <Cut cut={step.cut} />}
          </div>
        ))}
      </details>
      <p>
        Keep this release as your checkpoint. Next time, load the new trust file so Explorer can detect an older or
        conflicting release. Keep it private.
      </p>
      <button type="button" className={s.action} onClick={() => download(record.next)}>
        {registry ? 'Save your next registry trust file' : 'Save your next trust file'}
      </button>
    </div>
  )
}
