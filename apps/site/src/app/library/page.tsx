import type { Metadata } from 'next'
import { LibraryBrowser } from '@/modules/library/_components/LibraryBrowser'
import { Star } from '../Icons'

export const metadata: Metadata = {
  title: 'Library',
  description:
    'Browse signed Skills, Pal Lisp Expressions, media Content, Plugins, and Prompts distributed through your subscribed Venue channels.',
}

export default function LibraryPage() {
  return (
    <main id="main" className="container inner">
      <p className="eyebrow">
        <Star />
        Library · Venue Channels
      </p>
      <h1>Skills, Expressions &amp; Plugins.</h1>
      <p className="lead">
        Inspect signed packages distributed through your subscribed Venue channels — with full creator attribution, SPDX
        licenses, official references, and exact cryptographic pins.
      </p>
      <LibraryBrowser />
    </main>
  )
}
