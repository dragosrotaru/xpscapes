import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import { Header } from './Header'
import { Star } from './Icons'
import './globals.css'

export const metadata: Metadata = {
  metadataBase: new URL('https://xpscapes.com'),
  title: { default: 'XP SCAPES', template: '%s · XP SCAPES' },
  description:
    'XP Scapes is a medium for sharing living software. Make a Scape out of words, images, music, code or an idea of your own.',
  openGraph: {
    images: [{ url: '/mirage.webp', width: 1800, height: 1080, alt: 'The head of Apollo in a field of neon light' }],
  },
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#main">
          Skip to content
        </a>
        <Header />
        {children}
        <footer className="footer">
          <a href="/" className="wordmark">
            XP SCAPES
          </a>
          <span className="eyebrow">
            <Star />
            Every expression becomes an instrument.
          </span>
        </footer>
      </body>
    </html>
  )
}
