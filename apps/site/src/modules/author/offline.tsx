import { createRoot } from 'react-dom/client'
import '../../app/globals.css'
import { Star } from '../../app/Icons'
import { Feature } from '../mirage/_components/Feature'
import { unpack } from '../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { readScore } from './_domain/score'

async function start() {
  const element = document.getElementById('score')!
  const binary = atob(element.textContent!)
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  const { files } = await unpack(bytes)
  const { story, guided } = readScore(new TextDecoder().decode(files.get('content/story.pal')))
  document.title = story.title + ' · XP Scapes'
  createRoot(document.getElementById('root')!).render(
    <>
      <header className="mast cover">
        <span className="wordmark">
          <Star />
          XP SCAPES
        </span>
        <span className="eyebrow">Offline</span>
      </header>
      <main>
        <Feature opening={story} embedded={bytes} invite={guided} />
      </main>
      <aside className="credit container">Apollo Belvedere · Statens Museum for Kunst · CC0</aside>
    </>,
  )
}
void start().catch(() => {
  document.getElementById('root')!.textContent = 'Could not open this story. Get a new copy from its author.'
})
