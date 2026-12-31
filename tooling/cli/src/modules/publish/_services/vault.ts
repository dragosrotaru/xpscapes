import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'

export const DEFAULT_VAULT_URL = 'http://127.0.0.1:4191'
export const MAX_VAULT_SCAPE_BYTES = 64 * 1024 * 1024

const VAULT_REQUEST_TIMEOUT_MS = 30_000
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const CSRF_META_RE = /<meta\s+name="xp-csrf"\s+content="([0-9a-f]+)"/i

export type SealedVaultScapeResponse = {
  readonly id: string
  readonly label: string
  readonly scope: string
  readonly kind?: 'scape' | 'note'
  readonly visibility?: 'private' | 'shared'
  readonly scapeTitle?: string
  readonly manifest?: string
  readonly recipientPersons?: readonly string[]
  readonly ciphertextId: string
  readonly envelopeId: string
  readonly cipherBytes: number
  readonly recipients: readonly string[]
  readonly syncedNodes: readonly string[]
  readonly createdAt: string
}

type LocalSessionRecord = {
  readonly sessionToken: string
  readonly port: number | null
  readonly homeDir: string | null
  readonly fromFile: boolean
}

export function normalizeLocalVaultOrigin(raw: string | undefined): string {
  const input = (raw ?? DEFAULT_VAULT_URL).trim()
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw wrongUse(`Invalid --vault address: ${input}. Expected a local URL such as ${DEFAULT_VAULT_URL}.`)
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw wrongUse(`--vault must point to a local loopback http:// address (for example ${DEFAULT_VAULT_URL}).`)
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw wrongUse(`Invalid --vault address: ${input}. Omit credentials, query parameters, and fragments.`)
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    throw wrongUse(`Invalid --vault address: ${input}. Use the base address without a path.`)
  }
  return parsed.origin
}

function canonicalDirPath(dir: string): string {
  const resolved = resolve(dir)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function vaultFetch(env: Env, url: string, init: RequestInit = {}): Promise<Response> {
  return env.fetch(url, {
    ...init,
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(VAULT_REQUEST_TIMEOUT_MS),
  })
}

async function verifyVaultDaemonHealth(env: Env, vaultOrigin: string): Promise<{ readonly homeDir: string }> {
  let res: Response
  try {
    res = await vaultFetch(env, `${vaultOrigin}/api/health`, { method: 'GET' })
  } catch (err) {
    throw new Failure(
      `Could not reach the local Vault daemon at ${vaultOrigin}: ${reason(err)} Start XP Scapes Vault and unlock your Backup Vault first.`,
    )
  }
  if (!res.ok) {
    throw new Failure(
      `The service at ${vaultOrigin} did not confirm Vault health (HTTP ${res.status}). Refusing to send credentials.`,
    )
  }
  const health = (await res.json().catch(() => ({}))) as {
    ok?: unknown
    app?: unknown
    homeDir?: unknown
  }
  if (
    health.ok !== true ||
    health.app !== 'xpscapes-vault@1' ||
    typeof health.homeDir !== 'string' ||
    !health.homeDir
  ) {
    throw new Failure(
      `The service at ${vaultOrigin} is not an XP Scapes Vault daemon (unexpected /api/health response). Refusing to send credentials.`,
    )
  }
  return { homeDir: health.homeDir }
}

function readLocalVaultSession(env: Env): LocalSessionRecord | null {
  const fromEnv = env.vars.XPS_VAULT_SESSION?.trim()
  if (fromEnv) {
    return { sessionToken: fromEnv, port: null, homeDir: null, fromFile: false }
  }
  const filePath = join(env.home, 'vault-session.json')
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      sessionToken?: unknown
      port?: unknown
      homeDir?: unknown
    }
    if (typeof parsed.sessionToken !== 'string' || !parsed.sessionToken.trim()) return null
    return {
      sessionToken: parsed.sessionToken.trim(),
      port: typeof parsed.port === 'number' && Number.isInteger(parsed.port) ? parsed.port : null,
      homeDir: typeof parsed.homeDir === 'string' && parsed.homeDir.trim() ? parsed.homeDir.trim() : null,
      fromFile: true,
    }
  } catch {
    return null
  }
}

async function fetchLocalCsrfToken(env: Env, vaultOrigin: string): Promise<string> {
  const fromEnv = env.vars.XPS_VAULT_TOKEN?.trim()
  if (fromEnv) return fromEnv
  let res: Response
  try {
    res = await vaultFetch(env, `${vaultOrigin}/`, { method: 'GET' })
  } catch (err) {
    throw new Failure(
      `Could not reach the local Vault daemon at ${vaultOrigin}: ${reason(err)} Start XP Scapes Vault and unlock your Backup Vault first.`,
    )
  }
  if (!res.ok) {
    throw new Failure(`Local Vault daemon at ${vaultOrigin} returned HTTP ${res.status} when reading session metadata.`)
  }
  const html = await res.text()
  const match = CSRF_META_RE.exec(html)
  if (!match?.[1]) {
    throw new Failure(`Could not read the local Vault CSRF token from ${vaultOrigin}.`)
  }
  return match[1]
}

export async function sealScapeViaVault(
  env: Env,
  input: {
    readonly vaultOrigin: string
    readonly scapeBase64: string
    readonly visibility: 'private' | 'shared'
    readonly recipientPersons: readonly string[]
    readonly syncNodeUrls: readonly string[]
  },
): Promise<SealedVaultScapeResponse> {
  // 1. Verify the target loopback server is genuinely xpscapes-vault@1 BEFORE touching or transmitting any token.
  const health = await verifyVaultDaemonHealth(env, input.vaultOrigin)

  // 2. Check Vault initialization and lock state.
  let statusRes: Response
  try {
    statusRes = await vaultFetch(env, `${input.vaultOrigin}/api/vault`, { method: 'GET' })
  } catch (err) {
    throw new Failure(
      `Could not reach the local Vault daemon at ${input.vaultOrigin}: ${reason(err)} Start XP Scapes Vault and unlock your Backup Vault first.`,
    )
  }
  if (!statusRes.ok) {
    throw new Failure(`Local Vault daemon at ${input.vaultOrigin} returned HTTP ${statusRes.status}.`)
  }
  const status = (await statusRes.json().catch(() => ({}))) as {
    initialized?: unknown
    locked?: unknown
  }
  if (status.initialized === false) {
    throw new Failure(
      `Your local Backup Vault is not set up yet. Open ${input.vaultOrigin} and set up your Backup Vault first.`,
    )
  }
  if (status.locked === true) {
    throw new Failure(
      `Your local Backup Vault is locked. Open ${input.vaultOrigin} and unlock your Backup Vault first.`,
    )
  }

  // 3. Bind local session token strictly to the verified Vault daemon's port and homeDir before sending it.
  const session = readLocalVaultSession(env)
  if (!session) {
    throw new Failure(
      `Could not find an active Vault session token. Unlock your Backup Vault at ${input.vaultOrigin} (or set XPS_VAULT_SESSION) and try again.`,
    )
  }
  if (session.fromFile) {
    const targetPort = Number(new URL(input.vaultOrigin).port || 80)
    if (session.port !== null && session.port !== targetPort) {
      throw new Failure(
        `Local Vault session belongs to port ${session.port}, not ${input.vaultOrigin}. Refusing to send session token.`,
      )
    }
    const expectedHome = canonicalDirPath(session.homeDir ?? env.home)
    const daemonHome = canonicalDirPath(health.homeDir)
    if (expectedHome !== daemonHome) {
      throw new Failure(
        `Vault daemon at ${input.vaultOrigin} serves a different home directory than your local session. Refusing to send session token.`,
      )
    }
  }

  const csrfToken = await fetchLocalCsrfToken(env, input.vaultOrigin)

  // 4. Send the already-verified .scape archive bytes (zero TOCTOU between CLI unpack() and Vault seal) with redirect: 'error'.
  let res: Response
  try {
    res = await vaultFetch(env, `${input.vaultOrigin}/api/vault/seal-scape`, {
      method: 'POST',
      headers: {
        Origin: input.vaultOrigin,
        'X-XP-Token': csrfToken,
        'X-XP-Vault-Session': session.sessionToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        scapeBase64: input.scapeBase64,
        visibility: input.visibility,
        recipientPersons: input.recipientPersons,
        syncNodeUrls: input.syncNodeUrls,
      }),
    })
  } catch (err) {
    throw new Failure(`Could not send the private Scape request to ${input.vaultOrigin}: ${reason(err)}`)
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const serverMessage = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : `HTTP ${res.status}`
    if (res.status === 423) {
      throw new Failure(
        `Your local Backup Vault is locked. Open ${input.vaultOrigin} and unlock your Backup Vault first.`,
      )
    }
    if (res.status === 401) {
      throw new Failure(
        `The local Vault session is invalid or expired. Unlock your Backup Vault at ${input.vaultOrigin} and try again.`,
      )
    }
    throw new Failure(`Vault refused to seal this Scape: ${serverMessage}`)
  }

  if (
    typeof data.ciphertextId !== 'string' ||
    typeof data.envelopeId !== 'string' ||
    !Array.isArray(data.recipients) ||
    !Array.isArray(data.syncedNodes)
  ) {
    throw new Failure(`Vault at ${input.vaultOrigin} returned an unexpected response.`)
  }

  return data as unknown as SealedVaultScapeResponse
}
