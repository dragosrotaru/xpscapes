import { loadSiteFile } from '../../../lib/site-file.ts'

// Only encode the package. Never substitute story text into HTML or JavaScript.
export async function offlinePage(file: File) {
  const template = new TextDecoder('utf-8', { fatal: true }).decode(await loadSiteFile('/story.template'))
  const slot = '>__STORY_BYTES__</script>'
  if (template.split(slot).length !== 2) throw Error('Unexpected offline template.')
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener('load', () => resolve(String(reader.result).split(',')[1]!), { once: true })
    reader.addEventListener('error', () => reject(reader.error), { once: true })
    reader.readAsDataURL(file)
  })
  return new File([template.replace(slot, () => '>' + data + '</script>')], file.name.replace(/\.scape$/, '.html'), {
    type: 'text/html',
  })
}
