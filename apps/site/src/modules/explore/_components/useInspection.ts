'use client'
import { useState, useEffect, useRef } from 'react'
import type {
  createDraft,
  compareSource,
  examine,
  change,
  combine,
  selection,
  checkPlayback,
  Request,
} from '../_services/inspect'

import type { verifyRegistry, recover, checkServerOwners, RecoveryRequest, Attempt } from '../_services/recovery'

import type { compareDrafts, CompareDrafts } from '../_services/draft-diff'

import type { reviewOwners, chooseRival } from '../_services/owner-review'

import { comparisonTimeout } from '../../source/_domain/report'
import type { Problem } from '../../downloads/_domain/scope-report'
import type { compareArchive } from '../../source/_services/compare'

export type ScopeError = {
  problem: Problem
  evidenceRefusal: string | null
  trustIgnored: string | null
}

type Operations = {
  sourceArchive: typeof compareArchive
  owners: typeof reviewOwners
  choose: typeof chooseRival
  draftDiff: typeof compareDrafts
  registry: typeof verifyRegistry
  serverOwners: typeof checkServerOwners
  recover: typeof recover
  create: typeof createDraft
  compare: typeof compareSource
  open: typeof examine
  play: typeof checkPlayback
  edit: typeof change
  part: typeof selection
  combine: typeof combine
}
type Result<K extends keyof Operations> = Awaited<ReturnType<Operations[K]>>

export function useInspection() {
  const [pending, wait] = useState<keyof Operations>()
  const [error, report] = useState('')
  const [scopeError, reportScope] = useState<ScopeError>()
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])
  function clear() {
    active.current?.abort()
    active.current = undefined
    wait(undefined)
    report('')
    reportScope(undefined)
  }
  function start<K extends keyof Operations>(
    request: (Request | RecoveryRequest | CompareDrafts) & { op: K },
    done: (result: Result<K>) => void,
    onProgress?: (attempt: K extends 'sourceArchive' ? number : Attempt) => void,
  ) {
    clear()
    const controller = new AbortController()
    active.current = controller
    wait(request.op)
    let worker: Worker
    try {
      worker = new Worker(new URL('../_services/inspect.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      wait(undefined)
      report('The browser could not start the file reader. Try reloading the page.')
      return
    }
    function fail(message: string, problem?: ScopeError) {
      if (controller.signal.aborted) return
      clear()
      report(message)
      if (problem) reportScope(problem)
    }
    const recovery = request.op === 'recover' || request.op === 'serverOwners'
    const timer = setTimeout(
      () =>
        fail(
          request.op === 'sourceArchive'
            ? comparisonTimeout
            : recovery
              ? 'Recovery took too long. Try fewer servers.'
              : 'Inspection took too long. Try a smaller selection of files.',
        ),
      request.op === 'sourceArchive' ? 600000 : recovery ? 210000 : 30000,
    )
    controller.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        worker.terminate()
      },
      { once: true },
    )
    worker.addEventListener('error', () => fail('Cannot start the file reader. Reload the page and try again.'))
    worker.addEventListener('messageerror', () => fail('The browser could not read this result.'))
    worker.addEventListener('message', ({ data }) => {
      if (controller.signal.aborted) return
      if (data.progress !== undefined) return onProgress?.(data.progress)
      if (!data.ok)
        return fail(
          data.message,
          data.problem
            ? {
                problem: data.problem,
                evidenceRefusal: data.evidenceRefusal ?? null,
                trustIgnored: data.trustIgnored ?? null,
              }
            : undefined,
        )
      clear()
      done(data.result)
    })
    try {
      worker.postMessage(request, [])
    } catch {
      fail('Choose the file again.')
    }
  }
  return { pending, error, scopeError, start, clear }
}
