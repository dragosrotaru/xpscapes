import { pageSource } from '@xpscapes/scape-core/scape/source'
import { start } from './main.ts'
import { el } from './ui.ts'
start(pageSource()).catch((error: unknown) => {
  document.querySelector('#app')!.append(el('div', 'fault', error instanceof Error ? error.message : String(error)))
})
