// Only encode the package. Never substitute story text into HTML or JavaScript.
export async function offlinePage(file: File) {
  const response = await fetch('/story.template', { credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw Error('Could not load the offline player.')
  const template = await response.text()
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
