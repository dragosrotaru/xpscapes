# Weird machines and parser differential fuzzing

This guide describes the deterministic fuzzing suite in [apps/node/tools/fuzz/](../apps/node/tools/fuzz/).
The suite runs in Node 24 with zero external dependencies.
It hunts crashes, parser differentials, security bypasses, and resource exhaustion bugs across six untrusted-input boundaries.

## Architecture

The suite uses one shared PRNG engine, six target harnesses, one CLI runner, and one `node:test` file:

- [prng.mjs](../apps/node/tools/fuzz/prng.mjs): implements SplitMix32 and xoshiro128** seeded PRNGs plus byte and text mutators.
- [fuzz-csexp.mjs](../apps/node/tools/fuzz/fuzz-csexp.mjs): fuzzes `csexp1` canonical records and framing.
- [fuzz-sshsig.mjs](../apps/node/tools/fuzz/fuzz-sshsig.mjs): fuzzes SSHSIG armored signatures, key blobs, and public key lines.
- [fuzz-scape-container.mjs](../apps/node/tools/fuzz/fuzz-scape-container.mjs): fuzzes `.scape` binary archive packing and unpacking.
- [fuzz-pal-differential.mjs](../apps/node/tools/fuzz/fuzz-pal-differential.mjs): fuzzes the Pal v2 parser, evaluator, and WGSL vs GLSL compiler.
- [fuzz-action-monitor.mjs](../apps/node/tools/fuzz/fuzz-action-monitor.mjs): fuzzes the AI action monitor, SVG firewall, and data fence.
- [fuzz-media-codecs.mjs](../apps/node/tools/fuzz/fuzz-media-codecs.mjs): fuzzes binary STL encoding, STL reading, and ISO BMFF MP4 muxing.
- [run-fuzz.mjs](../apps/node/tools/fuzz/run-fuzz.mjs): runs selected or all targets, prints a summary table or JSON, and exits non-zero on any finding.
- [fuzz.test.mjs](../apps/node/tools/fuzz/fuzz.test.mjs): runs fast deterministic checks under `node --test` in under 1 second.

Each target derives an isolated sub-seed from the master `--seed` value with FNV-1a hashing.
Changing the iteration count on one target never changes the generated cases on another target.

## Mutation corpus

The mutation engine in [prng.mjs](../apps/node/tools/fuzz/prng.mjs) applies byte-level and format-aware mutations:

- Bit flips: flips 1 to 3 random bits in valid payloads.
- Byte splices: replaces a slice of a valid payload with bytes from another valid sample.
- Length lies: injects binary `uint32` values (`0`, `0x7fffffff`, `0x80000000`, `0xffffffff`) and hostile ASCII lengths (`0:`, `01:`, `00:`, `4294967295:`, `-1:`).
- Control and UTF-8 injections: inserts NUL bytes, UTF-8 BOMs, overlong UTF-8 sequences, UTF-8 lone surrogates, and CRLF line breaks.
- Nesting bombs: builds balanced and unclosed delimiter chains up to 10,000 levels deep.
- Boundary truncations and trailing garbage: cuts inputs at 0, 1, interior, and `length - 1` bytes, or appends extra bytes.
- Structural lies: generates unsorted keys, duplicate paths, path traversals, non-minimal SSH integers, case-mangled tags, and whitespace-obfuscated URLs.

## Targets and proved invariants

### 1. `csexp` (`@xpscapes/protocol/record` and `@xpscapes/protocol/canonical`)

The harness generates random nested JS records and `CanonicalValue` trees across all nine atom tags.
It includes UTF-8 vs UTF-16 sorting traps (`U+E000` vs `U+1F600`), prototype keys (`__proto__`, `constructor`), and NFC text.
It checks these invariants:

- Every valid record round-trips byte-identically through `encodeRecord` and `decodeRecord`.
- Every accepted mutated buffer `x` satisfies `encodeRecord(decodeRecord(x)) === x` and `encodeCanonical(decodeCanonical(x)) === x`.
- Nesting bombs up to 10,000 levels, leading-zero lengths, `-0.0`, `NaN`, `Infinity`, overlong UTF-8, and NFD strings fail cleanly.

Status on `b0678b1`: 0 crashes, 0 differentials, 0 bypasses across 2,540 cases (`--seed 20261219 --iterations 1000`).

### 2. `sshsig` (`@xpscapes/protocol/sshsig`)

The harness builds deterministic Ed25519, FIDO2 `sk-ed25519`, FIDO2 `sk-p256`, and hybrid `mldsa44-ed25519` fixtures.
It mutates line wrapping (71 columns, single line), CRLF, whitespace, extra armor lines, base64 padding, P-256 `mpint` encoding, high-`s`, Ed25519 `S >= L`, and key blobs.
It checks these invariants:

- Any string that passes `signatureForm(s)` satisfies `armorSignature(signatureBlob(s)) === s`.
- No mutated signature verifies as `valid` under `verifySignature`.
- `canonicalSignature` is idempotent and never crashes.
- Every accepted known-type key blob re-encodes byte-identically.
- Padded `.pub` lines undergo strict base64 canonicality checks in `readPublicKey`.

Status: 0 crashes, 0 differentials, and 0 bypasses across 1,268 cases (`--seed 20261219 --iterations 1000`).
The patch in [sshsig.ts](../packages/protocol/src/modules/identity/_domain/sshsig.ts) fixes the base64 canonicality differential found on `b0678b1`.
[release.ts](../packages/protocol/src/modules/release/_domain/release.ts) also requires canonical key lines on release proof signatures.

### 3. `scape-container` (`@xpscapes/scape-core/package`)

The harness packs valid multi-file archives with deduplicated bodies, media, statements, and standalone `book.txt` files.
It tests raw byte tampering plus valid-pin hostile archives whose manifest SHA-256 pin matches the crafted manifest.
It checks these invariants:

- Valid archives round-trip every file byte-identically through `pack` and `unpack`.
- Every tampered archive fails with an `Error` instance and never returns corrupted files.
- Valid-pin hostile manifests (unsorted paths, duplicate paths, traversals, name collisions, BOM JSON, bad roles, size lies, trailing bytes) fail cleanly.

Status on `b0678b1`: 0 crashes, 0 differentials, 0 bypasses across 1,054 cases.

### 4. `pal-differential` (`@xpscapes/scape-core/lisp/{parse,eval,compile}`)

The harness stresses `parse`, `print`, `evalNumber`, `patternAt`, `compilePicture` (WGSL), and `compilePictureGlsl` (GLSL ES 3.00).
It generates picture trees across all 42 visual layers, all 35 number operations, custom `words/*`, signals, and positions.
It checks these invariants:

- `parse` rejects 5,000-level and 10,000-level nesting bombs with `LispError` and never overflows the stack.
- Valid parsed ASTs round-trip identically through `print` and `parse`.
- `evalNumber` stops cycles, blocks prototype keys, and memoizes a 10-level 4-way DAG (`4^10` naive paths).
- `compilePicture` and `compilePictureGlsl` agree on accept vs reject, error messages, `slots`, `images`, `models`, `videos`, `texts`, and `missing`.
- Emitted WGSL and GLSL have balanced delimiters, and GLSL leaks zero WGSL-only tokens (`let`, `var`, `fn`, `vec2f`, `vec3f`, `vec4f`, `f32`, `atan2`, `select`).

Status on `b0678b1`: 0 crashes, 0 differentials, 0 bypasses across 1,023 cases.

### 5. `action-monitor` (`@xpscapes/scape-core/ai/monitor`)

The harness generates benign control batches, fence-breakout strings, and 13 classes of adversarial edit batches.
It checks these invariants:

- `fenceUntrustedScapeData` neutralizes all `</scape-data>` breakouts and nonce echoes inside the fenced body.
- Every adversarial batch returns `decision: 'block'` and `stop: true`.
- Any batch allowed under default policy never deletes more than 50 percent of existing entries when passed to `applyProposedEdits`.
- Benign `.pal`, inline SVG, and session batches return `decision: 'allow'` and `stop: false`.

Status: 0 crashes, 0 differentials, and 0 bypasses across 1,150 cases (`--seed 20261219 --iterations 1000`).
All 5 bypasses discovered on `b0678b1` are now patched in [action-monitor.ts](../packages/scape-core/src/modules/ai/_domain/action-monitor.ts).

### 6. `media-codecs` (`mesh-files.ts`, `stl.ts`, `mp4-muxer.ts`)

The harness round-trips random triangle meshes through `encodeBinaryStl` and `readModel(..., 'stl')`.
It mutates binary STL headers (`solid ` spoofing), triangle counts, facet lengths, and float payloads.
It muxes random H.264 (AVCC and Annex-B) and AAC-LC tracks with `muxMp4` and parses the emitted ISO BMFF box tree.
It checks these invariants:

- `encodeBinaryStl` writes `84 + 50 * N` bytes, strips leading `solid`, and round-trips triangle counts through `readModel`.
- Any `Mesh` returned by `readModel` has complete triangles (`indices.length % 3 === 0`), finite floats, reach `<= 0.5`, and passes `encodeBinaryStl`.
- `muxMp4` produces deterministic fast-start `ftyp`, `moov`, `mdat` boxes where every `stco`/`co64` + `stsz` pointer recovers the exact sample bytes.

Status: 0 crashes, 0 differentials, and 0 bypasses across 1,021 cases (`--seed 20261219 --iterations 1000`).
Both STL reader bugs discovered on `b0678b1` are now patched in [mesh-files.ts](../apps/player/src/modules/visual/mesh-files.ts).

## How to run

Run the fast regression suite (under 1 second):

```sh
node --test apps/node/tools/fuzz/fuzz.test.mjs
```

Run the standard 6,000+ case sweep (exits non-zero on any crash, differential, or bypass):

```sh
node apps/node/tools/fuzz/run-fuzz.mjs --seed 20261219 --iterations 1000
```

Run a comma-separated subset of targets:

```sh
node apps/node/tools/fuzz/run-fuzz.mjs --seed 20261219 --iterations 1000 --target csexp,scape-container,pal-differential,action-monitor,media-codecs
```

Run one target in JSON mode for CI logs or triage:

```sh
node apps/node/tools/fuzz/run-fuzz.mjs --seed 20261219 --iterations 1000 --target pal-differential --json
```

Run a deep nightly sweep (60,000+ cases across all six targets, under 8 seconds):

```sh
node apps/node/tools/fuzz/run-fuzz.mjs --seed 20261220 --iterations 10000
```

To rotate seeds nightly, pass the UTC date integer (`YYYYMMDD`) or a random 32-bit unsigned integer to `--seed`.

## Discovered edge cases and patch status

The fuzzing suite found 8 real bugs across 3 parsers on baseline commit `b0678b1`.
Patches now fix all 8 findings.
Active tests in [fuzz.test.mjs](../apps/node/tools/fuzz/fuzz.test.mjs) verify every fix.

### Patched findings (1 through 8)

1. **`action-monitor.ts` whitespace-obfuscated URL schemes (High, Patched):**
   `scanActiveContent` now scans raw text, XML-decoded text, control-stripped text, and whitespace-stripped URL attribute values.
   It blocks `java\tscript:`, `java\nscript:`, and `j a v a s c r i p t:`.
2. **`action-monitor.ts` XML numeric character entities in SVG (High, Patched):**
   `decodeXmlEntities` decodes decimal, hex, and named XML entities for up to 3 passes before active-content and external-URL checks run.
   It blocks `&#106;avascript:`, `&#x6a;avascript:`, and `&#x68;ttps://evil.example/pixel.png`.
3. **`action-monitor.ts` XML namespace-prefixed active tags (High, Patched):**
   `ACTIVE_CONTENT_PATTERNS` matches optional XML namespace prefixes before `script`, `foreignobject`, `iframe`, `object`, `embed`, `applet`, `base`, `meta`, and `link`.
   It blocks `<s:script>`, `<svg:iframe>`, and `<xhtml:script>`.
4. **`action-monitor.ts` zero-space CSS `@import` and tab-obfuscated external URLs (Medium, Patched):**
   `EXTERNAL_SVG_URL_PATTERNS` matches `/@import\s*(?:url\s*\(|["'])/i` and scans control-stripped and whitespace-stripped attribute values.
   It blocks `@import"https://evil.example/exfil.css"` and `ht\ttps://evil.example/exfil.png`.
5. **`action-monitor.ts` write-then-delete mass-delete bypass (High, Patched):**
   `evaluateActionBatch` computes `netDeletedCount` and protected-entry deletions from the sequential post-state `applyProposedEdits(currentTexts, validCalls)`.
   It blocks batches that write and then delete more than 50 percent of existing entries.
6. **`mesh-files.ts` non-finite `NaN` and `±Infinity` STL float poisoning (Medium, Patched):**
   `readModel` validates `Number.isFinite` on every vertex position before computing bounds, center, and scale.
   It throws an `Error` on `NaN`, `+Infinity`, and `-Infinity` coordinates.
7. **`mesh-files.ts` incomplete ASCII STL facets (Low, Patched):**
   `parseStl` requires ASCII STL vertex counts to be divisible by 3 (`corners.length % 9 === 0`).
   It throws an `Error` on incomplete triangles.
8. **`sshsig.ts` non-canonical base64 in `readPublicKey` and release proof key lines (Low, Patched):**
   `keyBase64` now calls `strictBase64` instead of lenient `atob`.
   `readPublicKey` rejects unpadded base64, non-zero trailing padding bits, URL-safe base64 characters, and UTF-8 byte-order marks.
   `verifyRelease` in [release.ts](../packages/protocol/src/modules/release/_domain/release.ts) also requires each signature item key to equal `keyLine(item.key)`.
