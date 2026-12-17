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
        Pick a sound, a picture or a line of text. See what it uses. Change a copy and keep the original.
      </p>
      <Catalog />
    </main>
  )
}
