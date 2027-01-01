import { HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import {
  decodePackageRecord,
  isPackageExpired,
  isPackageKind,
  MAX_PACKAGE_HISTORY,
  PACKAGE_HISTORY_LIMIT,
  PACKAGE_LIST_LIMIT,
  PKG_ID_RE,
  PKG_TAG_RE,
  verifySignedPackageStatement,
} from '../_domain/package.ts'
import type { PackagesRepo, StoredPackage, StoredPackageIssue } from '../_repo/packages-repo.ts'

export type PackageView = StoredPackageIssue & {
  readonly historyCount: number
}

function pageNumber(params: URLSearchParams, key: string, fallback: number, min: number, max: number): number {
  const value = params.get(key)
  if (value === null) return fallback
  if (
    params.getAll(key).length !== 1 ||
    !/^(?:0|[1-9][0-9]{0,3})$/.test(value) ||
    Number(value) < min ||
    Number(value) > max
  ) {
    throw new HttpError(400, `Invalid package ${key}.`)
  }
  return Number(value)
}

function storedHistory(stored: StoredPackage): readonly StoredPackageIssue[] {
  const chain = stored.history
  if (
    !Array.isArray(chain) ||
    chain.length !== stored.record.sequence + 1 ||
    chain.length > MAX_PACKAGE_HISTORY ||
    chain.at(-1)?.id !== stored.id
  ) {
    throw new HttpError(409, 'The package history is incomplete.')
  }
  return chain
}

function toView(stored: StoredPackage): PackageView {
  const chain = storedHistory(stored)
  const { history: _history, ...tip } = stored
  return { ...tip, historyCount: chain.length }
}

function matchesQuery(stored: StoredPackage, needle: string): boolean {
  const m = stored.record.manifest
  if (m.name.toLowerCase().includes(needle)) return true
  if (m.title.toLowerCase().includes(needle)) return true
  if (m.description.toLowerCase().includes(needle)) return true
  if (m.attribution.author.toLowerCase().includes(needle)) return true
  if (stored.record.package.toLowerCase().includes(needle)) return true
  if (m.tags?.some((tag) => tag.toLowerCase().includes(needle))) return true
  return false
}

export class PackagesService {
  private readonly repo: PackagesRepo
  private readonly identities: IdentitiesService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService
  private readonly packageLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: PackagesRepo
    identities: IdentitiesService
    grants?: GrantsService
    operator?: OperatorService
  }) {
    this.repo = options.repo
    this.identities = options.identities
    this.grants = options.grants
    this.operator = options.operator
  }

  private withPackageLock<T>(pkgId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.packageLocks.get(pkgId) ?? Promise.resolve()
    const next = prev.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    const cleanup = settled.then(() => {
      if (this.packageLocks.get(pkgId) === cleanup) {
        this.packageLocks.delete(pkgId)
      }
    })
    this.packageLocks.set(pkgId, cleanup)
    return next
  }

  count(now = new Date()): number {
    let total = 0
    for (const stored of this.repo.list()) {
      if (this.operator?.isTombstoned('package', stored.record.package)) continue
      if (isPackageExpired(stored.record, now)) continue
      total += 1
    }
    return total
  }

  list(params: URLSearchParams, now = new Date()): { readonly packages: PackageView[]; readonly total: number } {
    const limit = pageNumber(params, 'limit', 50, 1, PACKAGE_LIST_LIMIT)

    const kindParam = params.get('kind')
    if (params.getAll('kind').length > 1 || (kindParam !== null && !isPackageKind(kindParam))) {
      throw new HttpError(400, 'Invalid package kind filter.')
    }

    const tagParam = params.get('tag')
    if (params.getAll('tag').length > 1 || (tagParam !== null && !PKG_TAG_RE.test(tagParam))) {
      throw new HttpError(400, 'Invalid package tag filter.')
    }

    const authorParam = params.get('author')
    if (params.getAll('author').length > 1 || (authorParam !== null && !PERSON_ID_RE.test(authorParam))) {
      throw new HttpError(400, 'Invalid package author filter.')
    }

    const qParam = params.get('q')
    if (params.getAll('q').length > 1 || (qParam !== null && qParam.length > 120)) {
      throw new HttpError(400, 'Invalid package search query.')
    }
    const needle = qParam ? qParam.trim().toLowerCase() : ''

    const matched: StoredPackage[] = []
    for (const stored of this.repo.list()) {
      if (this.operator?.isTombstoned('package', stored.record.package)) continue
      if (isPackageExpired(stored.record, now)) continue
      if (kindParam !== null && stored.record.manifest.kind !== kindParam) continue
      if (tagParam !== null && !stored.record.manifest.tags?.includes(tagParam)) continue
      if (authorParam !== null && stored.record.author !== authorParam) continue
      if (needle.length > 0 && !matchesQuery(stored, needle)) continue
      matched.push(stored)
    }

    matched.sort((a, b) => {
      const timeCmp = b.record.issued.localeCompare(a.record.issued)
      if (timeCmp !== 0) return timeCmp
      return a.record.package < b.record.package ? -1 : a.record.package > b.record.package ? 1 : 0
    })

    return {
      packages: matched.slice(0, limit).map(toView),
      total: matched.length,
    }
  }

  get(pkgId: string, now = new Date()): PackageView | null {
    if (!PKG_ID_RE.test(pkgId)) {
      throw new HttpError(400, 'Package ID must be formatted as pkg1:<64 hex>.')
    }
    this.operator?.assertNotTombstoned('package', pkgId)
    const stored = this.repo.get(pkgId)
    if (!stored || isPackageExpired(stored.record, now)) return null
    return toView(stored)
  }

  history(pkgId: string, params: URLSearchParams, now = new Date()) {
    if (!PKG_ID_RE.test(pkgId)) {
      throw new HttpError(400, 'Package ID must be formatted as pkg1:<64 hex>.')
    }
    const limit = pageNumber(params, 'limit', PACKAGE_HISTORY_LIMIT, 1, PACKAGE_HISTORY_LIMIT)
    const cursor = pageNumber(params, 'cursor', 0, 0, MAX_PACKAGE_HISTORY - 1)
    this.operator?.assertNotTombstoned('package', pkgId)
    const stored = this.repo.get(pkgId)
    if (!stored || isPackageExpired(stored.record, now)) {
      throw new HttpError(404, 'Package not found.')
    }
    const chain = storedHistory(stored)
    if (cursor >= chain.length) {
      throw new HttpError(400, 'The cursor is past the last package issue.')
    }
    const issues = chain.slice(cursor, cursor + limit).map(({ id, record, statement, savedAt }) => ({
      id,
      record,
      statement,
      savedAt,
    }))
    const end = cursor + issues.length
    const page = {
      package: pkgId,
      tip: stored.id,
      historyCount: chain.length,
      history: issues,
      nextCursor: end < chain.length ? end : null,
    }
    if (Buffer.byteLength(JSON.stringify(page, null, 2) + '\n') > 2 * 1024 * 1024) {
      throw new HttpError(413, 'Request fewer package issues.')
    }
    return page
  }

  async publish(raw: unknown, now = new Date()): Promise<PackageView> {
    // STRICT VERIFY-BEFORE-PARSE pass with previousPackage: null BEFORE acquiring any write lock!
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
    if (!obj || typeof obj.recordBytesBase64 !== 'string') {
      throw new HttpError(400, 'Expected package statement object with recordBytesBase64 and signer.')
    }

    let pkgId: string
    try {
      const pre = await verifySignedPackageStatement(raw, {
        previousPackage: null,
        verifyAuthor: (person) => this.identities.verifyStored(person),
        now,
      })
      pkgId = pre.record.package
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        // Signature, keylog, hardware device, and csexp1 record already verified; only seq > 0 needs existing state.
        const rawBytes = Buffer.from(obj.recordBytesBase64.replace(/\s+/g, ''), 'base64')
        pkgId = (await decodePackageRecord(rawBytes, now)).package
      } else {
        throw error
      }
    }

    this.operator?.assertNotTombstoned('package', pkgId)

    return this.withPackageLock(pkgId, async () => {
      const existing = this.repo.get(pkgId)
      const verified = await verifySignedPackageStatement(raw, {
        previousPackage: existing
          ? {
              id: existing.id,
              package: existing.record.package,
              sequence: existing.record.sequence,
              author: existing.record.author,
            }
          : null,
        verifyAuthor: (person) => this.identities.verifyStored(person),
        now,
      })
      this.grants?.assertWriteAllowed({ person: verified.record.author, surface: 'public', now })

      const issue: StoredPackageIssue = {
        id: verified.id,
        record: verified.record,
        statement: verified.statement,
        savedAt: now.toISOString(),
      }
      const prevHistory = existing ? storedHistory(existing) : []
      const stored: StoredPackage = {
        ...issue,
        history: [...prevHistory, issue],
      }
      this.repo.save(stored)
      return toView(stored)
    })
  }
}
