'use client'
import { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { Icon, Star } from './Icons'

const links = [
  ['/', 'Discover'],
  ['/explore', 'Explorer'],
  ['/sandbox', 'Sandbox'],
  ['/manifesto', 'Manifesto'],
  ['/docs', 'Docs'],
  ['/tools', 'Get XP Scapes'],
] as const

export function Header() {
  const path = usePathname()
  const [open, setOpen] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    document.querySelector<HTMLAnchorElement>('#primary a')?.focus({ preventScroll: true })
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
        toggle.current?.focus()
      }
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [open])
  return (
    <header
      className={'mast ' + (path === '/' ? 'cover ' : '') + (open ? 'expanded' : '')}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
      }}
    >
      <a href="/" className="wordmark" aria-label="XP SCAPES home">
        <Star />
        XP SCAPES
      </a>
      <nav aria-label="Site" id="primary">
        {links.map(([url, name]) => {
          const current = path === url || (url === '/tools' && path === '/packages')
          return (
            <a key={url} href={url} aria-current={current ? 'page' : undefined}>
              {name}
            </a>
          )
        })}
      </nav>
      <a className="identity-link" href="/identity" aria-current={path === '/identity' ? 'page' : undefined}>
        <Icon name="key" size={18} />
        Create identity
      </a>
      <button
        type="button"
        className="menu-icon"
        ref={toggle}
        onClick={() => setOpen(!open)}
        aria-controls="primary"
        aria-expanded={open}
        aria-label={open ? 'Close menu' : 'Open menu'}
      >
        <Icon name={open ? 'close' : 'menu'} />
      </button>
    </header>
  )
}
