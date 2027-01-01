import { test } from 'node:test'
import { deepEqual, equal, ok } from 'node:assert/strict'
import { CHANNELS, DEVELOPER_SNIPPETS, PILLARS, filterChannels, packagesForRuntime } from './matrix.ts'

test('matrix defines all 5 functional pillars with dual TypeScript and Rust packages', () => {
  deepEqual(
    PILLARS.map((p) => p.id),
    ['verification', 'viewing', 'studio', 'vault', 'node'],
  )

  for (const pillar of PILLARS) {
    ok(pillar.tsPackages.length > 0, `${pillar.id} missing TypeScript packages`)
    ok(pillar.rustPackages.length > 0, `${pillar.id} missing Rust packages`)
    for (const pkg of pillar.tsPackages) {
      ok(pkg.startsWith('@xpscapes/'), `expected @xpscapes/* package, got ${pkg}`)
    }
    for (const pkg of pillar.rustPackages) {
      ok(pkg.startsWith('xpscapes-'), `expected xpscapes-* crate, got ${pkg}`)
    }
    for (const channel of CHANNELS) {
      ok(pillar.channels[channel.id].length > 10, `${pillar.id} missing ${channel.id} description`)
    }
  }
})

test('filterChannels returns all 4 channels or a single focused channel', () => {
  equal(filterChannels('all').length, 4)
  deepEqual(
    filterChannels('all').map((c) => c.id),
    ['web', 'app', 'cli', 'packages'],
  )
  const appChannel = filterChannels('app')
  deepEqual(
    appChannel.map((c) => c.id),
    ['app'],
  )
  equal(appChannel[0].shortLabel, 'XP Scapes App')
  ok(appChannel[0].label.includes('XP Scapes App'))
})

test('packagesForRuntime filters TypeScript and Rust packages cleanly', () => {
  const studio = PILLARS.find((p) => p.id === 'studio')
  ok(studio)
  deepEqual(packagesForRuntime(studio, 'ts'), {
    ts: ['@xpscapes/scape-core', '@xpscapes/plugins', '@xpscapes/studio'],
    rust: [],
  })
  deepEqual(packagesForRuntime(studio, 'rust'), {
    ts: [],
    rust: ['xpscapes-core', 'xpscapes-plugins', 'xpscapes-studio'],
  })
  equal(packagesForRuntime(studio, 'all').ts.length, 3)
  equal(packagesForRuntime(studio, 'all').rust.length, 3)
})

test('developer snippets cover viewer embed, offline verification, and local node', () => {
  deepEqual(
    DEVELOPER_SNIPPETS.map((s) => s.id),
    ['embed-viewer', 'verify-offline', 'run-local-node'],
  )
  const embed = DEVELOPER_SNIPPETS[0]
  ok(embed.code.includes("import '@xpscapes/viewer'"))
  ok(!embed.code.includes('unpkg.com'))
  ok(embed.code.includes('<xpscapes-viewer'))
  ok(embed.code.includes('viewer-url="/player.html"'))
  ok(embed.code.includes('https://ulysses.xpscapes.net'))
  ok(embed.code.includes('first-light'))

  const verify = DEVELOPER_SNIPPETS[1]
  ok(verify.code.includes('xpscapes verify ./first-light.scape'))
  ok(verify.code.includes('--proof ./first-light.proof.json'))
  ok(verify.code.includes('--trust ./first-light.trust.json'))
  ok(verify.code.includes('xpscapes-rs verify'))

  const node = DEVELOPER_SNIPPETS[2]
  ok(node.code.includes('xpscapes node start'))
  ok(node.code.includes('xpscapes-rs node start'))
})

test('pathways copy never refers to users as players or uses deprecated app names', () => {
  const texts = [
    ...CHANNELS.flatMap((c) => [c.label, c.shortLabel, c.audience]),
    ...PILLARS.flatMap((p) => [p.name, p.summary, ...Object.values(p.channels)]),
    ...DEVELOPER_SNIPPETS.flatMap((s) => [s.eyebrow, s.title, s.summary, s.label, s.code]),
  ]
  const deprecatedNames = /\b(Unified App|Unified Native App|Companion App|Vault Companion|Desktop Companion)\b/i
  for (const text of texts) {
    equal(/\bplayers\b/i.test(text), false, `disallowed word "players" found in: ${text}`)
    equal(deprecatedNames.test(text), false, `deprecated app name found in: ${text}`)
  }
})
