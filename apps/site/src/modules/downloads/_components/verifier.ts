import '../../../../../player/src/lib/browser-mldsa.ts'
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
import { checkDigest, verifySoftware } from '../_services/verify.ts'

const control = (id: string) => document.querySelector<HTMLInputElement>('#' + id)!
const check = document.querySelector<HTMLButtonElement>('#check')!
const result = document.querySelector<HTMLElement>('#result')!
const details = document.querySelector<HTMLDListElement>('#details')!
let revision = 0

function reset() {
  ++revision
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
  details.replaceChildren()
}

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

function file(id: string, name: string) {
  const chosen = control(id).files?.[0]
  if (!chosen) throw Error('Choose the ' + name + '.')
  return chosen
}

check.addEventListener('click', async () => {
  reset()
  const current = revision
  check.disabled = true
  check.textContent = 'Checking…'
  const signed = control('signature').checked
  try {
    const archive = file('archive', 'CLI archive')
    if (!signed) {
      const id = await checkDigest(archive, control('digest').value.trim())
      if (current !== revision) return
      report(
        'match',
        'The checksum matches',
        'The bytes match the digest you entered. This check does not identify the publisher.',
        { 'SHA-256': id },
      )
      return
    }
    const found = await verifySoftware(archive, {
      file: file('description', 'signed description package'),
      proof: file('proof', 'release proof'),
      trust: file('trust', 'trust file'),
      later: Array.from(control('later').files ?? []),
      pin: control('pin').value.trim(),
    })
    if (current !== revision) return
    const freshness =
      found.freshness === 'unknown'
        ? 'Your trust file has no saved release to compare.'
        : 'The release passed the checkpoint check in your trust file.'
    report(
      'match',
      'CLI download and signatures match your policy',
      freshness + ' An offline check cannot tell you about later releases or key changes.',
      {
        Product: found.project + ' / ' + found.branch,
        Archive: found.filename,
        'Issue date': found.issued,
        'SHA-256': found.id,
        ['Release ' + found.sequence]: found.release,
        'First policy': found.first,
        ['Signing policy · Version ' + found.policyVersion]: found.policy,
        'Change of owners': found.rotation ?? undefined,
        ...Object.fromEntries(found.warnings.map((text, i) => ['Warning ' + (i + 1), verificationMessage(text)])),
        ...Object.fromEntries(
          found.need.map((item, i) => [
            'Missing record ' + (i + 1),
            item.kind === 'keylog'
              ? 'Key history for ' + item.person + (item.after ? ' after ' + item.after : '')
              : item.kind === 'record'
                ? item.id
                : 'Change for version ' + item.version,
          ]),
        ),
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
    if (current !== revision) return
    const message =
      error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Check the proof and trust files.'
    report('error', 'Check failed', verificationMessage(message))
  } finally {
    if (current === revision) {
      check.disabled = false
      check.textContent = signed ? 'Check owner signatures' : 'Compare checksum'
    }
  }
})
const order = document.getElementById('proof-order')!
const laterInput = control('later')
const removeLater = document.querySelector<HTMLButtonElement>('#clear-later')!
function showSelection() {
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
source.addEventListener('change', async () => {
  stopReading()
  const selected = source.files?.[0]
  if (!approvedTree || !selected) return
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
        if (!task.signal.aborted) sourceResult.textContent = progressLabel(percent)
      },
    )
    if (task.signal.aborted) return
    sourceResult.dataset.state = verdict.matches ? 'match' : 'error'
    sourceResult.textContent = verdict.message
  } catch (error) {
    if (task.signal.aborted) return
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
  if (event.target !== source) reset()
}
document.addEventListener('input', changed)
document.addEventListener('change', changed)
window.addEventListener('pageshow', reset)
reset()
