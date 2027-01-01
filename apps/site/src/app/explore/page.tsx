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
        Discover Scapes through signed Curated Venues across the open network, try an interactive demo, or open a{' '}
        <code>.scape</code> file right in your browser.
      </p>
      <Catalog />
    </main>
  )
}
