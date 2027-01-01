'use client'

import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/app/Icons'
import styles from './Pathways.module.css'

type Props = {
  label: string
  code: string
}

export function CopySnippet({ label, code }: Props) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'fallback'>('idle')
  const preRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    if (status === 'idle') return
    const timer = setTimeout(() => setStatus('idle'), 2200)
    return () => clearTimeout(timer)
  }, [status])

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code)
      setStatus('copied')
    } catch {
      if (preRef.current) {
        window.getSelection()?.selectAllChildren(preRef.current)
      }
      setStatus('fallback')
    }
  }

  const buttonText = status === 'copied' ? 'Copied' : status === 'fallback' ? 'Select & copy' : 'Copy'
  const liveAnnouncement =
    status === 'copied'
      ? `Copied ${label} to clipboard.`
      : status === 'fallback'
        ? `Selected ${label}; press Copy to copy.`
        : ''

  return (
    <div className={styles.codeBox}>
      <div className={styles.codeBar}>
        <span>{label}</span>
        <button
          type="button"
          className={styles.copyBtn + (status === 'copied' ? ' ' + styles.copyBtnDone : '')}
          onClick={handleCopy}
          aria-label={`Copy ${label}`}
        >
          <Icon name={status === 'copied' ? 'tick' : 'copy'} size={13} />
          {buttonText}
        </button>
        <span className={styles.srOnly} aria-live="polite">
          {liveAnnouncement}
        </span>
      </div>
      <pre ref={preRef} className={styles.codePre}>
        <code>{code}</code>
      </pre>
    </div>
  )
}
