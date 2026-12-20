/// <reference types="vite/client" />
import { describeNeed, scopeProblem, ScopeRefusal } from '../_domain/scope-report.ts'
import VerifyWorker from '../_services/verify.worker.ts?worker&inline'
import type { Reply } from '../_services/verify.worker.ts'
import {
  sourceCommand,
  progressLabel,
  noComparison,
  noSourceId,
  comparisonTimeout,
} from '../../source/_domain/report.ts'
import { compareArchive } from '../../source/_services/compare.ts'
import { verificationMessage } from '../../../lib/verification-message.ts'
import { MAX_LATER_FILES } from '../../../lib/later-proofs.ts'
import { watchDeadline } from '../../../lib/watch-deadline.ts'
import {
  ApprovalEnded,
  checkDigest,
  verifySoftware,
  type DescriptionFiles,
  type readDescription,
} from '../_services/verify.ts'

const control = (id: string) => document.querySelector<HTMLInputElement>('#' + id)!
const check = document.querySelector<HTMLButtonElement>('#check')!
const result = document.querySelector<HTMLElement>('#result')!
const refusal = document.getElementById('evidence-refusal')!
const evidence = control('evidence')
const removeEvidence = document.querySelector<HTMLButtonElement>('#clear-evidence')!
const details = document.querySelector<HTMLDListElement>('#details')!
let active: AbortController | undefined
let validity: ReturnType<typeof watchDeadline> | undefined

function inWorker(files: DescriptionFiles, signal: AbortSignal): ReturnType<typeof readDescription> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const worker = new VerifyWorker()
    function stop() {
      worker.terminate()
      signal.removeEventListener('abort', cancel)
    }
    function cancel() {
      stop()
      reject(signal.reason)
    }
    function fail() {
      stop()
      reject(Error('The browser could not run the offline check. Reopen this file and try again.'))
    }
    signal.addEventListener('abort', cancel, { once: true })
    worker.addEventListener('message', ({ data }: MessageEvent<Reply>) => {
      stop()
      if (data.ok) resolve(data.description)
      else if ('check' in data) reject(new ScopeRefusal(data.check, data.evidenceRefusal))
      else reject(Error(data.message))
    })
    worker.addEventListener('error', fail)
    worker.addEventListener('messageerror', fail)
    try {
      worker.postMessage(files, [files.file])
    } catch {
      fail()
    }
  })
}

function reset() {
  validity?.close()
  validity = undefined
  active?.abort()
  active = undefined
  approvedTree = undefined
  stopReading()
  source.value = ''
  comparison.hidden = true
  document.getElementById('source-command')!.textContent = ''
  const signed = control('signature').checked
  document.getElementById('approval')!.hidden = !signed
  document.getElementById('checksum')!.hidden = signed
  check.textContent = signed ? 'Check owner signatures' : 'Compare checksum'
  check.disabled = false
  result.hidden = true
  refusal.hidden = true
  refusal.textContent = ''
  removeEvidence.disabled = !evidence.files?.length
  details.replaceChildren()
}

function reportEvidence(reason: string) {
  refusal.textContent = 'Evidence file ignored. ' + reason
  refusal.hidden = false
}

removeEvidence.addEventListener('click', () => {
  evidence.value = ''
  reset()
  evidence.focus()
})

function report(
  state: 'error' | 'match',
  label: string,
  note: string,
  values: Record<string, string | undefined> = {},
) {
  document.getElementById('verdict')!.textContent = label
  document.getElementById('note')!.textContent = note
  details.replaceChildren()
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue
    const term = document.createElement('dt')
    const description = document.createElement('dd')
    term.textContent = name
    description.textContent = value
    details.append(term, description)
  }
  result.dataset.state = state
  result.hidden = false
  result.scrollIntoView({ block: 'nearest' })
}

function reportEnded(error: { code: string; message: string }) {
  report('error', 'Approval ended: verify again', error.message, { 'Check code': error.code })
}

function file(id: string, name: string) {
  const chosen = control(id).files?.[0]
  if (!chosen) throw Error('Choose the ' + name + '.')
  return chosen
}

check.addEventListener('click', async () => {
  reset()
  const task = new AbortController()
  active = task
  check.disabled = true
  check.textContent = 'Checking…'
  const signed = control('signature').checked
  try {
    const archive = file('archive', 'CLI archive')
    if (!signed) {
      const id = await checkDigest(archive, control('digest').value.trim())
      if (task.signal.aborted) return
      report(
        'match',
        'The checksum matches',
        'The bytes match the digest you entered. This check does not identify the publisher.',
        { 'SHA-256': id },
      )
      return
    }
    const found = await verifySoftware(
      archive,
      {
        file: file('description', 'signed description package'),
        proof: file('proof', 'release proof'),
        evidence: evidence.files?.[0],
        later: Array.from(control('later').files ?? []),
      },
      (files) => inWorker(files, task.signal),
      Date.now,
      (reason) => {
        if (!task.signal.aborted) reportEvidence(reason)
      },
    )
    if (task.signal.aborted) return
    // The page may have slept between the last digest check and this reply.
    const watch = watchDeadline(found.deadline, () => {
      reset()
      reportEnded(new ApprovalEnded(found.usableUntil!))
    })
    if (!watch.current()) return
    validity = watch
    report(
      'match',
      'The approved signatures and CLI download match',
      'This check uses the permissions available on this device. A newer release or a change of owners may exist.',
      {
        Product: found.project + ' / ' + found.branch,
        Archive: found.filename,
        'Issue date': found.issued,
        'Approval ends at': found.usableUntil ?? undefined,
        'SHA-256': found.id,
        ['Release ' + found.sequence]: found.release,
        'First policy': found.first,
        ['Signing policy · Version ' + found.policyVersion]: found.policy,
        'Change of owners': found.rotation ?? undefined,
        ...Object.fromEntries(found.warnings.map((text, i) => ['Warning ' + (i + 1), verificationMessage(text)])),
        ...Object.fromEntries(found.need.map((item, i) => ['Missing record ' + (i + 1), describeNeed(item)])),
        'Git commit': found.commit,
        'Source tree named by the owners': found.sourceTree ?? noSourceId,
      },
    )
    if (found.sourceTree) {
      approvedTree = { tree: found.sourceTree, commit: found.commit }
      document.getElementById('source-command')!.textContent = sourceCommand(found.commit)
      sourceResult.textContent = noComparison
      comparison.hidden = false
    }
  } catch (error) {
    if (task.signal.aborted) return
    if (error instanceof ScopeRefusal) {
      if (error.evidenceRefusal) reportEvidence(error.evidenceRefusal)
      if (error.problem.code === 'D-USABLE') {
        reportEnded({ code: error.problem.code, message: error.problem.reason })
        return
      }
      const { label, note, values } = scopeProblem(error.problem)
      report('error', label, 'Do not install the archive until the check passes.', {
        'Reader message': note,
        ...values,
      })
      return
    }
    if (error instanceof ApprovalEnded) {
      if (error.evidenceRefusal) reportEvidence(error.evidenceRefusal)
      reportEnded(error)
      return
    }
    const message =
      error instanceof Error && !(error instanceof SyntaxError)
        ? error.message
        : 'Check the description and proof files.'
    report('error', 'Check failed', verificationMessage(message))
  } finally {
    if (active === task) {
      active = undefined
      check.disabled = false
      check.textContent = signed ? 'Check owner signatures' : 'Compare checksum'
    }
  }
})
const order = document.getElementById('proof-order')!
const laterInput = control('later')
const removeLater = document.querySelector<HTMLButtonElement>('#clear-later')!
function showSelection() {
  removeEvidence.disabled = !evidence.files?.length
  order.replaceChildren()
  const files = laterInput.files
  removeLater.disabled = !files?.length
  if (!files || files.length > MAX_LATER_FILES) return
  for (const selected of files) {
    const row = document.createElement('li')
    row.textContent = selected.name
    order.append(row)
  }
}
removeLater.addEventListener('click', () => {
  laterInput.value = ''
  showSelection()
  reset()
  laterInput.focus()
})
laterInput.addEventListener('change', showSelection)
window.addEventListener('pageshow', showSelection)
showSelection()
const source = control('source')
const comparison = document.getElementById('source-comparison')!
const sourceResult = document.getElementById('source-result')!
const stop = document.querySelector<HTMLButtonElement>('#stop-source')!
let approvedTree: { tree: string; commit: string } | undefined
let reading: AbortController | undefined

function stopReading() {
  reading?.abort()
  reading = undefined
  stop.hidden = true
  sourceResult.textContent = approvedTree ? noComparison : ''
  delete sourceResult.dataset.state
}

stop.addEventListener('click', () => {
  stopReading()
  source.value = ''
  source.focus()
})
source.addEventListener('click', () => {
  validity?.current()
})
source.addEventListener('change', async () => {
  stopReading()
  const selected = source.files?.[0]
  if (!validity?.current() || !approvedTree || !selected) return
  const task = new AbortController()
  reading = task
  stop.hidden = false
  sourceResult.textContent = progressLabel(0)
  const deadline = AbortSignal.timeout(600000)
  try {
    const verdict = await compareArchive(
      selected,
      approvedTree.tree,
      approvedTree.commit,
      AbortSignal.any([task.signal, deadline]),
      (percent) => {
        if (!task.signal.aborted && validity?.current()) sourceResult.textContent = progressLabel(percent)
      },
    )
    if (task.signal.aborted || !validity?.current()) return
    sourceResult.dataset.state = verdict.matches ? 'match' : 'error'
    sourceResult.textContent = verdict.message
  } catch (error) {
    if (task.signal.aborted || !validity?.current()) return
    sourceResult.dataset.state = 'error'
    sourceResult.textContent = deadline.aborted
      ? comparisonTimeout
      : error instanceof Error
        ? error.message
        : 'Could not read the source archive.'
  } finally {
    if (reading === task) {
      reading = undefined
      stop.hidden = true
    }
  }
})
function changed(event: Event) {
  if (event.target === source) validity?.current()
  else reset()
}
document.addEventListener('input', changed)
document.addEventListener('change', changed)
window.addEventListener('pageshow', () => {
  if (validity) validity.current()
  else if (active) reset()
})
reset()
