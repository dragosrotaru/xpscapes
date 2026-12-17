'use client'

import { useEffect, useState } from 'react'
import { checkExample, introduction, type LinkFacts } from '../_domain/evidence'
import s from './Labs.module.css'

const journey = [
  {
    label: 'Make',
    name: 'Jane’s branch',
    icon: <path d="M8 8v24m0-10c0-9 21 0 21-14M5 5h6v6H5zM5 29h6v6H5zM26 5h6v6h-6z" />,
    title: 'One gesture changes two things',
    body: 'Jane makes a Scape called Iris. When you move the glow slider up, the eye opens wider and the synth sounds brighter. Jane saves her changes on her branch and can keep working offline.',
    link: '#language',
    action: 'Inspect the files',
  },
  {
    label: 'Approve',
    name: 'XP client',
    icon: (
      <>
        <path d="m20 3 14 6v10q0 10-14 18Q6 29 6 19V9Z" />
        <path d="m13 19 5 5 9-10" />
      </>
    ),
    title: 'Jane chooses what leaves her machine',
    body: 'She selects the files, makes a package and signs a record of that version. The proof can travel separately. Tomorrow’s edits leave this approval intact.',
    link: '#releases',
    action: 'Check a proof',
  },
  {
    label: 'Host',
    name: 'XP node',
    icon: (
      <>
        <ellipse cx="20" cy="9" rx="15" ry="6" />
        <path d="M5 9v21c0 8 30 8 30 0V9M5 19c0 8 30 8 30 0" />
      </>
    ),
    title: 'A host makes a copy reachable',
    body: 'The node can serve the source history, an approved package and its proof. Jane can also give Ben the files directly. A different address can deliver the same bytes.',
    link: '#hosting',
    action: 'See what a node stores',
  },
  {
    label: 'Reply',
    name: 'Ben’s device',
    icon: <path d="m15 6-12 12 12 12v-8c12 0 16 3 21 12-1-17-8-21-21-21Z" />,
    title: 'Ben can become the next author',
    body: 'Ben checks the copy against records he trusts. He keeps the original, borrows the eye and connects it to his own words. His reply can have its own branch and owners.',
    link: '#reuse',
    action: 'Borrow an expression',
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

const cases = [
  ['original', 'First look'],
  ['same', 'Seen before'],
  ['edit', 'Change tempo'],
  ['branch', 'Wrong branch'],
  ['rollback', 'Replay old copy'],
] as const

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
            result === 'same'
              ? 'Verified. This matches the release you kept.'
              : 'Verified. With no previous record, freshness is unknown.',
          )
      },
      (error) => {
        if (active) report('Check stopped. ' + error.message)
      },
    )
    return () => {
      active = false
    }
  }, [test])
  return (
    <div className={s.lab}>
      <div className={s.caption}>Iris / one signature, five checks</div>
      <div role="group" aria-label="Choose evidence" className={s.choices}>
        {cases.map(([key, title]) => (
          <button key={key} aria-pressed={test === key} onClick={() => run(key)}>
            {title}
          </button>
        ))}
      </div>
      <div className={s.result}>
        <code>
          branch1:{test === 'branch' ? 'river' : 'iris'} · {test === 'edit' ? 121 : 120} BPM · release 0
        </code>
        <p>
          {test === 'rollback'
            ? 'You already accepted release 1.'
            : test === 'same'
              ? 'You kept the ID of release 0.'
              : 'You have no saved release.'}
        </p>
        <strong role="status">{message || 'Checking the signature…'}</strong>
      </div>
    </div>
  )
}

const facts = [
  ['met', 'Ben met Jane in person'],
  ['forward', 'Ben permits discovery with Jane'],
  ['back', 'Jane permits discovery with Ben'],
  ['exclude', 'Jane excludes you from this route'],
] as const

export function SocialLab() {
  const [inputs, set] = useState<LinkFacts>({ met: true, forward: true, back: true, exclude: false })
  const [result, report] = useState('')
  useEffect(() => {
    let active = true
    report('')
    introduction(inputs).then(
      (ok) => {
        if (active) report(ok ? 'This route qualifies for discovery.' : 'This route is closed.')
      },
      () => {
        if (active) report('This browser could not check the route.')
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
        <strong role="status">{result || 'Checking the path…'}</strong>
        <p>
          {!inputs.met
            ? 'An online meeting alone does not qualify.'
            : !inputs.forward || !inputs.back
              ? 'Both people must opt in.'
              : inputs.exclude
                ? 'Jane’s exclusion applies even with mutual consent.'
                : 'You still decide whether to accept Jane’s work.'}
        </p>
      </div>
    </div>
  )
}
