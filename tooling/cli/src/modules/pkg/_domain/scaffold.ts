import {
  PKG_FORMAT,
  PKG_KINDS,
  PKG_SLUG_RE,
  SPDX_LICENSE_RE,
  encodeRecord,
  isOpenSpdxLicense,
  readPackageManifest,
  type AttributionRollup,
  type LockEntry,
  type LockUpdatePlan,
  type PackageDirectoryValidation,
  type PackageKind,
  type PackageManifest,
  type PackageRuntime,
  type Value,
} from '../../../deps.ts'
import { sha256Hex } from '../../shared/_domain/bytes.ts'
import { wrongUse } from '../../shared/_domain/failure.ts'

export type ScaffoldSpec = {
  readonly manifest: PackageManifest
  readonly starterFile: { readonly path: string; readonly content: string }
}

const KIND_DEFAULTS: Readonly<
  Record<
    PackageKind,
    {
      readonly runtime: PackageRuntime
      readonly license: string
      readonly entryKey: string
      readonly entryPath: string
    }
  >
> = {
  plugin: { runtime: 'ts', license: 'MIT', entryKey: 'main', entryPath: 'index.ts' },
  expression: { runtime: 'pal', license: 'MIT', entryKey: 'main', entryPath: 'entry.pal' },
  content: { runtime: 'data', license: 'CC-BY-4.0', entryKey: 'main', entryPath: 'README.md' },
  skill: { runtime: 'markdown', license: 'CC-BY-4.0', entryKey: 'skill', entryPath: 'SKILL.md' },
  prompt: { runtime: 'markdown', license: 'CC-BY-4.0', entryKey: 'main', entryPath: 'prompt.md' },
  scape: { runtime: 'pal', license: 'MIT', entryKey: 'main', entryPath: 'scape.pal' },
}

export function titleFromSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(' ')
}

export function parsePackageKindArg(raw: string | undefined): PackageKind {
  if (!raw || !(PKG_KINDS as readonly string[]).includes(raw)) {
    throw wrongUse(`Give --kind as one of: ${PKG_KINDS.join(', ')}.`)
  }
  return raw as PackageKind
}

export function buildScaffold(options: {
  readonly kind: PackageKind
  readonly name: string
  readonly title?: string
  readonly license?: string
  readonly author?: string
  readonly person?: string
}): ScaffoldSpec {
  if (!PKG_SLUG_RE.test(options.name)) {
    throw wrongUse('Give --name a valid package slug (lowercase letters, digits, hyphens, 1..64 characters).')
  }
  const defaults = KIND_DEFAULTS[options.kind]
  const license = options.license ?? defaults.license
  if (!SPDX_LICENSE_RE.test(license)) {
    throw wrongUse(`Invalid SPDX license identifier: ${license}`)
  }
  const title = (options.title ?? titleFromSlug(options.name)).trim()
  const author = (options.author ?? 'XP Scapes Author').trim()

  const manifest = readPackageManifest({
    format: PKG_FORMAT,
    name: options.name,
    kind: options.kind,
    version: '0.1.0',
    title,
    description: `${title} (${options.kind} package for XP Scapes).`,
    runtime: defaults.runtime,
    license,
    attribution: {
      author,
      ...(options.person ? { person: options.person } : {}),
    },
    tags: [options.kind],
    entrypoints: {
      [defaults.entryKey]: defaults.entryPath,
    },
    references: [
      {
        kind: 'docs',
        title: 'XP Scapes Package Guide',
        url: 'https://xpscapes.net/docs/packages',
      },
    ],
  })

  let content: string
  switch (options.kind) {
    case 'skill':
      content = `# ${title}\n\nDescribe the workflow, setup steps, and verification notes for this skill.\n`
      break
    case 'expression':
      content = `;; ${title}\n(define ${options.name} (lambda (x) x))\n`
      break
    case 'plugin':
      content = `// ${title}\nexport const name = ${JSON.stringify(options.name)}\n`
      break
    case 'prompt':
      content = `# ${title}\n\nWrite a clear, reusable creative prompt that anyone can open with Try.\n`
      break
    case 'scape':
      content = `(scape ${JSON.stringify(title)})\n`
      break
    case 'content':
      content = `# ${title}\n\nList the media assets, license notes, and attribution sources included in this package.\n`
      break
  }

  return {
    manifest,
    starterFile: { path: defaults.entryPath, content },
  }
}

/** Deterministic `sha256:` digest of a validated canonical `PackageManifest`. */
export function manifestDigest(manifest: PackageManifest): string {
  const bytes = encodeRecord(manifest as unknown as Value)
  return 'sha256:' + sha256Hex(bytes)
}

export function formatValidationLines(dir: string, result: PackageDirectoryValidation): string[] {
  const lines: string[] = []
  if (result.ok && result.manifest) {
    const m = result.manifest
    const licenseKind = isOpenSpdxLicense(m.license) ? 'open SPDX' : 'custom SPDX'
    lines.push(`Package is valid: ${m.name}@${m.version} (${m.kind}, ${m.runtime})`)
    lines.push(`  Folder:     ${dir}`)
    lines.push(`  Title:      ${m.title}`)
    lines.push(`  License:    ${m.license} (${licenseKind})`)
    lines.push(`  Author:     ${m.attribution.author}${m.attribution.person ? ` (${m.attribution.person})` : ''}`)
    lines.push(`  Files:      ${result.files.length} (${result.totalBytes} bytes)`)
    lines.push(`  References: ${m.references?.length ?? 0}`)
    return lines
  }
  lines.push(`Package validation failed for ${dir}:`)
  for (const err of result.errors) {
    lines.push(`  - ${err}`)
  }
  return lines
}

export type PackageSearchHit = {
  readonly source: 'package' | 'venue'
  readonly ref: string
  readonly packageId?: string
  readonly venueId?: string
  readonly channelTitle?: string
  readonly name: string
  readonly kind: PackageKind
  readonly version: string
  readonly title: string
  readonly license: string
  readonly author: string
  readonly authorName?: string
  readonly release: string
  readonly tags: readonly string[]
}

export function formatSearchLines(query: string, node: string, hits: readonly PackageSearchHit[]): string[] {
  if (hits.length === 0) {
    return [`No packages found matching "${query}" on ${node}.`]
  }
  const lines = [`Found ${hits.length} ${hits.length === 1 ? 'package' : 'packages'} on ${node}:`]
  for (const hit of hits) {
    const origin = hit.source === 'venue' ? `venue ${hit.channelTitle ?? hit.venueId ?? ''}`.trim() : 'node packages'
    const authorDisplay = hit.authorName ? `${hit.authorName} (${hit.author})` : hit.author
    lines.push(`  ${hit.name}@${hit.version} [${hit.kind}]  ${hit.license}  (${origin})`)
    lines.push(`    Title:  ${hit.title}`)
    lines.push(`    Ref:    ${hit.ref}`)
    lines.push(`    Author: ${authorDisplay}`)
  }
  return lines
}

export function formatCreditsLines(rollup: AttributionRollup): string[] {
  const lines: string[] = ['Attribution & License Credits:']
  lines.push(`  Licenses: ${rollup.licenses.length > 0 ? rollup.licenses.join(', ') : '(none)'}`)
  lines.push(`  Creators (${rollup.creators.length}):`)
  for (const creator of rollup.creators) {
    const id = creator.person ? ` <${creator.person}>` : ''
    lines.push(`    - ${creator.author}${id} — ${creator.packages.join(', ')}`)
  }
  if (rollup.packages.length > 0) {
    lines.push(`  Locked Packages (${rollup.packages.length}):`)
    for (const pkg of rollup.packages) {
      lines.push(`    - ${pkg.ref} (${pkg.name}@${pkg.version}, ${pkg.kind}, ${pkg.license}) by ${pkg.authorName}`)
    }
  }
  if (rollup.sources.length > 0) {
    lines.push(`  External Sources (${rollup.sources.length}):`)
    for (const src of rollup.sources) {
      const by = src.author ? ` by ${src.author}` : ''
      const url = src.url ? ` (${src.url})` : ''
      lines.push(`    - ${src.label}${by} [${src.license}]${url}`)
    }
  }
  if (rollup.references.length > 0) {
    lines.push(`  References (${rollup.references.length}):`)
    for (const ref of rollup.references) {
      const target = ref.url ?? ref.ref ?? ''
      lines.push(`    - [${ref.kind}] ${ref.title}: ${target}`)
    }
  }
  return lines
}

export function formatUpdatePlanLines(plan: LockUpdatePlan, applied: boolean): string[] {
  const s = plan.summary
  const lines = [
    `${applied ? 'Applied' : 'Planned'} lockfile updates: ${s.patch} patch, ${s.minor} minor, ${s.major} major, ${s.unchanged} unchanged, ${s.blocked} blocked.`,
  ]
  for (const action of plan.actions) {
    if (action.status === 'unchanged') {
      lines.push(`  = ${action.ref} (${action.current.version}) unchanged`)
    } else if (action.status === 'add') {
      lines.push(`  + ${action.ref} (${action.candidate.version}) add`)
    } else if (action.status === 'update') {
      const flag = action.requiresExplicitApproval ? ' [requires --allow-major]' : ''
      lines.push(
        `  ~ ${action.ref}: ${action.current.version} -> ${action.candidate.version} (${action.change})${flag}`,
      )
    } else {
      lines.push(`  ! ${action.ref} BLOCKED (${action.reason}): ${action.message}`)
    }
  }
  return lines
}

export function formatAddedLines(entry: LockEntry, rollup: AttributionRollup): string[] {
  return [
    `Pinned ${entry.ref} (${entry.name}@${entry.version}, ${entry.kind}) into xpscapes.lock.json.`,
    `  Release:  ${entry.release}`,
    `  Tree:     ${entry.tree}`,
    `  Manifest: ${entry.manifest}`,
    `  Author:   ${entry.attribution.author} (${entry.author})`,
    `  License:  ${entry.license}`,
    '',
    ...formatCreditsLines(rollup),
  ]
}
