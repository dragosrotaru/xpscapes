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
    'Learn how XP Scapes connects living software, personal identity and shared history. Make a Scape, inspect its expressions and verify a release.',
}

const chapters = [
  ['overview', 'What is XP Scapes?', 'What is XP Scapes?', Overview],
  ['architecture', 'How it fits together', 'What travels with a Scape?', Architecture],
  ['local', 'Make a Scape', 'Run the creator client', Start],
  ['git', 'Branches and Git', 'One Scape per branch', Branches],
  ['language', 'The language', 'Read one file at a time', Language],
  ['controls', 'Generated controls', 'Follow an edit through the graph', Controls],
  ['performance', 'Sound and picture', 'From one note to one frame', Performance],
  ['extensions', 'Extensibility', 'Change the work, the vocabulary or the program', Extension],
  ['reuse', 'Storage and reuse', 'Keep a Scape or borrow a part', Reuse],
  ['hosting', 'Hosting and mirrors', 'How the XP Scapes host works', Hosting],
  ['people', 'Identity and keys', 'Recognize someone across hosts', Identity],
  ['releases', 'Release verification', 'What did the owners approve?', Releases],
  ['security', 'Post-quantum security', 'Signatures and private storage', Security],
  ['network', 'The social graph', 'Find people through people', People],
  ['agents', 'Ideas, AI and MCP', 'Keep the idea behind the code', Ideas],
  ['reference', 'Troubleshooting', 'Check the boundary that failed', Trouble],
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
