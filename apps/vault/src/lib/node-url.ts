import { VaultHttpError } from './security.ts'

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1'
}

/**
 * Validates and normalizes an `xpscapes-node@1` origin URL:
 * - Only `https:` origins, or `http:` strictly on local loopback (`127.0.0.1`, `localhost`, `[::1]`)
 * - Rejects embedded credentials, paths (other than `/`), query strings, and URL fragments
 */
export function normalizeVaultNodeOrigin(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new VaultHttpError(400, `Invalid node URL: ${raw}`)
  }
  const allowedProtocol =
    parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!allowedProtocol) {
    throw new VaultHttpError(400, `Node URL must use https:// (or http:// on localhost/127.0.0.1 only): ${raw}`)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new VaultHttpError(400, `Node URL must be a bare origin without credentials, path, query, or hash: ${raw}`)
  }
  return parsed.origin
}

/**
 * Validates an artifact download URL (`scapeUrl`, `proofUrl`, `trustUrl`):
 * - Only `https:`, or `http:` on local loopback (`127.0.0.1`, `localhost`, `[::1]`)
 * - Rejects embedded credentials and URL fragments
 */
export function validateRemoteArtifactUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new VaultHttpError(400, `Invalid artifact URL: ${raw}`)
  }
  const allowedProtocol =
    parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!allowedProtocol) {
    throw new VaultHttpError(400, `Artifact URL must use https:// (or http:// on localhost/127.0.0.1 only): ${raw}`)
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new VaultHttpError(400, `Artifact URL must not contain credentials or fragments: ${raw}`)
  }
  return parsed.toString()
}
