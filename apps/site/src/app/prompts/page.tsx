import type { Metadata } from 'next'
import { PromptsFeed } from '@/modules/prompts/_components/PromptsFeed'
import { Star } from '../Icons'

export const metadata: Metadata = {
  title: 'Prompts',
  description:
    'Browse signed creative prompts from your subscribed Venue channels or draft your own in a local notebook, and click Try to build a brand-new Scape from scratch.',
}

export default function PromptsPage() {
  return (
    <main id="main" className="container inner">
      <p className="eyebrow">
        <Star />
        Prompts · Try From Scratch
      </p>
      <h1>Creative Prompts.</h1>
      <p className="lead">
        Explore signed prompts distributed through your Venue channels or keep a quick notebook right in your browser.
        Click <strong>Try</strong> on any prompt to generate your own original Scape from scratch.
      </p>
      <PromptsFeed />
    </main>
  )
}
