import type { Metadata } from 'next'
import { SandboxWorkspace } from '@/modules/sandbox/_components/SandboxWorkspace'
import { Star } from '../Icons'

export const metadata: Metadata = {
  title: 'Sandbox',
  description:
    'Open a starter Scape or drop a local .scape archive, edit Pal Lisp entries live with real-time diagnostics, preview inside an isolated player and download a deterministic .scape archive.',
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
        Open a starter or drop a local <code>.scape</code> file. Edit Pal entries live, inspect required capabilities,
        preview inside an isolated player and export a deterministic archive — completely in your browser.
      </p>
      <SandboxWorkspace />
    </main>
  )
}
