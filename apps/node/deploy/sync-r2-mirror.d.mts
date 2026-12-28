export const MIRROR_MANIFEST_PROTOCOL: 'xpscapes-r2-mirror-manifest@1'
export const PUBLIC_MIRROR_DIRS: readonly ['mirrors', 'releases', 'expressions', 'vault']
export const IMMUTABLE_CACHE_CONTROL: 'public, max-age=31536000, immutable'
export const SHORT_CACHE_CONTROL: 'public, max-age=20'
export const TRUST_CACHE_CONTROL: 'public, max-age=60'

export type MirrorManifestEntry = {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly contentType: string
  readonly cacheControl: string
}

export type MirrorManifest = {
  readonly v: 1
  readonly protocol: 'xpscapes-r2-mirror-manifest@1'
  readonly fileCount: number
  readonly totalBytes: number
  readonly manifestSha256: string
  readonly files: readonly MirrorManifestEntry[]
}

export type MirrorUploadPlanItem = MirrorManifestEntry & {
  readonly key: string
  readonly sourcePath: string
  readonly command: {
    readonly bin: 'wrangler' | 'rclone'
    readonly args: readonly string[]
  }
}

export type SyncMirrorOptions = {
  readonly dataDir: string
  readonly bucket?: string
  readonly prefix?: string
  readonly execute?: boolean
  readonly tool?: 'wrangler' | 'rclone'
  readonly remote?: string
  readonly manifestOut?: string
  readonly execRunner?: (command: string, args: readonly string[]) => void
}

export type SyncMirrorResult = {
  readonly mode: 'dry-run' | 'execute'
  readonly tool: 'wrangler' | 'rclone'
  readonly bucket: string | null
  readonly prefix: string
  readonly manifestPath: string | null
  readonly manifest: MirrorManifest
  readonly plan: readonly MirrorUploadPlanItem[]
  readonly uploaded: number
}

export function cacheControlForPath(relPosix: string): string
export function contentTypeForPath(relPosix: string): string
export function buildMirrorManifest(dataDir: string): MirrorManifest
export function normalizeObjectPrefix(prefix?: string): string
export function validateBucketName(bucket: string): string
export function syncMirrorToR2(options: SyncMirrorOptions): SyncMirrorResult
export function runCli(argv?: readonly string[]): number
