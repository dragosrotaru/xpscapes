export type GitObjectFormat = 'sha1' | 'sha256'

export function createRepository(
  root: string,
  name: string,
  options: {
    owners: Record<string, string[]>
    signers: string
    mirrors?: string[]
    objectFormat?: GitObjectFormat
  },
): string

export function mirror(source: string, target: string): void
