import type { Metadata } from 'next'
import { ScapeInspectPage } from '@/modules/explore/_components/ScapeInspectPage'

type Props = {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ node?: string; release?: string }>
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  let label = slug
  try {
    label = decodeURIComponent(slug)
  } catch {
    // Keep raw slug if already unescaped.
  }
  return { title: `Inspect ${label}` }
}

export default async function ScapeInspectRoute({ params, searchParams }: Props) {
  const { slug } = await params
  const { node, release } = await searchParams
  return <ScapeInspectPage slug={slug} node={node} releaseId={release} />
}
