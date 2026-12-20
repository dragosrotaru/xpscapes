import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { Script } from 'node:vm'
import { ROOT_BOOTSTRAP } from '../../../packages/protocol/src/modules/release/_domain/scope.ts'
import { CLI_BOOTSTRAP } from '../src/modules/downloads/_services/check-cli.ts'
import { verifierHtml } from './verifier.mjs'

const hash = (value) => "'sha256-" + createHash('sha256').update(value).digest('base64') + "'"

test('the offline checker contains exactly the allowed code and styles with no external resources', async () => {
  const html = await verifierHtml()
  const [script] = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  const [style] = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1])
  assert.ok(new Script(script))
  assert.equal(CLI_BOOTSTRAP, ROOT_BOOTSTRAP)
  if (ROOT_BOOTSTRAP !== null) assert.ok(script.includes(ROOT_BOOTSTRAP))
  assert.match(html, /<section id="source-comparison" hidden>/)
  assert.match(html, /<input type="file" id="source" accept="\.tar"/)
  assert.match(html, /<input type="file" id="evidence" accept="\.json" aria-describedby="evidence-help"/)
  assert.doesNotMatch(html, /id="(?:trust|pin)"/)
  assert.match(html, /<input type="file" id="later" accept="\.json" multiple/)
  assert.ok(
    html.includes(
      "default-src 'none'; script-src " +
        hash(script) +
        '; style-src ' +
        hash(style) +
        "; worker-src blob:; connect-src 'none'; form-action 'none'; base-uri 'none'",
    ),
  )
  assert.equal(html.split('<script>').length, 2)
  assert.doesNotMatch(html, /<(?:script|img|link|iframe)\b[^>]*\b(?:href|src)=/i)
  assert.doesNotMatch(html, /__CODE__|__STYLE__|__POLICY__|__NOBLE_NOTICE__/)
  assert.ok(html.includes('@noble/post-quantum') && html.includes('Permission is hereby granted'))
})
