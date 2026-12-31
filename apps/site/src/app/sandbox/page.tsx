import type { Metadata } from 'next'
import { SandboxWorkspace } from '@/modules/sandbox/_components/SandboxWorkspace'
import { Star } from '../Icons'

export const metadata: Metadata = {
  title: 'Sandbox',
  description:
    'Pick a starter Scape or drop a .scape file. Edit live, hear and see changes right away, and save your own copy — everything runs in your browser.',
}

export default function SandboxPage() {
  return (
    <main id="main" className="container inner sandbox-page">
      <p className="eyebrow">
        <Star />
        Sandbox
      </p>
      <h1>Remix a Scape.</h1>
      <p className="lead">
        Pick a starter Scape or drop a <code>.scape</code> file. Edit live, hear and see changes right away, and save
        your own copy — everything runs in your browser.
      </p>
      <SandboxWorkspace />
    </main>
  )
}
