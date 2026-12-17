import { createHash } from 'node:crypto'

type Manifest = { name: string; version: string; file: string; bytes: number; sha256: string }
const digest = /^[0-9a-f]{64}$/

export function cliFilename(m: Pick<Manifest, 'name' | 'file' | 'version'>) {
  if (
    m.name !== 'xpscapes-cli' ||
    typeof m.version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(m.version) ||
    m.file !== 'xpscapes-cli-' + m.version + '.tgz'
  )
    throw Error('Invalid CLI release name.')
  return m.file
}

export function cliRelease(m: Manifest, data: Uint8Array, checksum: string) {
  const file = cliFilename(m)
  const hash = createHash('sha256').update(data).digest('hex')
  if (!data.length || data.length !== m.bytes || m.sha256 !== hash || checksum.trim() !== hash + '  ' + file)
    throw Error('The CLI archive or checksum differs from its manifest.')
  return { file, sha256: hash, version: m.version }
}

export function desktopRelease(env: Record<string, string | undefined>) {
  const url = env.XPSCAPES_DESKTOP_URL,
    sha256 = env.XPSCAPES_DESKTOP_SHA256
  if (!url && !sha256) return null
  const link = new URL(url ?? '')
  if (link.protocol !== 'https:' || link.password || link.username || !sha256 || !digest.test(sha256))
    throw Error('Set the public desktop HTTPS URL and matching SHA-256 digest together.')
  return { url: link.href, sha256 }
}
