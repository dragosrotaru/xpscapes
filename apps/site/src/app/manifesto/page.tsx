import { Star } from '../Icons'
import { MarkdownDoc, renderInline } from '@/modules/docs/_components/MarkdownDoc'
import { loadManifesto } from '@/modules/docs/_repo/docs-repo'

const manifesto = loadManifesto()

export const metadata = { title: manifesto.title }

export default function Manifesto() {
  return (
    <main id="main" className="container inner manifesto">
      <p className="eyebrow">
        <Star />
        {manifesto.eyebrow}
      </p>
      <h1>{renderInline(manifesto.heading)}</h1>
      <article>
        <MarkdownDoc blocks={manifesto.blocks} variant="manifesto" />
      </article>
    </main>
  )
}
