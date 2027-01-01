# Packages, Lockfiles, Signed Prompts, and Multi-Artifact Venues

This specification defines the wire formats and safety rules for sharing six kinds of signed artifacts across the XP Scapes App, XP Scapes Nodes, and local workspaces:

- `scape`: a complete playable Scape
- `plugin`: a TypeScript, Rust, or WebAssembly capability plugin
- `expression`: a reusable Pal Lisp patch, synth voice, or visual expression
- `content`: media assets, samples, textures, or data tables
- `skill`: a Markdown skill guide (`SKILL.md`) for creative or hardware workflows
- `prompt`: a signed creative prompt that anyone can inspect or open with **Try**

All signed records use canonical `csexp1` encoding (`@xpscapes/protocol/canonical` and `@xpscapes/protocol/record`). Verifiers enforce size limits and check signatures before they decode fields.

---

## 1. Two-Layer Namespacing

XP Scapes has no global central package registry. Two layers separate human-readable names from cryptographic identity:

1. **Canonical cryptographic layer (`keylog1:<64-hex>/<slug>` or `pkg1:<64-hex>`):**
   - `keylog1:<64-hex>/<slug>` names a portable slug published by one verified key log.
   - `pkg1:<64-hex>` pins an immutable package genesis record (`domainSha256('xpscapes:pkg1', genesisRecordBytes)`).
2. **Local channel alias layer (`@<channel>/<slug>`):**
   - A short local alias such as `@xpscapes/acid-bassline` resolves through a subscribed Venue or Contact mapped in `xpscapes.lock.json` (`channels`).
   - Channel aliases match `/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/`.
   - Package slugs match `/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/`.

**Security invariant:** A package manifest (`xpscapes.pkg.json`) carries ONLY the portable `name` slug. An untrusted manifest can never self-claim `@channel/<slug>`; channel membership is proven only by a curator-signed Venue issue or a local Contact binding.

---

## 2. Package Manifest (`xpscapes-pkg@1`)

Export: `@xpscapes/protocol/pkg` (`xpscapes.pkg.json`, maximum size 64 KiB).

Required fields:

| Field         | Rule                                                                                                                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`      | Exact string `'xpscapes-pkg@1'`                                                                                                                                                                                               |
| `name`        | Portable slug (`PKG_SLUG_RE`)                                                                                                                                                                                                 |
| `kind`        | One of `scape`, `plugin`, `expression`, `content`, `skill`, `prompt`                                                                                                                                                          |
| `version`     | Strict SemVer (`major.minor.patch` with optional `-prerelease`, no leading zeroes on numeric parts)                                                                                                                           |
| `title`       | Safe single-line NFC text, 1..120 characters                                                                                                                                                                                  |
| `description` | Safe single-line NFC text, 0..512 characters                                                                                                                                                                                  |
| `runtime`     | One of `pal`, `ts`, `rust`, `wasm`, `markdown`, `data`                                                                                                                                                                        |
| `license`     | Strict SPDX identifier (`/^[A-Za-z0-9][A-Za-z0-9.+-]{1,63}$/`); `isOpenSpdxLicense()` identifies the standard open licenses                                                                                                   |
| `attribution` | `{ author, person?, sources? }` with optional `keylog1:` ID (must match record/lock `author` when set) and up to 32 external sources (each source `license` is a valid SPDX ID, `'public-domain'`, or `'external-reference'`) |

Optional fields:

- `tags`: up to 16 unique lowercase tags (`/^[a-z0-9][a-z0-9-]{0,31}$/`)
- `capabilities`: up to 32 unique versioned capability IDs (for example `voice/rings@1`)
- `references`: up to 32 generalized references (see Section 3)
- `dependencies`: up to 64 map entries (`parsePackageRef` key -> strict SemVer range value: exact `1.2.3`, caret `^1.2.3`, tilde `~1.2.3`, or `*`)
- `entrypoints`: up to 16 relative forward-slash paths inside the package directory (no leading `/`, no `\`, no `.`, `..`, or `.git` segments)
- `requires`: `{ scapeCore?: <semver-range> }`

Unknown fields are strictly rejected. Package manifests NEVER allow `scripts`, `postinstall`, or arbitrary lifecycle commands. Single-line text fields forbid leading or trailing whitespace so canonical `csexp1` records always round-trip byte-for-byte.

### Signed Package Statement (`xpscapes-pkg@1`)

- Namespace: `xpscapes-pkg@1`
- Limits: `MAX_PKG_RECORD_BYTES` = 128 KiB checked before decode; `MAX_PKG_CLOCK_SKEW_MS` = 15 minutes
- Genesis ID: `pkg1:` + `domainSha256('xpscapes:pkg1', genesisRecordBytes)` where `sequence: 0`, `package: null`, `previous: null`
- Subsequent releases (`sequence > 0`) carry `package: pkg1:<64-hex>` and `previous: stmt1:<64-hex>`
- Every record commits to `author` (`keylog1:`), `manifest` (`PackageManifest`), `tree` (`tree1:`), optional `archiveDigest` (`sha256:`), `issued` (ISO-8601), and optional `expires` (strictly after `issued`)

---

## 3. Generalized `references[]`

Each entry in `references[]` has `{ kind, title, url?, ref?, publisher?, notes? }`:

- `kind`: one of `docs`, `manual`, `spec`, `video`, `repo`, `article`, `package`
- When `kind === 'package'`: `ref` is required and MUST be a `pkg1:`, `venue1:`, or `stmt1:` ID or valid `parsePackageRef()` string; `url` is forbidden.
- For all other kinds: `url` is required and MUST be strictly `https://` with no embedded username or password, no control or bidi characters, no whitespace, and length at most 512 characters (`http:`, `javascript:`, `data:`, and `file:` are rejected); `ref` is forbidden.

Attribution roll-up (`@xpscapes/scape-core/ecosystem/attribution`) deterministically merges and deduplicates creators, licenses, external sources, and references across a Scape and all locked packages.

---

## 4. Cryptographic Lockfile (`xpscapes-lock@1`)

Export: `@xpscapes/protocol/lock` (`xpscapes.lock.json`, maximum size 512 KiB, maximum 256 packages, maximum 64 channels).

Top-level fields:

- `format`: `'xpscapes-lock@1'`
- `channels`: map of local channel alias -> `{ venue: venue1:..., label?, nodeHints?: nodekey1:...[] }` (closed `nodekey1:` IDs only; URLs are forbidden)
- `packages`: array of unique `LockEntry` records pinning `ref`, `name`, `kind`, exact `version`, `author` (`keylog1:`), `release` (`stmt1:`), `tree` (`tree1:`), `manifest` (`sha256:`), `license`, `attribution`, and optional `venue`, `venueIssue`, `channel`

### Explicit Updates and KeyLog Continuity

`planLockUpdate(lock, candidates, options)` enforces strict update safety:

1. **Author continuity:** If `candidate.author !== current.author`, the update is blocked (`author-key-swap`) unless explicit verified owner handover evidence (`fromAuthor`, `toAuthor`, `rotation: stmt1:...`, `verified: true`) is supplied.
2. **Version immutability:** Same SemVer with a different `release`, `tree`, or `manifest` digest is blocked (`digest-mismatch-same-version`).
3. **No silent downgrades:** Lower SemVer is blocked (`downgrade`).
4. **Range and major approval:** `patch`, `minor`, and `major` updates are classified explicitly; major bumps and verified handovers require explicit approval in `applyLockUpdatePlan()`.

---

## 5. Signed Prompts (`xpscapes-prompt@1`) and Try

Export: `@xpscapes/protocol/prompt` (maximum size 32 KiB).

- Namespace: `xpscapes-prompt@1`
- Prompt ID: `prompt1:` + `domainSha256('xpscapes:prompt1', recordBytes)`
- Fields: `v: 1`, `kind: 'prompt'`, `author` (`keylog1:`), optional `title` (1..120), `text` (1..4000 safe UTF-8 NFC text, LF line breaks allowed, all other control and bidi characters rejected), optional `tags` (max 12), optional `skills` (max 16 valid package refs), optional `packages` (max 16 valid package refs), optional `attachment` (`{ release, manifest, project, branch, title?, slug? }`), `visibility` (`'private' | 'circle' | 'venue'`), and `issued`.

When someone clicks **Try** in the XP Scapes App, the app verifies the signed prompt, loads any pinned `skills`, `packages`, or `attachment` through the normal verification path, and opens an isolated draft without modifying existing saved work.

---

## 6. Multi-Artifact Venue Channels (`xpscapes-venue@1`)

Export: `@xpscapes/protocol/people/venue`.

`VenueItem` supports five optional fields while keeping all existing Scape-only Venue records byte-for-byte compatible:

- `kind?: PackageKind` (defaults semantically to `'scape'` via `venueItemKind(item)`)
- `slug?: string` (`PKG_SLUG_RE`)
- `version?: string` (strict SemVer)
- `license?: string` (strict SPDX identifier)
- `tags?: readonly string[]` (up to 12 unique lowercase tags)

All existing `v: 1` Venue invariants remain enforced: 64 KiB cap before signature verification (VEN-9), 30-day maximum issue window (VEN-3), closed `nodekey1:` hints with zero URLs (VEN-8), duplicate release/manifest refusal, and `maxPerAuthor` in `1..3` (VEN-5 anti-Sybil bound).

---

## 7. Local Package Project Safety

Export: `@xpscapes/scape-core/ecosystem/project`.

- `readPackageManifestFile(dir)` and `readLockfileFromDir(dir)` open files strictly with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verify regular file type before reading, enforce byte ceilings (`64 KiB` / `512 KiB`), and reject symlinks or files that change during read.
- `writePackageManifestFile(dir, manifest)` and `writeLockfileToDir(dir, lock)` write deterministically through a `0600` temporary file (`O_CREAT | O_EXCL | O_NOFOLLOW`), call `fsync`, and atomically rename into place.
- `validatePackageDirectory(dir)` checks `xpscapes.pkg.json`, rejects symlinks (including trailing-slash symlinked roots and escaping/internal symlinks) and special files, enforces `MAX_PKG_DIR_DEPTH` (32), `MAX_PKG_DIR_ENTRIES` (8192), `MAX_PKG_DIR_FILES` (4096), and `MAX_PKG_DIR_BYTES` (128 MiB), verifies every declared entrypoint by stat-only regular-file check inside `dir`, and verifies `skill` packages include a readable non-empty `SKILL.md` (or declared `entrypoints.skill`).
