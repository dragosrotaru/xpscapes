# `@xpscapes/scape-core`

Pal Lisp v2 compiler, capability contracts, `.scape` archive packaging, release proof verification, and Scape inspection.

`@xpscapes/scape-core` is the language and packaging foundation for **Pillar 3 (Studio)** and **Pillar 2 (Viewing)** of the XP Scapes TypeScript SDK (see [Distribution & Ecosystem](../../docs/architecture/distribution-and-ecosystem.md)). Its Rust counterpart is `xpscapes-core`.

## Capabilities

- **Pal Lisp v2:** parser, macro expander, evaluator, canonical AST, and WGSL/GLSL shader compiler.
- **`.scape` packaging & proofs:** deterministic `pack()` / `unpack()` archive format (`XPSCAPE1`), `openRelease()` / `acceptedTrust()` verification built on `@xpscapes/protocol`, source tree diffing (`packageAgainstSource`), and `closure2:` reusable expression borrowing.
- **Inspection & live state:** static Scape dependency and control inspection (`inspect()`), stateful CHOP Signal Bus, capability ABI validation, constrained editing grammar, and `doctor` diagnostics.

## Example

```ts
import { unpack } from '@xpscapes/scape-core/package'
import { openRelease } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'

// Verify a signed .scape release against a trust file:
const opened = await openRelease(scapeBytes, proofJson, trustJson)

// Or verify archive integrity alone and inspect scape.pal:
const item = await unpack(scapeBytes)
const meta = header(new TextDecoder().decode(item.files.get('scape.pal')!))
```

## Key subpath exports

| Subpath                                | Purpose                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------ |
| `@xpscapes/scape-core/package`         | `pack()`, `unpack()`, `digest()`, `playback()`, `packageAgainstSource()` |
| `@xpscapes/scape-core/proof`           | `openRelease()`, `acceptedTrust()`, `readTrust()`, `mergeTrust()`        |
| `@xpscapes/scape-core/lisp/parse`      | Pal Lisp v2 parser and AST helpers                                       |
| `@xpscapes/scape-core/lisp/compile`    | Visual shader compiler (WGSL / GLSL)                                     |
| `@xpscapes/scape-core/scape/header`    | `scape.pal` header and capability contract parser                        |
| `@xpscapes/scape-core/scape/inspect`   | Static entry, dependency, and control discovery                          |
| `@xpscapes/scape-core/live/signal-bus` | Stateful CHOP signal bus                                                 |
| `@xpscapes/scape-core/closure`         | `closure2:` reusable expression closures                                 |
| `@xpscapes/scape-core/doctor`          | Automated Scape validation checks                                        |
