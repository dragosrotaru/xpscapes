import type { Metadata } from 'next'
import { ScapePlayerPage } from '@/modules/explore/_components/ScapePlayerPage'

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
  return { title: label }
}

export default async function ScapeRoute({ params, searchParams }: Props) {
  const { slug } = await params
  const { node, release } = await searchParams
  return <ScapePlayerPage slug={slug} node={node} releaseId={release} />
}
