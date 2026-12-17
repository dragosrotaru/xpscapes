import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Build one immutable player. Only the base64 data slot varies from story to story. */
export async function portable() {
  const root = join(import.meta.dirname, '..')
  const { build } = createRequire(new URL('../../player/package.json', import.meta.url))('vite')
  const output = await build({
    root,
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    resolve: { alias: { '@': join(root, 'src') } },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false,
      lib: { entry: join(root, 'src/modules/author/offline.tsx'), name: 'XPStory', formats: ['iife'] },
    },
  })
  const chunks = (Array.isArray(output) ? output : [output]).flatMap((part) => part.output)
  const script = chunks.find((c) => c.type === 'chunk')?.code.replace(/<\/script/gi, '<\\/script')
  let css = chunks.find((c) => c.fileName.endsWith('.css'))?.source
  if (chunks.length !== 2 || !script || !css)
    throw Error('Offline player must contain exactly one script and one stylesheet.')
  const hash = createHash('sha256').update(script).digest('base64')
  for (const filename of ['apollo.webp', 'mirage.webp']) {
    const image = await readFile(join(root, 'public', filename))
    css = css.replaceAll('/' + filename, 'data:image/webp;base64,' + image.toString('base64'))
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}' blob: data:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src blob:; worker-src blob: data:; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>XP Scapes</title>
<style>${css.replace(/<\/style/gi, '<\\/style')}</style></head>
<body><div id="root"></div><script type="application/octet-stream" id="score">__STORY_BYTES__</script><script>${script}</script></body></html>`
}
