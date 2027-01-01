import { PKG_TAG_RE } from '@xpscapes/protocol/pkg'
import { HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import { PERSON_ID_RE } from '../../identities/_domain/identity.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { OperatorService } from '../../operator/_services/operator-service.ts'
import { PROMPT_ID_RE, PROMPT_LIST_LIMIT, verifySignedPromptStatement } from '../_domain/prompt.ts'
import type { PromptsRepo, StoredPrompt } from '../_repo/prompts-repo.ts'

function pageLimit(params: URLSearchParams, fallback: number, max: number): number {
  const value = params.get('limit')
  if (value === null) return fallback
  if (
    params.getAll('limit').length !== 1 ||
    !/^(?:[1-9][0-9]{0,2})$/.test(value) ||
    Number(value) < 1 ||
    Number(value) > max
  ) {
    throw new HttpError(400, 'Invalid prompt limit.')
  }
  return Number(value)
}

function matchesQuery(stored: StoredPrompt, needle: string): boolean {
  if (stored.record.title?.toLowerCase().includes(needle)) return true
  if (stored.record.text.toLowerCase().includes(needle)) return true
  if (stored.id.toLowerCase().includes(needle)) return true
  if (stored.record.tags?.some((tag) => tag.toLowerCase().includes(needle))) return true
  return false
}

export class PromptsService {
  private readonly repo: PromptsRepo
  private readonly identities: IdentitiesService
  private readonly grants?: GrantsService
  private readonly operator?: OperatorService
  private readonly promptLocks = new Map<string, Promise<unknown>>()

  constructor(options: {
    repo: PromptsRepo
    identities: IdentitiesService
    grants?: GrantsService
    operator?: OperatorService
  }) {
    this.repo = options.repo
    this.identities = options.identities
    this.grants = options.grants
    this.operator = options.operator
  }

  private withPromptLock<T>(promptId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.promptLocks.get(promptId) ?? Promise.resolve()
    const next = prev.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    const cleanup = settled.then(() => {
      if (this.promptLocks.get(promptId) === cleanup) {
        this.promptLocks.delete(promptId)
      }
    })
    this.promptLocks.set(promptId, cleanup)
    return next
  }

  count(): number {
    let total = 0
    for (const stored of this.repo.list()) {
      if (stored.record.visibility !== 'venue') continue
      if (this.operator?.isTombstoned('prompt', stored.id)) continue
      total += 1
    }
    return total
  }

  list(params: URLSearchParams): { readonly prompts: StoredPrompt[]; readonly total: number } {
    const limit = pageLimit(params, 50, PROMPT_LIST_LIMIT)

    const tagParam = params.get('tag')
    if (params.getAll('tag').length > 1 || (tagParam !== null && !PKG_TAG_RE.test(tagParam))) {
      throw new HttpError(400, 'Invalid prompt tag filter.')
    }

    const authorParam = params.get('author')
    if (params.getAll('author').length > 1 || (authorParam !== null && !PERSON_ID_RE.test(authorParam))) {
      throw new HttpError(400, 'Invalid prompt author filter.')
    }

    const qParam = params.get('q')
    if (params.getAll('q').length > 1 || (qParam !== null && qParam.length > 120)) {
      throw new HttpError(400, 'Invalid prompt search query.')
    }
    const needle = qParam ? qParam.trim().toLowerCase() : ''

    const matched: StoredPrompt[] = []
    for (const stored of this.repo.list()) {
      // Defense-in-depth: never expose non-venue prompts publicly.
      if (stored.record.visibility !== 'venue') continue
      if (this.operator?.isTombstoned('prompt', stored.id)) continue
      if (tagParam !== null && !stored.record.tags?.includes(tagParam)) continue
      if (authorParam !== null && stored.record.author !== authorParam) continue
      if (needle.length > 0 && !matchesQuery(stored, needle)) continue
      matched.push(stored)
    }

    matched.sort((a, b) => {
      const timeCmp = b.record.issued.localeCompare(a.record.issued)
      if (timeCmp !== 0) return timeCmp
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })

    return {
      prompts: matched.slice(0, limit),
      total: matched.length,
    }
  }

  get(promptId: string): StoredPrompt | null {
    if (!PROMPT_ID_RE.test(promptId)) {
      throw new HttpError(400, 'Prompt ID must be formatted as prompt1:<64 hex>.')
    }
    this.operator?.assertNotTombstoned('prompt', promptId)
    const stored = this.repo.get(promptId)
    if (!stored || stored.record.visibility !== 'venue') return null
    return stored
  }

  async publish(raw: unknown, now = new Date()): Promise<StoredPrompt> {
    // STRICT VERIFY-BEFORE-PARSE + visibility === 'venue' gate BEFORE acquiring any write lock!
    const verified = await verifySignedPromptStatement(raw, {
      verifyAuthor: (person) => this.identities.verifyStored(person),
      now,
    })

    this.operator?.assertNotTombstoned('prompt', verified.id)

    return this.withPromptLock(verified.id, async () => {
      this.grants?.assertWriteAllowed({ person: verified.record.author, surface: 'public', now })
      const existing = this.repo.get(verified.id)
      if (existing) return existing
      const stored: StoredPrompt = {
        id: verified.id,
        statementId: verified.statementId,
        record: verified.record,
        statement: verified.statement,
        savedAt: now.toISOString(),
      }
      this.repo.save(stored)
      return stored
    })
  }
}
