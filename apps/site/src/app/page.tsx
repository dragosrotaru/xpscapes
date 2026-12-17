import { readFileSync } from 'node:fs'
import { Icon, Star } from './Icons'
import { Feature } from '@/modules/mirage/_components/Feature'
import { readScore } from '@/modules/author/_domain/score'

export default function Home() {
  const { story, guided } = readScore(readFileSync('examples/mirage/content/story.pal', 'utf8'))
  return (
    <main id="main">
      <Feature opening={story} invite={guided} />
      <section id="about" className="story container">
        <p className="eyebrow">
          <Star />
          Our wager
        </p>
        <div>
          <h2>Art will be subversive again.</h2>
          <p>
            Imagine a million people hearing the same song. Now imagine a million answers, each one a world another
            person can step into.
          </p>
          <p>
            We call each world a Scape. You can change this one with a word, a gesture or an AI you choose. Keep the
            file. Give it to a friend. They can change the ending without asking us.
          </p>
          <a className="text-link" href="/manifesto">
            Read the manifesto <Icon name="next" />
          </a>
          <a className="text-link" href="/docs">
            Learn how Scapes work <Icon name="next" />
          </a>
          <a className="text-link" href="/tools">
            Take the tools <Icon name="download" />
          </a>
        </div>
      </section>
      <aside className="credit container">
        Apollo Belvedere ·{' '}
        <a
          href="https://commons.wikimedia.org/wiki/File:Apollo_Belvedere_-_KAS353.stl"
          rel="noreferrer"
          target="_blank"
        >
          3D scan by Statens Museum for Kunst
        </a>{' '}
        · CC0
      </aside>
    </main>
  )
}
