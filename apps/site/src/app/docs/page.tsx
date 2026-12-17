import { Star } from '../Icons'
import { Contents } from '@/modules/docs/_components/Tools'
import { LessonProvider } from '@/modules/docs/_components/Iris'
import { Overview, Architecture, Start, Branches } from '@/modules/docs/_components/Foundations'
import { Language, Controls, Performance, Extension, Reuse } from '@/modules/docs/_components/Expression'
import { Hosting, Identity, Releases, Security } from '@/modules/docs/_components/Infrastructure'
import { People, Ideas, Trouble } from '@/modules/docs/_components/Sharing'
import s from '@/modules/docs/_components/Guide.module.css'

export const metadata = {
  title: 'Docs',
  description:
    'Make, change and share a Scape. Try the examples in your browser. Learn how XP Scapes stores files and checks signatures.',
}

const chapters = [
  ['overview', 'What is XP Scapes?', 'What is XP Scapes?', Overview],
  ['architecture', 'Files and programs', 'What does Ben need to open Iris?', Architecture],
  ['language', 'The Pal language', 'How does one value change sound and light?', Language],
  ['controls', 'Generated controls', 'Where does a slider come from?', Controls],
  ['performance', 'Sound and picture', 'How does Iris play a note?', Performance],
  ['local', 'Make a Scape', 'Make a Scape on your computer', Start],
  ['git', 'Branches and Git', 'How do two people change the same work?', Branches],
  ['reuse', 'Storage and reuse', 'How can Ben reuse one part of Iris?', Reuse],
  ['extensions', 'Plugins and players', 'What if the player lacks a feature?', Extension],
  ['people', 'Identity and keys', 'How does Ben know a key belongs to Jane?', Identity],
  ['releases', 'Check a release', 'Did Jane approve this copy?', Releases],
  ['hosting', 'Hosting and mirrors', 'Where can Ben get another copy?', Hosting],
  ['security', 'Post-quantum security', 'Who can sign a file? Who can read it?', Security],
  ['network', 'The social graph', 'How can Ben introduce you to Jane?', People],
  ['agents', 'Ideas, AI and MCP', 'How do you share the idea behind a change?', Ideas],
  ['reference', 'Troubleshooting', 'What went wrong?', Trouble],
] as const

const topics = chapters.map(([id, label]) => [id, label] as const)

export default function Docs() {
  return (
    <main id="main" className={s.guide}>
      <Contents topics={topics} />
      <div className={s.reader}>
        <LessonProvider>
          {chapters.map(([id, label, title, Content], index) => (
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
              <Content />
            </section>
          ))}
        </LessonProvider>
      </div>
    </main>
  )
}
