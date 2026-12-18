export const ISLAND_NAMES = [
  'ManifestoCta',
  'Journey',
  'Writing',
  'Demo',
  'Files',
  'CliDownloadCheck',
  'CliInstallRiver',
  'PackageLab',
  'HandoverLab',
  'ProofLab',
  'ExampleFiles',
  'SourceLab',
  'SocialLab',
  'DocsNextLinks',
] as const

export type IslandName = (typeof ISLAND_NAMES)[number]

const ISLAND_SET: ReadonlySet<string> = new Set(ISLAND_NAMES)

export function isIslandName(name: string): name is IslandName {
  return ISLAND_SET.has(name)
}
