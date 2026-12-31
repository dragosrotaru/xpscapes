import { Catalog } from '@/modules/explore/_components/Catalog'
import { Star } from '../Icons'

export const metadata = { title: 'Explorer' }
export default function Explore() {
  return (
    <main id="main" className="container inner">
      <p className="eyebrow">
        <Star />
        Explorer
      </p>
      <h1>Explore Scapes.</h1>
      <p className="lead">
        Browse live worlds from the official XP Scapes nodes, try an interactive demo, open a <code>.scape</code> file,
        or start your own — right in your browser.
      </p>
      <Catalog />
    </main>
  )
}
