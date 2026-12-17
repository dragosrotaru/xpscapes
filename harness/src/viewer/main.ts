import './viewer.css'
import { start } from '../control/main'
import { el, button } from '../control/ui'
import { memorySource } from '../live/source'
import { MAX_BYTES, playback, unpack } from './package'
import { screenFrame } from './screen'

const file = document.querySelector<HTMLInputElement>('#file')!
const pin = document.querySelector<HTMLInputElement>('#pin')!
const notice = document.querySelector<HTMLElement>('#notice')!
const info = document.querySelector<HTMLElement>('#record')!
const app = document.querySelector<HTMLElement>('#app')!
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function read(input: File) {
  if (input.size > MAX_BYTES) throw Error('Select a file under 256 MiB.')
  const expected = pin.value.trim() || undefined
  const item = await unpack(new Uint8Array(await input.arrayBuffer()), expected)
  const pinStatus = expected ? 'Digest matches.' : 'No external digest supplied.'
  const record = el('details', 'record')
  record.append(el('summary', '', pinStatus + ' Author unverified.'), el('code', '', item.id))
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
