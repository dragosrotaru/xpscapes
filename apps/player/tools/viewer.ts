import { build } from 'vite'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const root = join(import.meta.dirname, '..')
export const nobleLicense = readFileSync(new URL('./noble-license.txt', import.meta.url), 'utf8')
// Both offline files embed the notice inside an HTML comment.
if (nobleLicense.includes('--')) throw Error('The license notice cannot contain a double hyphen.')

/** Only the trusted player builds this file. It contains no authored data. */
export async function viewerHtml() {
  const output = await build({
    root,
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: join(root, 'src/modules/viewer/main.ts'), name: 'Scapes', formats: ['iife'] },
    },
  })
  const parts = Array.isArray(output) ? output : [output]
  let css = '',
    js = ''
  for (const result of parts) {
    if (!('output' in result)) throw Error('Unexpected watch build.')
    for (const chunk of result.output) {
      if (chunk.type === 'chunk') js += chunk.code
      else if (chunk.fileName.endsWith('.css')) css += chunk.source
      else throw Error('The viewer needs a separate file: ' + chunk.fileName)
    }
  }
  if (!css || !js) throw Error('Incomplete viewer.')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob: data:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src blob:; worker-src blob:; frame-src about:; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>XP Scapes · Viewer</title>
<style>${css.replace(/<\/style/gi, '<\\/style')}</style></head>
<body>
<!--
${nobleLicense}-->
<section id="open-file">
<p class="brand">XP SCAPES</p>
<h1>Open a Scape</h1>
<p>Choose a .scape file on this device. The player keeps your changes in memory until you close the page.</p>
<label for="pin">Expected manifest digest <span>(optional)</span></label>
<input id="pin" type="text" placeholder="sha256:…" autocomplete="off" spellcheck="false">
<details class="verification">
<summary>Verify owner approval <span>(optional)</span></summary>
<p>Use the release proof from the author and your own trusted owner records. A trust file from a stranger can name anyone as the owner.</p>
<label for="trust">Your trust file</label>
<input id="trust" type="file" accept=".json">
<label for="proof">Release proof</label>
<input id="proof" type="file" accept=".json">
<label for="later">Proofs of the later releases <span>(optional, in any order, for a release of a removed device)</span></label>
<input id="later" type="file" accept=".json" multiple>
<p>Reload this page to clear the files.</p>
</details>
<label class="choose">Choose file<input id="file" type="file" accept=".scape"></label>
<p id="notice" role="alert"></p>
</section>
<div id="record" hidden></div><div id="app"></div>
<script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>`
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const html = await viewerHtml()
  const dir = join(root, 'dist')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'viewer.html'), html)
  process.stdout.write('Built dist/viewer.html\n')
}
