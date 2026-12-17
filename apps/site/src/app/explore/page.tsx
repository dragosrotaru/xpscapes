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
      <h1>Inside a Scape.</h1>
      <p className="lead">
        Start with your own words or code. Open a Scape to see how it works, change a copy or borrow a part.
      </p>
      <Catalog />
    </main>
  )
}
