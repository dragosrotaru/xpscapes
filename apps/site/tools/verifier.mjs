import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { nobleLicense } from '../../player/tools/viewer.ts'

const hash = (text) => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'"

// One file works from a disconnected computer. This build never reads keys, proofs or a working Scape.
export async function verifierHtml() {
  const result = await build({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL('../src/modules/downloads/_components/verifier.ts', import.meta.url)),
        name: 'Verifier',
        formats: ['iife'],
      },
    },
  })
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output)
  if (outputs.length !== 1 || outputs[0].type !== 'chunk') throw Error('The verifier must work as a single file.')
  const code = outputs[0].code.replace(/<\/script/gi, '<\\/script')
  const [html, css] = await Promise.all(
    ['verifier.html', 'verifier.css'].map((name) => readFile(new URL(name, import.meta.url), 'utf8')),
  )
  const policy =
    "default-src 'none'; script-src " +
    hash(code) +
    '; style-src ' +
    hash(css) +
    "; worker-src blob:; connect-src 'none'; form-action 'none'; base-uri 'none'"
  return html
    .replace('__POLICY__', policy)
    .replace('__NOBLE_NOTICE__', () => nobleLicense.trim())
    .replace(/<style>\s*__STYLE__\s*<\/style>/, () => '<style>' + css + '</style>')
    .replace(/<script>\s*__CODE__\s*<\/script>/, () => '<script>' + code + '</script>')
}
