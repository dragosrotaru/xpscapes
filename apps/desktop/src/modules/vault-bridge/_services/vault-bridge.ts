import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { startVaultApp, type RunningVaultApp, type VaultAppOptions } from '@xpscapes/vault/src/app.ts'
import { sendDesktopJson } from '../../../lib/security.ts'

export type VaultBridgeSummary = {
  readonly healthy: boolean
  readonly homeDir: string
  readonly identity: {
    readonly initialized: boolean
    readonly displayName: string | null
    readonly person: string | null
    readonly head: string | null
    readonly defaultNode: string | null
  }
  readonly vault: {
    readonly initialized: boolean
    readonly unlocked: boolean
    readonly itemCount: number
  }
  readonly contactsCount: number
  readonly inboxOfferCount: number
  readonly publishedScapesCount: number
}

const FORWARDED_REQUEST_HEADERS = ['accept', 'content-type', 'content-length', 'x-xp-vault-session'] as const

const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'cache-control',
  'content-security-policy',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'cross-origin-resource-policy',
] as const

/**
 * In-process bridge to the real `@xpscapes/vault` HTTP app (`apps/vault/src/app.ts`).
 * Eliminates running a separate companion daemon while preserving Vault's full cryptographic
 * identity, hybrid PQ encryption, contacts, inbox, and verified playback features under `/vault-api/*`.
 */
export class VaultBridge {
  private readonly vault: RunningVaultApp

  private constructor(vault: RunningVaultApp) {
    this.vault = vault
  }

  static async start(options: Omit<VaultAppOptions, 'host' | 'port'>): Promise<VaultBridge> {
    const vault = await startVaultApp({
      ...options,
      host: '127.0.0.1',
      port: 0,
    })
    return new VaultBridge(vault)
  }

  get homeDir(): string {
    return this.vault.homeDir
  }

  get port(): number {
    return this.vault.port
  }

  async stop(): Promise<void> {
    await this.vault.stop()
  }

  private async internalGetJson(path: string): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: this.vault.port,
          path,
          method: 'GET',
          headers: {
            Host: `127.0.0.1:${this.vault.port}`,
            Accept: 'application/json',
          },
          timeout: 2500,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            if ((res.statusCode ?? 500) >= 400) {
              resolve(null)
              return
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
              resolve(
                parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : null,
              )
            } catch {
              resolve(null)
            }
          })
          res.on('error', () => resolve(null))
        },
      )
      req.on('error', () => resolve(null))
      req.on('timeout', () => {
        req.destroy()
        resolve(null)
      })
      req.end()
    })
  }

  async getSummary(): Promise<VaultBridgeSummary> {
    const [health, identity, vault, contacts, inbox, published] = await Promise.all([
      this.internalGetJson('/api/health'),
      this.internalGetJson('/api/identity'),
      this.internalGetJson('/api/vault'),
      this.internalGetJson('/api/contacts'),
      this.internalGetJson('/api/inbox'),
      this.internalGetJson('/api/scapes/published'),
    ])

    const idConfig =
      identity?.config && typeof identity.config === 'object' && !Array.isArray(identity.config)
        ? (identity.config as Record<string, unknown>)
        : null

    const items = Array.isArray(vault?.items) ? vault.items : []
    const contactsList = Array.isArray(contacts?.contacts) ? contacts.contacts : []
    const offersList = Array.isArray(inbox?.offers) ? inbox.offers : []
    const publishedList = Array.isArray(published?.projects) ? published.projects : []

    return {
      healthy: health?.ok === true,
      homeDir: this.vault.homeDir,
      identity: {
        initialized: Boolean(identity?.initialized),
        displayName: typeof idConfig?.displayName === 'string' && idConfig.displayName ? idConfig.displayName : null,
        person: typeof identity?.person === 'string' ? identity.person : null,
        head: typeof identity?.head === 'string' ? identity.head : null,
        defaultNode: typeof idConfig?.defaultNode === 'string' && idConfig.defaultNode ? idConfig.defaultNode : null,
      },
      vault: {
        initialized: Boolean(vault?.initialized),
        unlocked: Boolean(vault?.unlocked),
        itemCount: items.length,
      },
      contactsCount: contactsList.length,
      inboxOfferCount: offersList.length,
      publishedScapesCount: publishedList.length,
    }
  }

  /**
   * Proxies an already-authenticated Desktop request (`/vault-api/*`) directly to the embedded
   * in-process `@xpscapes/vault` instance over loopback, translating Desktop CSRF to Vault's session token.
   */
  forwardRequest(req: IncomingMessage, res: ServerResponse, targetPathAndQuery: string): Promise<void> {
    return new Promise((resolve) => {
      const method = req.method ?? 'GET'
      const isRead = method === 'GET' || method === 'HEAD'
      const headers: Record<string, string> = {
        Host: `127.0.0.1:${this.vault.port}`,
        'Sec-Fetch-Site': 'same-origin',
      }
      if (!isRead) {
        headers.Origin = `http://127.0.0.1:${this.vault.port}`
        headers['X-XP-Token'] = this.vault.csrfToken
      }
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = req.headers[name]
        if (typeof value === 'string') {
          headers[name] = value
        }
      }

      const upstream = httpRequest(
        {
          hostname: '127.0.0.1',
          port: this.vault.port,
          path: targetPathAndQuery.startsWith('/') ? targetPathAndQuery : `/${targetPathAndQuery}`,
          method,
          headers,
        },
        (upRes) => {
          const outHeaders: Record<string, string> = {}
          for (const name of FORWARDED_RESPONSE_HEADERS) {
            const value = upRes.headers[name]
            if (typeof value === 'string') {
              outHeaders[name] = value
            }
          }
          res.writeHead(upRes.statusCode ?? 502, outHeaders)
          upRes.pipe(res)
          upRes.once('end', () => resolve())
          upRes.once('error', () => {
            if (!res.writableEnded) res.end()
            resolve()
          })
        },
      )

      upstream.once('error', () => {
        if (!res.writableEnded) {
          sendDesktopJson(res, 502, { error: 'Embedded Vault bridge is temporarily unavailable.' })
        }
        resolve()
      })

      if (isRead) {
        upstream.end()
      } else {
        req.pipe(upstream)
      }
    })
  }
}
