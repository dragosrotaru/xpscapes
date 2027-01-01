# `@xpscapes/protocol`

Offline and live cryptographic verification primitives for XP Scapes.

`@xpscapes/protocol` is **Pillar 1 (Verification)** of the XP Scapes TypeScript SDK (see [Distribution & Ecosystem](../../docs/architecture/distribution-and-ecosystem.md)). It has zero UI dependencies and requires no network access for offline verification. Its Rust counterpart is `xpscapes-protocol`.

## Capabilities

- **Canonical encoding (`csexp1`):** deterministic record serialization and statement IDs (`stmt1:`, `keylog1:`, `policy1:`).
- **Identity & signatures:** `SSHSIG` verification for Ed25519, FIDO2/WebAuthn hardware keys, and post-quantum suites (`ML-DSA`, `SLH-DSA`), plus `KeyLog v2` inception, rotation, guardian recovery, and attestation checks.
- **Releases & ownership:** multi-owner policies, policy rotation walks, conflict resolution, scoped delegation (`software:*`, `registry:*`), checkpoints, and `tree1:` source tree digests.
- **Node & people records:** strict `nodeOrigin()` validation, `xpscapes-node@1` catalog parsing, bounded public API readers, signed Curated Venues, and hybrid post-quantum (`ML-KEM-1024 + X25519`) vault encryption.

## Example

```ts
import { nodeOrigin } from '@xpscapes/protocol/node/address'
import { readNodeCatalog } from '@xpscapes/protocol/node/public-api'
import { verifyLog } from '@xpscapes/protocol/keylog'

const origin = nodeOrigin('https://ulysses.xpscapes.net')
const catalog = await readNodeCatalog(origin, AbortSignal.timeout(10_000), fetch)
```

## Key subpath exports

| Subpath                              | Purpose                                                    |
| ------------------------------------ | ---------------------------------------------------------- |
| `@xpscapes/protocol/canonical`       | Canonical `csexp1` encoder and decoder                     |
| `@xpscapes/protocol/sshsig`          | `SSHSIG` parsing and classical + PQ signature verification |
| `@xpscapes/protocol/keylog`          | `KeyLog v2` verification, log merging, and anchors         |
| `@xpscapes/protocol/record`          | Signed record encoding and `recordId()`                    |
| `@xpscapes/protocol/release`         | `verifyRelease()` and release record types                 |
| `@xpscapes/protocol/policy`          | Owner policy parsing and `policyId()`                      |
| `@xpscapes/protocol/rotation`        | `followPolicy()` ownership rotation walk                   |
| `@xpscapes/protocol/scope`           | Scoped root/role verification                              |
| `@xpscapes/protocol/tree`            | Deterministic `tree1:` source digest calculation           |
| `@xpscapes/protocol/node/address`    | Strict `nodeOrigin()` and `sameNodeOrigin()` validation    |
| `@xpscapes/protocol/node/catalog`    | Strict `parseCatalog()` for `xpscapes-node@1`              |
| `@xpscapes/protocol/node/public-api` | Bounded `readNodeCatalog()` and `readBoundedBytes()`       |
| `@xpscapes/protocol/vault`           | Hybrid post-quantum encrypted vault storage                |
| `@xpscapes/protocol/people/venue`    | Signed Curated Venue verification                          |
