import { nodeOrigin } from '@xpscapes/protocol/node/address'
import { VaultHttpError } from './security.ts'

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1'
}

/**
 * Validates and normalizes an `xpscapes-node@1` origin URL using the single shared protocol rule
 * (`@xpscapes/protocol/node/address`): `https:` origins or loopback `http:` only, with no credentials,
 * path, query, fragment, trailing dot, or non-canonical IPv4.
 */
export function normalizeVaultNodeOrigin(raw: string): string {
  try {
    return nodeOrigin(raw)
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : `Invalid node URL: ${raw}`)
  }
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
