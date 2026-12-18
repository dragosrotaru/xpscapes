import './viewer.css'
import { start } from '../studio/control/main.ts'
import { el, button } from '../studio/control/ui.ts'
import { memorySource } from '@xpscapes/scape-core/scape/source'
import { MAX_BYTES, playback, unpack } from '@xpscapes/scape-core/package'
import { openRelease, MAX_PROOF } from '@xpscapes/scape-core/proof'
import { readIdeas } from '@xpscapes/scape-core/ideas'
import { screenFrame } from './screen.ts'

const file = document.querySelector<HTMLInputElement>('#file')!
const pin = document.querySelector<HTMLInputElement>('#pin')!
const notice = document.querySelector<HTMLElement>('#notice')!
const info = document.querySelector<HTMLElement>('#record')!
const app = document.querySelector<HTMLElement>('#app')!
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function auxiliary(field: string) {
  const f = document.querySelector<HTMLInputElement>('#' + field)!.files?.[0]
  if (!f) return undefined
  if (f.size > MAX_PROOF) throw Error('Select verification files under 2 MiB each.')
  return await f.text()
}

async function read(input: File) {
  if (input.size > MAX_BYTES) throw Error('Select a file under 256 MiB.')
  const expected = pin.value.trim() || undefined
  const [proof, trust] = await Promise.all([auxiliary('proof'), auxiliary('trust')])
  if ((proof === undefined) !== (trust === undefined))
    throw Error('Select both the release proof and your own trust file.')
  const data = new Uint8Array(await input.arrayBuffer())
  const checked = proof === undefined ? undefined : await openRelease(data, proof, trust!, expected)
  const item = checked?.item ?? (await unpack(data, expected))
  const ideas = checked?.ideas ?? (await readIdeas(item.files))
  // `openRelease` gives only a verified release, and with a checkpoint only `same`, `next` or `resolved`.
  const summary = checked
    ? 'Owner approval verified. ' +
      (checked.release.freshness === 'same'
        ? 'Matches your checkpoint.'
        : checked.release.freshness === 'next'
          ? 'Follows your checkpoint.'
          : checked.release.freshness === 'resolved'
            ? 'Ends a split: it names your checkpoint and the other release with the same number.'
            : 'No checkpoint.') +
      ' Latest version unknown offline.'
    : (expected ? 'Digest matches.' : 'No external digest supplied.') + ' Author unverified.'
  const record = el('details', 'record')
  record.append(el('summary', '', summary), el('code', '', item.id))
  if (checked)
    record.append(el('code', '', checked.project + ' / ' + checked.branch), el('code', '', checked.release.id))
  for (const [name, body] of item.files)
    if (name.startsWith('statements/')) {
      const url = URL.createObjectURL(new Blob([body], { type: 'application/octet-stream' }))
      const a = el('a', '', name)
      a.href = url
      a.download = name.slice('statements/'.length)
      record.append(a)
      window.addEventListener('pagehide', () => URL.revokeObjectURL(url), { once: true })
    }
  if (item.book !== undefined) app.append(el('article', 'book', item.book))
  else {
    const view = playback(item)
    try {
      await start(memorySource(view.snapshot))
      window.addEventListener('pagehide', view.close, { once: true })
    } catch (error) {
      view.close()
      throw error
    }
    for (const path of item.programs.keys()) {
      if (!/^public\/screens\/[a-z0-9_-]+\/index\.html$/.test(path)) continue
      const label = path.split('/')[2]!.replaceAll('-', ' ')
      const run = button('Open ' + label, '', 'Open this program in an isolated frame', () => {
        run.disabled = true
        const status = el('div', '')
        info.append(status)
        void screenFrame(path, item.programs)
          .then((frame) => {
            const dialog = el('dialog', 'screen')
            const close = button('Close screen', '', 'Return to the Scape', () => dialog.close())
            dialog.append(close, frame)
            dialog.addEventListener(
              'close',
              () => {
                dialog.remove()
                run.disabled = false
              },
              { once: true },
            )
            document.body.append(dialog)
            dialog.showModal()
            status.remove()
          })
          .catch((error) => {
            status.textContent = message(error)
            run.disabled = false
          })
      })
      info.append(run)
    }
    if (item.programs.size) info.prepend(el('strong', '', 'This file includes a program.'))
  }
  info.prepend(
    record,
    button('Open another file', '', 'End this session', () => location.reload()),
  )
  if (ideas.length) {
    const trail = el('details', 'record trail')
    const entries = el('ol')
    const numbers = new Map(ideas.map((idea, i) => [idea.id, i + 1]))
    trail.append(el('summary', '', 'Public ideas (' + ideas.length + ')'), entries)
    for (const idea of ideas) {
      const row = el('li')
      if (idea.parents.length)
        row.append(el('small', '', 'Reply to ' + idea.parents.map((id) => '#' + numbers.get(id)).join(', ')))
      row.append(el('p', '', idea.text))
      if (idea.work) row.append(el('code', '', 'Related work ' + idea.work))
      entries.append(row)
    }
    info.append(trail)
  }
  info.hidden = false
  document.getElementById('open-file')!.remove()
}
file.addEventListener('change', () => {
  const input = file.files?.[0]
  if (!input) return
  file.disabled = true
  notice.textContent = 'Checking the files…'
  void read(input).catch((error) => {
    notice.textContent = message(error)
    file.disabled = false
    file.value = ''
  })
})
