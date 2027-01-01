import { compareUtf8 } from '@xpscapes/protocol/canonical'
import type { Lockfile } from '@xpscapes/protocol/lock'
import type {
  AttributionSource,
  PackageAttribution,
  PackageKind,
  PackageManifest,
  PackageReference,
} from '@xpscapes/protocol/pkg'

export type ExtraCreditEntry = {
  readonly scope: string
  readonly license?: string
  readonly attribution: PackageAttribution
  readonly references?: readonly PackageReference[]
}

export type ScapeCreditInput = {
  readonly title?: string
  readonly license?: string
  readonly attribution?: PackageAttribution
  readonly references?: readonly PackageReference[]
  readonly extraAttributions?: readonly ExtraCreditEntry[]
}

export type ManifestWithRef = {
  readonly ref?: string
  readonly manifest: PackageManifest
}

export type CreditedCreator = {
  readonly author: string
  readonly person?: string
  readonly packages: readonly string[]
}

export type CreditedSource = {
  readonly label: string
  readonly author?: string
  readonly url?: string
  readonly license: string
  readonly usedBy: readonly string[]
}

export type CreditedReference = PackageReference & {
  readonly usedBy: readonly string[]
}

export type CreditedPackage = {
  readonly ref: string
  readonly name: string
  readonly kind: PackageKind
  readonly version: string
  readonly author: string
  readonly authorName: string
  readonly license: string
}

export type AttributionRollup = {
  readonly creators: readonly CreditedCreator[]
  readonly licenses: readonly string[]
  readonly sources: readonly CreditedSource[]
  readonly references: readonly CreditedReference[]
  readonly packages: readonly CreditedPackage[]
}

type CreatorBucket = {
  author: string
  person?: string
  packages: Set<string>
}

type SourceBucket = {
  label: string
  author?: string
  url?: string
  license: string
  usedBy: Set<string>
}

type ReferenceBucket = {
  reference: PackageReference
  usedBy: Set<string>
}

function addCreator(
  buckets: Map<string, CreatorBucket>,
  attribution: PackageAttribution,
  scope: string,
  fallbackPerson?: string,
): void {
  const person = attribution.person ?? fallbackPerson
  const key = person !== undefined ? `p:${person}` : `a:${attribution.author.toLowerCase()}`
  const existing = buckets.get(key)
  if (existing) {
    existing.packages.add(scope)
    if (compareUtf8(attribution.author, existing.author) < 0) {
      existing.author = attribution.author
    }
    return
  }
  buckets.set(key, {
    author: attribution.author,
    ...(person !== undefined ? { person } : {}),
    packages: new Set([scope]),
  })
}

function addSources(
  buckets: Map<string, SourceBucket>,
  licenses: Set<string>,
  sources: readonly AttributionSource[] | undefined,
  scope: string,
): void {
  if (!sources) return
  for (const src of sources) {
    licenses.add(src.license)
    const key = `${src.label}\0${src.author ?? ''}\0${src.url ?? ''}\0${src.license}`
    const existing = buckets.get(key)
    if (existing) {
      existing.usedBy.add(scope)
      continue
    }
    buckets.set(key, {
      label: src.label,
      ...(src.author !== undefined ? { author: src.author } : {}),
      ...(src.url !== undefined ? { url: src.url } : {}),
      license: src.license,
      usedBy: new Set([scope]),
    })
  }
}

function addReferences(
  buckets: Map<string, ReferenceBucket>,
  references: readonly PackageReference[] | undefined,
  scope: string,
): void {
  if (!references) return
  for (const ref of references) {
    const target = ref.url ?? ref.ref ?? ''
    const key = `${ref.kind}\0${target}\0${ref.title}`
    const existing = buckets.get(key)
    if (existing) {
      existing.usedBy.add(scope)
      if (
        ref.publisher &&
        (!existing.reference.publisher || compareUtf8(ref.publisher, existing.reference.publisher) < 0)
      ) {
        existing.reference = { ...existing.reference, publisher: ref.publisher }
      }
      if (ref.notes && (!existing.reference.notes || compareUtf8(ref.notes, existing.reference.notes) < 0)) {
        existing.reference = { ...existing.reference, notes: ref.notes }
      }
      continue
    }
    buckets.set(key, {
      reference: { ...ref },
      usedBy: new Set([scope]),
    })
  }
}

function sortStrings(values: Iterable<string>): string[] {
  return [...values].toSorted(compareUtf8)
}

/**
 * Deterministically deduplicates and rolls up all creators, licenses, external sources,
 * and references from a Scape, its cryptographic lockfile, and optional full package manifests.
 */
export function collectAttributions(
  scapeCredits: ScapeCreditInput | null | undefined,
  lockfile: Lockfile | null | undefined,
  manifests?: readonly (PackageManifest | ManifestWithRef)[],
): AttributionRollup {
  const creatorBuckets = new Map<string, CreatorBucket>()
  const licenseSet = new Set<string>()
  const sourceBuckets = new Map<string, SourceBucket>()
  const referenceBuckets = new Map<string, ReferenceBucket>()
  const packageList: CreditedPackage[] = []

  const scapeScope = 'scape'
  if (scapeCredits) {
    if (scapeCredits.license) licenseSet.add(scapeCredits.license)
    if (scapeCredits.attribution) {
      addCreator(creatorBuckets, scapeCredits.attribution, scapeScope)
      addSources(sourceBuckets, licenseSet, scapeCredits.attribution.sources, scapeScope)
    }
    addReferences(referenceBuckets, scapeCredits.references, scapeScope)
    if (scapeCredits.extraAttributions) {
      for (const extra of scapeCredits.extraAttributions) {
        if (extra.license) licenseSet.add(extra.license)
        addCreator(creatorBuckets, extra.attribution, extra.scope)
        addSources(sourceBuckets, licenseSet, extra.attribution.sources, extra.scope)
        addReferences(referenceBuckets, extra.references, extra.scope)
      }
    }
  }

  if (lockfile) {
    const sortedEntries = [...lockfile.packages].toSorted((a, b) => compareUtf8(a.ref, b.ref))
    for (const entry of sortedEntries) {
      licenseSet.add(entry.license)
      // Key lockfile creator strictly on the verified cryptographic entry.author.
      addCreator(creatorBuckets, { ...entry.attribution, person: entry.author }, entry.ref)
      addSources(sourceBuckets, licenseSet, entry.attribution.sources, entry.ref)
      packageList.push({
        ref: entry.ref,
        name: entry.name,
        kind: entry.kind,
        version: entry.version,
        author: entry.author,
        authorName: entry.attribution.author,
        license: entry.license,
      })
    }
  }

  if (manifests) {
    for (const item of manifests) {
      const isWrapped = 'manifest' in item
      const manifest = isWrapped ? item.manifest : item
      const scope = isWrapped && item.ref ? item.ref : manifest.name
      licenseSet.add(manifest.license)
      addCreator(creatorBuckets, manifest.attribution, scope)
      addSources(sourceBuckets, licenseSet, manifest.attribution.sources, scope)
      addReferences(referenceBuckets, manifest.references, scope)
    }
  }

  const creators: CreditedCreator[] = [...creatorBuckets.values()]
    .map((bucket) => ({
      author: bucket.author,
      ...(bucket.person !== undefined ? { person: bucket.person } : {}),
      packages: sortStrings(bucket.packages),
    }))
    .toSorted((a, b) => compareUtf8(a.author, b.author) || compareUtf8(a.person ?? '', b.person ?? ''))

  const sources: CreditedSource[] = [...sourceBuckets.values()]
    .map((bucket) => ({
      label: bucket.label,
      ...(bucket.author !== undefined ? { author: bucket.author } : {}),
      ...(bucket.url !== undefined ? { url: bucket.url } : {}),
      license: bucket.license,
      usedBy: sortStrings(bucket.usedBy),
    }))
    .toSorted(
      (a, b) =>
        compareUtf8(a.label, b.label) ||
        compareUtf8(a.author ?? '', b.author ?? '') ||
        compareUtf8(a.url ?? '', b.url ?? '') ||
        compareUtf8(a.license, b.license),
    )

  const references: CreditedReference[] = [...referenceBuckets.values()]
    .map((bucket) => ({
      ...bucket.reference,
      usedBy: sortStrings(bucket.usedBy),
    }))
    .toSorted(
      (a, b) =>
        compareUtf8(a.kind, b.kind) ||
        compareUtf8(a.title, b.title) ||
        compareUtf8(a.url ?? a.ref ?? '', b.url ?? b.ref ?? ''),
    )

  return {
    creators,
    licenses: sortStrings(licenseSet),
    sources,
    references,
    packages: packageList,
  }
}
