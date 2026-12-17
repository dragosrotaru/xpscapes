import { pageSource } from '../live/source'
import { start } from './main'
import { el } from './ui'
start(pageSource()).catch((error: unknown) => {
  document.querySelector('#app')!.append(el('div', 'fault', error instanceof Error ? error.message : String(error)))
})
