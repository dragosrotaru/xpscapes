export function createRepository(
  root: string,
  name: string,
  options: {
    owners: Record<string, string[]>
    signers: string
    mirrors?: string[]
  },
): string

export function mirror(source: string, target: string): void
