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
      <h1>Explore a node.</h1>
      <p className="lead">
        A node is a place where people share Scapes. Find a branch, see where its copies live and check who signed a
        release.
      </p>
      <Catalog />
    </main>
  )
}
