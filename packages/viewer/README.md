# `@xpscapes/viewer`

Embed cryptographically verified XP Scapes in any website or application.

`@xpscapes/viewer` is **Pillar 2 (Viewing)** of the XP Scapes TypeScript SDK (see [Distribution & Ecosystem](../../docs/architecture/distribution-and-ecosystem.md)). It verifies `.scape` archives and cryptographic release proofs before transferring bytes into a strictly isolated `<iframe>` (`sandbox="allow-scripts"`, never `allow-same-origin`).

## Quick start

### 1. HTML Web Component (`<xpscapes-viewer>`)

Works in plain HTML, React, Vue, Svelte, Astro, or any framework. Safe to import during Node/Next.js SSR.

```html
<script type="module">
  import '@xpscapes/viewer'
</script>

<xpscapes-viewer
  node="https://ulysses.xpscapes.net"
  slug="first-light"
  viewer-url="/viewer.html"
  autoplay
></xpscapes-viewer>
```

Observed attributes: `node`, `slug`, `src`, `proof`, `trust`, `viewer-url`, `scene`, `autoplay`, `badge`.

Events emitted across Shadow DOM (`bubbles: true, composed: true`):

- `xpscapes:state` — full `ViewerState` snapshot on every phase or playback change.
- `xpscapes:verified` — `VerificationSummary` once verification succeeds.
- `xpscapes:error` — `{ phase: 'tampered' | 'error', reason, verification? }` when verification or loading fails.

### 2. Imperative controller (`mountScapeViewer`)

```ts
import { mountScapeViewer } from '@xpscapes/viewer/embed'

const viewer = mountScapeViewer(document.getElementById('stage')!, {
  source: { kind: 'node', node: 'https://ulysses.xpscapes.net', slug: 'first-light' },
  viewerUrl: '/viewer.html',
  autoplay: true,
})

const unsubscribe = viewer.onStateChange((state) => {
  if (state.phase === 'ready') viewer.setScene(0)
})

// Later: aborts in-flight fetches, closes ports, and removes all listeners and DOM nodes.
unsubscribe()
viewer.destroy()
```

Handle methods: `load(source)`, `setScene(nameOrIndex)`, `play()`, `pause()`, `getState()`, `onStateChange(listener)`, and `destroy()`.

### 3. Headless verification (`loadVerifiedScape`)

Verify `.scape` bytes, a node release, or direct URLs without mounting a DOM iframe:

```ts
import { loadVerifiedScape } from '@xpscapes/viewer/verify'

const result = await loadVerifiedScape({
  kind: 'node',
  node: 'https://ulysses.xpscapes.net',
  slug: 'first-light',
})

if (result.ok) {
  // result.summary.trustSource is 'user-trust' | 'node-preview' | 'manifest-only'
  // result.summary.manifest, result.summary.title, result.summary.scenes
}
```

## Security model

- **Strict input validation:** Node addresses pass through `nodeOrigin()` from `@xpscapes/protocol/node/address`. Slugs and URLs reject `javascript:`, `data:`, non-HTTPS remote hosts, credentials, control characters, and `..` path traversal.
- **Opaque-origin iframe isolation:** The embedded frame always uses `sandbox="allow-scripts"` with `referrerpolicy="no-referrer"` and no `allow-same-origin`, so untrusted Scape code cannot read host cookies or storage.
- **Fail-closed verification:** If a node advertises a `trustUrl` signature preview and that preview fails to load, or if any SHA-256 digest or cryptographic signature check fails, verification enters `phase: 'tampered'` and never mounts an iframe.
- **Honest trust labels:** `trustSource` distinguishes `'user-trust'` (verified against a caller-supplied trust file), `'node-preview'` (verified against a node's preview trust file), `'manifest-only'` (SHA-256 archive digest verified with no signature trust file), and `'unverified'`.

## Subpath exports

| Subpath                    | Purpose                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `@xpscapes/viewer`         | Full API: config validators, `loadVerifiedScape`, `mountScapeViewer`, `<xpscapes-viewer>` |
| `@xpscapes/viewer/verify`  | Headless cryptographic fetch and verification (`loadVerifiedScape`)                       |
| `@xpscapes/viewer/embed`   | Imperative sandboxed iframe controller (`mountScapeViewer`)                               |
| `@xpscapes/viewer/element` | `<xpscapes-viewer>` Web Component (`XpScapesViewerElement`, `defineXpScapesViewer`)       |
