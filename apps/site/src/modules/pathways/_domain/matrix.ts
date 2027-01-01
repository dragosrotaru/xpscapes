/**
 * Pure domain model for the 4 XP Scapes UX Surfaces and the 5-Pillar × 4-Channel
 * Distribution Matrix. Zero I/O or UI imports.
 */

export type ChannelId = 'web' | 'app' | 'cli' | 'packages'

export type RuntimeFilter = 'all' | 'ts' | 'rust'

export interface ChannelMeta {
  readonly id: ChannelId
  readonly label: string
  readonly shortLabel: string
  readonly audience: string
}

export interface PillarEntry {
  readonly id: 'verification' | 'viewing' | 'studio' | 'vault' | 'node'
  readonly number: string
  readonly name: string
  readonly summary: string
  readonly tsPackages: readonly string[]
  readonly rustPackages: readonly string[]
  readonly channels: Readonly<Record<ChannelId, string>>
}

export interface CodeSnippetSpec {
  readonly id: string
  readonly eyebrow: string
  readonly title: string
  readonly summary: string
  readonly label: string
  readonly code: string
}

export const CHANNELS: readonly ChannelMeta[] = [
  {
    id: 'web',
    label: 'Website (xpscapes.com)',
    shortLabel: 'Website',
    audience: 'TypeScript · Zero downloads',
  },
  {
    id: 'app',
    label: 'XP Scapes App (TS & Rust)',
    shortLabel: 'XP Scapes App',
    audience: 'TypeScript & Rust versions',
  },
  {
    id: 'cli',
    label: 'CLI (xpscapes / xpscapes-rs)',
    shortLabel: 'CLI',
    audience: 'Terminal, CI & standalone Node',
  },
  {
    id: 'packages',
    label: 'Code Packages (npm + Cargo)',
    shortLabel: 'Code Packages',
    audience: '@xpscapes/* & xpscapes-*',
  },
] as const

export const PILLARS: readonly PillarEntry[] = [
  {
    id: 'verification',
    number: '01',
    name: 'Verification',
    summary:
      'Checks .scape archives, signatures, key logs, source trees, and ownership offline with zero network calls.',
    tsPackages: ['@xpscapes/protocol'],
    rustPackages: ['xpscapes-protocol'],
    channels: {
      web: 'Built-in browser verifier on every Scape and inspector page — zero install.',
      app: 'Built-in local verifier for every file, contact, and release before it plays.',
      cli: 'xpscapes verify for scripts, release checks, and air-gapped computers.',
      packages: 'Verify .scape files, key logs, and release proofs inside any app.',
    },
  },
  {
    id: 'viewing',
    number: '02',
    name: 'Viewing',
    summary: 'Pure, read-only Scape playback for visuals and audio with zero editor chrome.',
    tsPackages: ['@xpscapes/viewer'],
    rustPackages: ['xpscapes-viewer'],
    channels: {
      web: 'Instant verified playback on xpscapes.com across curated venues and direct links.',
      app: 'Full-screen and multi-display native playback at 4K+ resolution.',
      cli: 'xpscapes dev and headless preview tools for local testing and rendering.',
      packages: 'Embed <xpscapes-viewer> on any webpage or native Rust wgpu widget.',
    },
  },
  {
    id: 'studio',
    number: '03',
    name: 'Studio',
    summary: 'Pal Lisp authoring, live signal bus, standard visual & audio library, and rig patchbay.',
    tsPackages: ['@xpscapes/scape-core', '@xpscapes/plugins', '@xpscapes/studio'],
    rustPackages: ['xpscapes-core', 'xpscapes-plugins', 'xpscapes-studio'],
    channels: {
      web: 'Browser Sandbox and interactive prompt-to-Scape sketching.',
      app: 'Full Studio, Rig Patchbay, and native multi-channel audio, MIDI, and DMX.',
      cli: 'xpscapes new, dev, borrow, pack, mcp, and doctor from your terminal.',
      packages: 'Build TypeScript or Rust plugins, custom studios, or DAW and VJ hosts.',
    },
  },
  {
    id: 'vault',
    number: '04',
    name: 'Vault',
    summary: 'Local-first creative identity, passkeys and hardware keys, contacts, venues, and private encrypted sync.',
    tsPackages: ['@xpscapes/vault'],
    rustPackages: ['xpscapes-vault'],
    channels: {
      web: 'Passkey identity setup, public key-log checks, and curated venue discovery.',
      app: 'Full local-first Vault with hardware keys, contacts, inbox, and private sync.',
      cli: 'xpscapes init, sign, rotate, recover, contact, delegate, and scope.',
      packages: 'Build custom social clients, identity tools, or encrypted sync integrations.',
    },
  },
  {
    id: 'node',
    number: '05',
    name: 'Node',
    summary:
      'Accountless Git host, static mirror, signed .scape release server, curated venue host, and ciphertext store.',
    tsPackages: ['@xpscapes/node'],
    rustPackages: ['xpscapes-node'],
    channels: {
      web: 'Connects automatically to Ulysses and Odysseus, or any custom node URL.',
      app: 'Embedded inside the XP Scapes App with one toggle — or connect to any peer or standalone node.',
      cli: 'Run independently with xpscapes node start, xpscapes-rs node start, and xpscapes publish.',
      packages: 'Embed or deploy custom nodes, mirrors, and curated venue servers.',
    },
  },
] as const

export const DEVELOPER_SNIPPETS: readonly CodeSnippetSpec[] = [
  {
    id: 'embed-viewer',
    eyebrow: 'Embed Anywhere',
    title: 'Embed a verified Scape in any website',
    summary: 'Drop a single web component onto any page. Verification runs in the browser before playback starts.',
    label: 'JS + HTML · @xpscapes/viewer',
    code: `import '@xpscapes/viewer'

// Then render the verified Scape element anywhere on your page:
<xpscapes-viewer
  viewer-url="/player.html"
  node="https://ulysses.xpscapes.net"
  slug="first-light"
></xpscapes-viewer>`,
  },
  {
    id: 'verify-offline',
    eyebrow: 'Offline Verification',
    title: 'Verify a .scape release in TypeScript or Rust',
    summary: 'Check archive integrity and owner approval with zero network access using either runtime.',
    label: 'TypeScript (@xpscapes/protocol) & Rust (xpscapes-protocol)',
    code: `# Integrity-only check (TypeScript CLI)
xpscapes verify ./first-light.scape

# Signed owner verification (TypeScript & Rust parity)
xpscapes verify ./first-light.scape --proof ./first-light.proof.json --trust ./first-light.trust.json
xpscapes-rs verify ./first-light.scape --proof ./first-light.proof.json --trust ./first-light.trust.json`,
  },
  {
    id: 'run-local-node',
    eyebrow: 'Self-Host or Local',
    title: 'Start a local XP Scapes node',
    summary: 'Run a loopback node on your own machine to host Scapes, mirrors, venues, and encrypted backups.',
    label: 'CLI · TypeScript & Rust parity',
    code: `# TypeScript CLI (default loopback 127.0.0.1:4192)
xpscapes node start --port 4192
xpscapes node status --url https://ulysses.xpscapes.net

# Rust version
xpscapes-rs node start --port 4192`,
  },
] as const

export function filterChannels(selected: ChannelId | 'all'): readonly ChannelMeta[] {
  if (selected === 'all') return CHANNELS
  return CHANNELS.filter((channel) => channel.id === selected)
}

export function packagesForRuntime(
  pillar: PillarEntry,
  runtime: RuntimeFilter,
): { readonly ts: readonly string[]; readonly rust: readonly string[] } {
  return {
    ts: runtime === 'rust' ? [] : pillar.tsPackages,
    rust: runtime === 'ts' ? [] : pillar.rustPackages,
  }
}
