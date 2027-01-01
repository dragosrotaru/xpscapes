import { wholeNumber } from '../../shared/args.ts'

export const DEFAULT_APP_HOST = '127.0.0.1'
export const DEFAULT_APP_PORT = 4190

const SAFE_LOOPBACK_APP_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]+$/

export type AppStartOptions = {
  readonly host: string
  readonly port: number
  readonly open: boolean
}

/** Validates `--port` for `xpscapes app` in range 0..65535. Defaults to 4190. */
export function validateAppPort(raw: string | undefined): number {
  return wholeNumber(raw, 'port', 0, 65535) ?? DEFAULT_APP_PORT
}

/** Returns true only for a strict loopback HTTP origin (`127.0.0.1`, `localhost`, or `[::1]` with port). */
export function isSafeLoopbackAppUrl(url: string): boolean {
  return SAFE_LOOPBACK_APP_URL_RE.test(url)
}
