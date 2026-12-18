'use client'

import { useEffect, useState } from 'react'
import { checkExample, checkHandover, introduction, type LinkFacts } from '../_domain/evidence'
import { archive, iris } from '../_domain/iris'
import sample from '../_domain/sample.json'
import { download } from './Tools'
import s from './Labs.module.css'

const journey = [
  {
    label: 'Make',
    name: 'Jane’s computer',
    icon: <path d="M8 8v24m0-10c0-9 21 0 21-14M5 5h6v6H5zM5 29h6v6H5zM26 5h6v6h-6z" />,
    title: 'One gesture changes two things',
    body: 'Jane makes a Scape called Iris. When you move the glow slider up, the eye opens wider and the synth sounds brighter. Jane can save her changes on her computer and keep working offline.',
    link: '#language',
    action: 'Try the slider',
  },
  {
    label: 'Approve',
    name: 'Jane’s signature',
    icon: (
      <>
        <path d="m20 3 14 6v10q0 10-14 18Q6 29 6 19V9Z" />
        <path d="m13 19 5 5 9-10" />
      </>
    ),
    title: 'Jane approves one version of Iris',
    body: 'Jane chooses which files to share. The XP Scapes app puts them in one file called a package. Jane signs a list of the contents with a key she keeps secret. Ben can use a second key that Jane shares to check her signature.',
    link: '#releases',
    action: 'Check Jane’s signature',
  },
  {
    label: 'Host',
    name: 'Shared server',
    icon: (
      <>
        <ellipse cx="20" cy="9" rx="15" ry="6" />
        <path d="M5 9v21c0 8 30 8 30 0V9M5 19c0 8 30 8 30 0" />
      </>
    ),
    title: 'Jane gives Ben a way to get the files',
    body: 'Jane can send the files to Ben directly. She can also put them on a server that runs XP Scapes. We call this server a node. Ben can download a copy from it.',
    link: '#hosting',
    action: 'See how hosting works',
  },
  {
    label: 'Reply',
    name: 'Ben’s device',
    icon: <path d="m15 6-12 12 12 12v-8c12 0 16 3 21 12-1-17-8-21-21-21Z" />,
    title: 'Ben makes his own version',
    body: 'Ben likes the way the eye moves. He copies the parts that draw the eye and makes it respond to different music. Jane’s original stays the same.',
    link: '#reuse',
    action: 'See what Ben needs to copy',
  },
] as const

export function Journey() {
  const [step, select] = useState(0)
  const item = journey[step]!
  return (
    <div className={s.lab}>
      <div className={s.caption}>How Jane shares a Scape with Ben</div>
      <div className={s.journey} role="group" aria-label="Follow Iris">
        {journey.map(({ label, name, icon }, i) => (
          <button key={label} aria-pressed={i === step} onClick={() => select(i)}>
            <svg
              aria-hidden="true"
              width="38"
              height="38"
              viewBox="0 0 40 40"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinejoin="round"
            >
              {icon}
            </svg>
            <strong>{label}</strong>
            <span>{name}</span>
          </button>
        ))}
      </div>
      <div aria-live="polite" className={s.result}>
        <strong>{item.title}</strong>
        <p>{item.body}</p>
        <a href={item.link}>{item.action} →</a>
      </div>
    </div>
  )
}

export function ExampleFiles() {
  const [error, report] = useState('')
  async function save(kind: 'package' | 'proof' | 'trust') {
    report('')
    try {
      if (kind === 'package') {
        const { data } = await archive(iris())
        download(new File([data], 'example.scape', { type: 'application/octet-stream' }))
      } else {
        download(
          new File([JSON.stringify(sample[kind], null, 2)], 'example.' + kind + '.json', { type: 'application/json' }),
        )
      }
    } catch {
      report('The browser could not create the file. Open this guide over HTTPS or on localhost and try again.')
    }
  }
  return (
    <div className={s.downloads} role="group" aria-label="Download the original example files">
      <button onClick={() => save('package')}>example.scape</button>
      <button onClick={() => save('proof')}>example.proof.json</button>
      <button onClick={() => save('trust')}>example.trust.json</button>
      {error && <span role="alert">{error}</span>}
    </div>
  )
}

const cases = [
  ['original', 'First download'],
  ['same', 'Same release'],
  ['edit', 'Change tempo'],
  ['branch', 'Wrong branch'],
  ['catalog', 'Wrong listing'],
  ['rollback', 'Older release'],
] as const

const trial = {
  original: 'Ben has no previous copy. This is his first check.',
  same: 'Ben has already accepted release 0. He gets the same file again.',
  edit: 'The signed copy plays at 120 BPM. Someone changed the download to 121 BPM.',
  catalog: 'Ben selects release 1 in the catalog. The server sends Jane’s original signed copy of release 0.',
  branch: 'Ben expects the River branch. The signed release names the Iris branch.',
  rollback: 'Ben has already accepted release 1. The server sends him release 0.',
}

function explain(error: unknown) {
  const reason = error instanceof Error ? error.message : ''
  if (reason === 'Manifest digest mismatch.')
    return 'The files have changed. The signature covers the original files. Ask for the original package.'
  if (
    reason === 'invalid — The release is of another branch.' ||
    reason === 'invalid — The release is of another project.'
  )
    return 'This copy belongs to a different branch. Check the address and the branch you selected.'
  if (reason === 'Release rollback. Keep the last accepted release.')
    return 'This copy is older than the one Ben kept. Keep release 1.'
  return 'The browser could not complete the check. Try a browser with Ed25519 support over HTTPS or on localhost.'
}

export function HandoverLab({ earlier, updated }: { earlier: string; updated: string }) {
  const [evidence, select] = useState(earlier)
  const [answer, show] = useState<Awaited<ReturnType<typeof checkHandover>> | 'error'>()

  useEffect(() => {
    let active = true
    checkHandover(evidence).then(
      (result) => {
        if (active) show(result)
      },
      () => {
        if (active) show('error')
      },
    )
    return () => {
      active = false
    }
  }, [evidence])

  return (
    <div className={s.lab}>
      <div className={s.caption}>Who can approve the next release?</div>
      <div role="group" aria-label="Jane’s key history" className={s.choices}>
        {[
          { label: 'Earlier key history', text: earlier },
          { label: 'Updated key history', text: updated },
        ].map(({ label, text }) => (
          <button
            key={label}
            type="button"
            aria-pressed={evidence === text}
            onClick={() => {
              if (evidence === text) return
              show(undefined)
              select(text)
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className={s.result} role="status">
        {!answer ? (
          'Checking the signed records…'
        ) : answer === 'error' ? (
          'This browser could not check the example. Try a browser with Ed25519 support over HTTPS or on localhost.'
        ) : (
          <>
            <div className={s.timeline}>
              <div>
                Release {answer.from - 1}
                <strong>Jane</strong>
              </div>
              <div>
                Release {answer.from}
                <strong>{answer.after ? 'Ben' : 'Handover unconfirmed'}</strong>
              </div>
            </div>
            <p>
              {answer.after
                ? 'The new entry shows Jane approved the handover. Ben can now approve release ' +
                  answer.from +
                  '. Earlier releases still use Jane’s key history.'
                : 'Ben signed the request to join. This copy of Jane’s key history has no approval for that request. A reader cannot accept Ben’s signature alone.'}
            </p>
          </>
        )}
      </div>
      {answer && answer !== 'error' && (
        <details className={s.changeIds}>
          <summary>Compare the IDs</summary>
          <p>Change request</p>
          <code>{answer.change}</code>
          <p>Jane’s person ID</p>
          <code>{answer.before}</code>
          {answer.after && (
            <>
              <p>Ben’s person ID</p>
              <code>{answer.after}</code>
            </>
          )}
        </details>
      )}
    </div>
  )
}

export function ProofLab() {
  const [test, run] = useState<Parameters<typeof checkExample>[0]>('original')
  const [message, report] = useState('')
  useEffect(() => {
    let active = true
    report('')
    checkExample(test).then(
      (result) => {
        if (active)
          report(
            result === 'different-selection'
              ? 'Jane’s signature is valid for release 0. Ben asked for release 1, so the app refuses this download.'
              : result === 'same'
                ? 'The signature matches. This is the same release Ben kept.'
                : 'The signature matches. Ben cannot tell if a newer release exists.',
          )
      },
      (error) => {
        if (active) report(explain(error))
      },
    )
    return () => {
      active = false
    }
  }, [test])
  return (
    <div className={s.lab}>
      <div className={s.caption}>Iris / check a signed copy</div>
      <div role="group" aria-label="Choose a situation" className={s.choices}>
        {cases.map(([key, title]) => (
          <button key={key} aria-pressed={test === key} onClick={() => run(key)}>
            {title}
          </button>
        ))}
      </div>
      <div className={s.result}>
        <p>{trial[test]}</p>
        <strong role="status">{message || 'Checking the signature…'}</strong>
      </div>
    </div>
  )
}

const facts = [
  ['met', 'Ben met Jane in person'],
  ['forward', 'Ben agrees to the introduction'],
  ['back', 'Jane agrees to the introduction'],
  ['exclude', 'Jane blocks this introduction for you'],
] as const

export function SocialLab() {
  const [inputs, set] = useState<LinkFacts>({ met: true, forward: true, back: true, exclude: false })
  const [result, report] = useState('')
  useEffect(() => {
    let active = true
    report('')
    introduction(inputs).then(
      (ok) => {
        if (active) report(ok ? 'Ben can introduce you to Jane.' : 'Ben cannot introduce you to Jane.')
      },
      () => {
        if (active) report('Your browser could not check the permissions.')
      },
    )
    return () => {
      active = false
    }
  }, [inputs])
  return (
    <div className={s.lab}>
      <div className={s.caption}>You → Ben → Jane</div>
      <div className={s.facts}>
        {facts.map(([key, label]) => (
          <label key={key}>
            <input type="checkbox" checked={inputs[key]} onChange={() => set({ ...inputs, [key]: !inputs[key] })} />
            {label}
          </label>
        ))}
      </div>
      <div className={s.result}>
        <strong role="status">{result || 'Checking permissions…'}</strong>
        <p>
          {!inputs.met
            ? 'Ben and Jane need a record of meeting in person.'
            : !inputs.forward || !inputs.back
              ? 'Both Ben and Jane must agree.'
              : inputs.exclude
                ? 'Jane can block this introduction even when both people usually agree.'
                : 'An introduction gives you no access to Jane’s private files.'}
        </p>
      </div>
    </div>
  )
}
