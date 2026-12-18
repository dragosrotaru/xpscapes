import { Star } from '../Icons'
import { LessonProvider } from '@/modules/docs/_components/Iris'
import { MarkdownDoc } from '@/modules/docs/_components/MarkdownDoc'
import { Contents } from '@/modules/docs/_components/Tools'
import { loadGuideChapters } from '@/modules/docs/_repo/docs-repo'
import s from '@/modules/docs/_components/Guide.module.css'

export const metadata = {
  title: 'Docs',
  description:
    'Make, change and share a Scape. Try the examples in your browser. Learn how XP Scapes stores files and checks signatures.',
}

const chapters = loadGuideChapters()
const topics = chapters.map(({ id, label }) => [id, label] as const)

export default function Docs() {
  return (
    <main id="main" className={s.guide}>
      <Contents topics={topics} />
      <div className={s.reader}>
        <LessonProvider>
          {chapters.map(({ id, label, title, blocks }, index) => (
            <section key={id} id={id} tabIndex={-1} aria-labelledby={id + '-heading'}>
              <a className={s.kicker} href={'#' + id}>
                <Star />
                {String(index + 1).padStart(2, '0')} / {index === 0 ? 'Documentation' : label}
              </a>
              {index === 0 ? (
                <h1 id={id + '-heading'}>
                  {title.slice(0, -1)}
                  <span>?</span>
                </h1>
              ) : (
                <h2 id={id + '-heading'}>{title}</h2>
              )}
              <MarkdownDoc blocks={blocks} variant="guide" />
            </section>
          ))}
        </LessonProvider>
      </div>
    </main>
  )
}
