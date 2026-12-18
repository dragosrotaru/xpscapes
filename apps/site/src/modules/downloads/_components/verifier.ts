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
      'Archive and signatures match your policy',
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
        'Source tree': found.sourceTree,
      },
    )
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
document.addEventListener('input', reset)
document.addEventListener('change', reset)
window.addEventListener('pageshow', reset)
reset()
