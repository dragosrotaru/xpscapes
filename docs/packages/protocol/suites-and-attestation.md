# Signature suites, post-quantum wire forms, and hardware attestation

This page is the protocol contract for signature suites, post-quantum wire forms, hardware attestation, guardian bans, and WebAuthn passkeys.
Every reader and writer in TypeScript, Rust, the creator CLI, the companion app, the node, and the website will follow these exact rules across the staged rollout.
At the registry landing, `@xpscapes/protocol/suites` and `people/_domain/records.ts` implement the registry in TypeScript while the remaining CLI, site, node, vault, and Rust consumers migrate in the follow-up landings, and the three `reserved` suites stay rejected by verifiers until reader rollout completes.

The code and test vectors are the reference:

- [`suites.ts`](../../../packages/protocol/src/modules/identity/_domain/suites.ts) (`@xpscapes/protocol/suites`): the immutable `SUITE_REGISTRY`, `suiteTypeOf`, `suiteInfo`, `suiteStrength`, custody helpers, and `attestationChallengeBytes`.
- [`sshsig.ts`](../../../packages/protocol/src/modules/identity/_domain/sshsig.ts) (`@xpscapes/protocol/sshsig`): the one-form SSHSIG armor, public-key blob reader, and signature verifier.
- [`keylog.ts`](../../../packages/protocol/src/modules/identity/_domain/keylog.ts) (`@xpscapes/protocol/keylog`): key log entry rules, `MAX_SIGNATURE_TEXT`, and device separation.
- [`policy.ts`](../../../packages/protocol/src/modules/release/_domain/policy.ts) (`@xpscapes/protocol/policy`): `requireAttested`, `forbidGuardians`, and one-way policy floors.
- [`suites-v1.json`](../../../packages/protocol/test-vectors/suites-v1.json): cross-language conformance vectors for TypeScript and Rust.

## Suite registry and orthogonal security axes

XP Scapes classifies every signature suite along three independent axes.
As the rollout completes, callers stop inspecting key prefixes such as `sk-` directly and instead query `@xpscapes/protocol/suites` (or the matching Rust `suites` module).

### Security axes

1. **`custodyTier` (`0`, `1`, `2`, or `3`):** measures physical key custody.
   - `0`: a software key file on disk.
   - `1`: a WebAuthn passkey mediated by a browser.
   - `2`: a FIDO2 CTAP hardware security key without verified maker attestation (claimed hardware).
   - `3`: a FIDO2 CTAP hardware security key with a verified maker attestation chain in the key log.
2. **`pqLevel` (`0`, `2`, or `3`):** measures NIST post-quantum security category.
   - `0`: classical cryptography only.
   - `2`: NIST Category 2 post-quantum security.
   - `3`: NIST Category 3 post-quantum security.
3. **`latticeIndependent` (`boolean`):** `true` only when the post-quantum signature does not depend on structured-lattice assumptions.

### Registry table

Active suites (`status: "active"`) verify in `sshsig.ts` today.
Reserved suites (`status: "reserved"`) freeze their identifiers, capabilities, and wire layouts before any signer ships.
Current verifiers reject reserved suites until reader rollout completes.

| Suite ID | Status | `custodyTier` | `pqLevel` | `latticeIndependent` | `attestedCapable` | `requiresApplication` | `allowsRecovery` | `allowsRootOrRoleScope` | `allowsPolicyRotation` | `allowsAnchors` | `allowsAgent` | `isHardware` | `isPasskey` | `isCoSignPq` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ssh-ed25519` | `active` | `0` | `0` | `false` | `false` | `false` | `true` | `false` | `true` | `true` | `true` | `false` | `false` | `false` |
| `sk-ecdsa-sha2-nistp256@openssh.com` | `active` | `2` | `0` | `false` | `true` | `true` | `true` | `true` | `true` | `true` | `false` | `true` | `false` | `false` |
| `sk-ssh-ed25519@openssh.com` | `active` | `2` | `0` | `false` | `true` | `true` | `true` | `true` | `true` | `true` | `false` | `true` | `false` | `false` |
| `ssh-mldsa44-ed25519` | `active` | `0` | `2` | `false` | `false` | `false` | `true` | `true` | `true` | `true` | `true` | `false` | `false` | `true` |
| `webauthn-sk-ecdsa-sha2-nistp256@openssh.com` | `reserved` | `1` | `0` | `false` | `false` | `true` | `false` | `false` | `false` | `false` | `false` | `false` | `true` | `false` |
| `xps-mldsa65-ed25519` | `reserved` | `0` | `3` | `false` | `false` | `false` | `true` | `true` | `true` | `true` | `true` | `false` | `false` | `true` |
| `xps-slhdsa-shake-192s` | `reserved` | `0` | `3` | `true` | `false` | `false` | `true` | `true` | `true` | `true` | `true` | `false` | `false` | `true` |

### Parsing and custody helper rules

`suiteTypeOf(keyOrSuite)` accepts either a bare suite identifier or a single-line OpenSSH `.pub` line.
It extracts the first horizontal-whitespace (`0x20` or `0x09`) token and checks exact membership in `SUITE_REGISTRY` using own properties only.

`suiteTypeOf` rejects all of these inputs and returns `undefined`:

1. Non-string values, empty strings, and strings that start with whitespace or a UTF-8 BOM (`U+FEFF`).
2. Bare suite identifiers followed by trailing whitespace or newlines without a key token.
3. Multi-line strings (any `0x0D` or `0x0A` other than a single optional trailing LF or CRLF on a public-key line).
4. Public-key lines whose second token starts with whitespace or an ASCII control byte.
5. Legacy or unknown suite names, including `ssh-mldsa44-ed25519@openssh.com`, `sk-unknown@openssh.com`, `ssh-rsa`, `ecdsa-sha2-nistp256`, uppercase names, and object prototype property names (`toString`, `constructor`, `__proto__`, `hasOwnProperty`).

`suiteStrength(keyOrSuite, { attested })` returns the orthogonal strength summary `{ id, status, custodyTier, pqLevel, latticeIndependent, attested }`.
It sets `custodyTier` to `3` and `attested` to `true` only when `info.attestedCapable` is `true` and `options.attested` is `true`.
Software suites (`custodyTier: 0`) and WebAuthn passkeys (`custodyTier: 1`) never upgrade, even if a caller passes `attested: true`.

`isHardwareSuite(keyOrSuite)` returns `true` only when `custodyTier >= 2`.
It always returns `false` for WebAuthn passkeys, software keys, and unknown suites.

`meetsHumanCustody(entry, keyOrSuite)` returns `true` only when `suiteInfo(keyOrSuite)` is defined and either `headHasHardwareDevice(entry)` is `false` or `isHardwareSuite(keyOrSuite)` is `true`.

## One-form wire specification for `xps-mldsa65-ed25519` and `xps-slhdsa-shake-192s`

Both `xps-mldsa65-ed25519` and `xps-slhdsa-shake-192s` use the same SSHSIG outer envelope, signed-data preamble, and canonical armor rules as the active suites in `sshsig.ts`.
Every length-prefixed field written as `string(x)` is a big-endian `uint32` byte length followed by the exact bytes of `x`.
No trailing bytes may follow the final field of any public-key blob, inner signature field, or outer SSHSIG envelope.

### Shared SSHSIG outer envelope and armor

The outer SSHSIG blob has these exact fields in order:

```text
byte[6]  "SSHSIG"       // ASCII magic bytes
uint32   1              // SSHSIG version (must equal 1)
string   publicKey      // canonical SSH public-key blob
string   namespace      // non-empty purpose string, such as "xpscapes-release@1"
string   ""             // reserved field (must be 0 bytes)
string   "sha512"       // message hash algorithm (the verifier accepts only "sha512")
string   signature      // canonical inner signature blob
```

The SSHSIG signed-data preamble `data` has these exact fields in order:

```text
byte[6]  "SSHSIG"
string   namespace
string   ""
string   "sha512"
string   SHA-512(message)   // 64 bytes
```

The canonical armored text matches `armorSignature(blob)` byte for byte:

1. Header line: `-----BEGIN SSH SIGNATURE-----\n` (30 bytes).
2. Body: standard RFC 4648 base64 (`A-Z`, `a-z`, `0-9`, `+`, `/`) with `=` padding and zero unused padding bits, wrapped at exactly 70 characters per line (last line 1 to 70 characters), each line ending in one LF (`0x0A`).
3. Footer line: `-----END SSH SIGNATURE-----\n` (28 bytes).
4. Strict limits: no CR (`0x0D`), no leading or trailing spaces, no blank lines, no UTF-8 BOM, and total text length at most `MAX_SIGNATURE_TEXT` (`32,768` characters).

The verifier checks the armor and inner field form (`signatureForm`) before any cryptographic check and rejects every other spelling with `SIGNATURE_FORM_TEXT`.

### `xps-mldsa65-ed25519` (hybrid ML-DSA-65 and Ed25519)

`xps-mldsa65-ed25519` mirrors the OpenSSH 10.6 `ssh-mldsa44-ed25519` encoding in `sshsig.ts`, upgrading the post-quantum half from FIPS 204 ML-DSA-44 (Category 2) to FIPS 204 ML-DSA-65 (Category 3).

**Public-key blob (2,011 bytes):**

```text
string  "xps-mldsa65-ed25519"           // 4 + 19 bytes
string  mldsa65_pk[1952] || ed25519_pk[32]  // 4 + 1,984 bytes (one concatenated SSH string)
```

- The key-material string has exact length `1,984` bytes (`1,952` ML-DSA-65 bytes followed by `32` Ed25519 bytes).
- The canonical `.pub` line (`keyLine`) is `"xps-mldsa65-ed25519 " + base64(blob)` (`2,704` characters).
- The reader checks that `ed25519_pk` (`bytes[1952..1984]`) is a canonical Edwards point and is not a point of small order (identical to `edwardsPoint` in `sshsig.ts`).
- Every 1,952-byte ML-DSA-65 public key encodes a distinct key.

**Composite signed input (127 bytes):**

```text
label  = "COMPSIG-MLDSA65-Ed25519-SHA512"   // 30 ASCII bytes
signed = UTF8("CompositeAlgorithmSignatures2025")  // 32 bytes
      || UTF8(label)                               // 30 bytes
      || byte(0x00)                                // 1 byte (empty application context)
      || SHA-512(data)                             // 64 bytes
```

**Inner signature field (3,400 bytes):**

```text
string  "xps-mldsa65-ed25519"              // 4 + 19 bytes
string  mldsa65_sig[3309] || ed25519_sig[64]   // 4 + 3,373 bytes (one concatenated SSH string)
```

- `signatureForm` checks exact inner string length `3,373` bytes, zero trailing bytes, and canonical Ed25519 scalar `S < L` on `signatures[3309..3373]`.
- `verifySignature` verifies the Ed25519 half over `signed` first (`Ed25519.Verify(ed25519_pk, signed, ed25519_sig)`).
- If Ed25519 passes, `verifySignature` verifies the ML-DSA-65 half over `signed` with FIPS 204 context `ctx = UTF8(label)` (`ML-DSA-65.Verify(mldsa65_pk, signed, mldsa65_sig, context = label)`).
- Both halves must pass. If the runtime lacks native ML-DSA-65 and the caller registered no fallback verifier before the first check, the reader returns `unsupported`.

### `xps-slhdsa-shake-192s` (stateless hash-based SLH-DSA-SHAKE-192s)

`xps-slhdsa-shake-192s` provides NIST Category 3 post-quantum security based strictly on SHAKE256 hashes (FIPS 205), with zero lattice assumptions.
It uses the small (`s`) parameter set rather than the fast (`f`) set because `192s` fits inside the existing `32,768`-character `MAX_SIGNATURE_TEXT` cap while `192f` exceeds `48,000` characters.

**Public-key blob (77 bytes):**

```text
string  "xps-slhdsa-shake-192s"   // 4 + 21 bytes
string  slhdsa_pk[48]             // 4 + 48 bytes (PK.seed[24] || PK.root[24])
```

- The key-material string has exact length `48` bytes, with zero trailing bytes.
- The canonical `.pub` line (`keyLine`) is `"xps-slhdsa-shake-192s " + base64(blob)` (`126` characters).

**Signing and verification input:**

- The signer runs pure FIPS 205 `SLH-DSA-SHAKE-192s` over `M = data` with explicit domain-separation context `ctx = UTF8("xps-slhdsa-shake-192s")` (`21` ASCII bytes).
- Inside FIPS 205 Section 10.2, this binds `M' = 0x00 || 0x15 || UTF8("xps-slhdsa-shake-192s") || data`.
- In Node 24 `node:crypto`, callers pass `{ key, context: Buffer.from('xps-slhdsa-shake-192s') }`.
- In `@noble/post-quantum`, callers pass `{ context: textEncoder.encode('xps-slhdsa-shake-192s') }`.

**Inner signature field (16,253 bytes):**

```text
string  "xps-slhdsa-shake-192s"   // 4 + 21 bytes
string  slhdsa_sig[16224]         // 4 + 16,224 bytes (R[24] || FORS[3528] || HT[12672])
```

- `signatureForm` checks exact inner string length `16,224` bytes and zero trailing bytes.
- `verifySignature` checks `SLH-DSA-SHAKE-192s.Verify(slhdsa_pk, data, slhdsa_sig, context = "xps-slhdsa-shake-192s")`.
- If the runtime lacks native SLH-DSA and the caller registered no fallback verifier before the first check, the reader returns `unsupported`.

### Armored size budget

All size counts below assume the 18-byte release namespace `xpscapes-release@1` and `MAX_SIGNATURE_TEXT = 32,768` characters.

| Suite ID | Public-key blob (bytes) | Inner signature field (bytes) | Outer SSHSIG blob (bytes) | Armored text (chars) | Armored at 512-byte namespace (chars) | Margin below 32,768 |
| --- | --- | --- | --- | --- | --- | --- |
| `ssh-ed25519` | `51` | `83` | `188` | `314` | `984` | `32,454` |
| `ssh-mldsa44-ed25519` | `1,371` | `2,511` | `3,936` | `5,381` | `6,051` | `27,387` |
| `xps-mldsa65-ed25519` | `2,011` | `3,400` | `5,465` | `7,451` | `8,120` | `25,317` |
| `xps-slhdsa-shake-192s` | `77` | `16,253` | `16,384` | `22,219` | `22,884` | `10,549` |

Note: for `xps-mldsa65-ed25519`, the raw signature payload alone (`3,373` bytes) encodes to `4,500` base64 characters (~4.5 KB), and the embedded `2,011`-byte SSHSIG public key brings the complete armored envelope to `7,451` characters (~7.3 KiB).

## Derived-challenge hardware attestation (`ssh-sk-attest-v01`)

Hardware attestation proves that certified hardware from a pinned vendor root generated a FIDO2 CTAP device key (`sk-ecdsa-sha2-nistp256@openssh.com` or `sk-ssh-ed25519@openssh.com`).
Only an attested hardware key reaches `custodyTier: 3`.

### Derived challenge (no stored challenge field)

Key Log `v: 2` never stores a free-form `challengeBase64` field.
Both the enrolling CLI and every offline verifier compute the exact 32-byte challenge deterministically from the key log position:

- **Inception entry (`previous === null`):**

  ```text
  preimage = UTF8("xpscapes-attest-v1") || 0x00 || UTF8("inception")   // 28 bytes
  challenge = SHA-256(preimage)                                        // 32 bytes
  ```

  Exact inception preimage hex: `78707363617065732d6174746573742d763100696e63657074696f6e`.
  Exact inception challenge SHA-256 hex: `ae79f30913f026482bb674d04049b2ee710c7419c696b06b353f56b32edd76bf`.

- **Rotation entry (`previous === <previousEntryId>`):**

  ```text
  preimage = UTF8("xpscapes-attest-v1") || 0x00 || UTF8(previousEntryId)   // 91 bytes
  challenge = SHA-256(preimage)                                            // 32 bytes
  ```

  `previousEntryId` must match `/^keylog1:[0-9a-f]{64}$/`.
  `attestationChallengeBytes` rejects empty strings, the literal string `"inception"`, non-canonical hex, and embedded NUL bytes so a rotation challenge can never collide with an inception challenge.

The derived challenge binds an attestation to a position in the key log, not to a fresh per-user nonce: all inception entries share one challenge value, and sibling rotations share the challenge derived from their common `previous`.
Fresh proof of control comes from the new device's own signature over the key log entry together with the byte-exact `COSE_Key` public-key match.

During enrollment, the CLI writes the 32-byte `challenge` to a temporary file and invokes OpenSSH with `-O application=ssh:xpscapes -O challenge=<file> -O write-attestation=<path>`.
OpenSSH discards random enrollment challenges unless the caller passes `-O challenge=<file>`.

### Key Log `v: 2` `attestations` field

A Key Log `v: 2` entry may include an optional `attestations` array only when the entry adds at least one `attestedCapable` hardware device key.
An empty array `[]` is invalid; omit the field when the entry has no attestation.

Rules for `attestations`:

1. Items are sorted strictly ascending by `key` (UTF-8 byte order), with no duplicate `key`.
2. Every `key` is a canonical `.pub` line (`keyLine`) of an `attestedCapable` suite (`sk-ecdsa-sha2-nistp256@openssh.com` or `sk-ssh-ed25519@openssh.com`).
3. Every `key` is an added device of that entry (in `devices` for inception; in `devices` and absent from `before.devices` for a rotation).
4. Each item has no stored challenge field and contains only these fields:

| Field | Required | Rule |
| --- | --- | --- |
| `key` | Yes | Canonical `.pub` line matching an added `attestedCapable` device. |
| `format` | Yes | Exact literal `"ssh-sk-attest-v01"`. |
| `blobBase64` | Yes | Strict RFC 4648 base64 of the `ssh-sk-attest-v01` blob. Decoded length is at most `8,192` bytes. |
| `intermediatesBase64` | No | Omit when empty. When present, 1 to 2 strict RFC 4648 base64 DER X.509 intermediate certificates, each at most `4,096` bytes decoded. |

### `ssh-sk-attest-v01` wire layout

The decoded `blobBase64` follows OpenSSH `PROTOCOL.u2f` strictly with zero trailing bytes:

```text
string  "ssh-sk-attest-v01"   // exact magic string
string  attestationCert       // DER-encoded X.509 leaf certificate
string  enrollmentSignature   // signature made by attestationCert private key
string  authenticatorData     // CBOR-encoded byte string (major type 2) wrapping raw authData
uint32  reservedFlags         // must equal 0
string  reserved              // must be empty (0 bytes)
```

### Offline verification pipeline

Every verifier executes these steps locally with zero network access:

1. **Enforce bounds:** reject any blob above `8,192` bytes, more than `2` intermediates, or any intermediate above `4,096` bytes.
2. **Decode `ssh-sk-attest-v01`:** verify magic `"ssh-sk-attest-v01"`, `reservedFlags === 0`, `reserved.length === 0`, and zero trailing bytes.
3. **Verify X.509 DER chain offline:** parse `attestationCert` and optional `intermediatesBase64` with a strict ASN.1 DER parser and verify cryptographic signatures up to a pinned hardware vendor root in `DEFAULT_ATTESTATION_ROOTS` (Yubico, Nitrokey, SoloKeys, Feitian, Google Titan).
   - Check `BasicConstraints` (`CA = true` on roots and intermediates, `CA = false` on the leaf) and `KeyUsage` (`keyCertSign` on CA certificates).
   - **Do not check wall-clock `notAfter`:** archival key logs must verify deterministically ten years after enrollment.
   - If the chain is syntactically valid and internally consistent but chains to an unrecognized root CA, classify the device as unverified against the local root set (`cannot-verify` when `requireAttested: true` requires that device).
4. **Unwrap and check `authenticatorData`:**
   - Strictly decode the single definite-length canonical CBOR byte string (`major type 2`, shortest length encoding, zero trailing bytes) to obtain `rawAuthData`.
   - Verify `rawAuthData[0..32]` equals `SHA-256("ssh:xpscapes")` byte for byte (`rpIdHash`).
   - Read flags byte `rawAuthData[32]`: require both `AT` (`0x40`, attested credential data present) and `UP` (`0x01`, user present).
   - Read 4-byte `signCount` (`rawAuthData[33..37]`), 16-byte `AAGUID` (`rawAuthData[37..53]`), 2-byte big-endian `credIdLen` (`rawAuthData[53..55]`), and `credId` (`rawAuthData[55..55 + credIdLen]`).
   - Reject the all-zero `AAGUID` (`00000000-0000-0000-0000-000000000000`) and any known software or virtual authenticator `AAGUID`.
   - Under strict root policy, reject YubiKey certificates whose firmware OID identifies pre-5.7 firmware affected by EUCLEAK.
   - Parse the trailing canonical CBOR `COSE_Key` starting at `55 + credIdLen` with zero trailing bytes and verify byte-exact equality with `readPublicKey(item.key).key`:
     - For `sk-ecdsa-sha2-nistp256@openssh.com`: `kty = 2 (EC2)`, `alg = -7 (ES256)`, `crv = 1 (P-256)`, `x` (32 bytes), `y` (32 bytes), matching `0x04 || x || y`.
     - For `sk-ssh-ed25519@openssh.com`: `kty = 1 (OKP)`, `alg = -8 (EdDSA)`, `crv = 6 (Ed25519)`, `x` (32 bytes), matching the 32-byte Ed25519 public key.
5. **Verify `enrollmentSignature` with the leaf certificate public key:**
   - Recompute `challenge = SHA-256(attestationChallengeBytes(entry.previous))`.
   - Compute `clientDataHash` exactly as OpenSSH `ssh-keygen -O challenge=<file>` passes it to `libfido2` (verified against OpenSSH `10.6p2` `sk-usbhid.c` and a real hardware key enrollment vector before activating the verifier; `fido_cred_set_clientdata` hashes the 32-byte challenge file once more with SHA-256, whereas `fido_cred_set_clientdata_hash` uses the 32 bytes directly).
   - For FIDO2 CTAP2 (`packed`): verify `enrollmentSignature` over `rawAuthData || clientDataHash`.
   - For CTAP1 / U2F (`fido-u2f`, P-256 only): verify `enrollmentSignature` over `0x00 || rpIdHash[32] || clientDataHash[32] || credId || 0x04 || x[32] || y[32]`.
6. **Propagate state and enforce `requireAttested: true`:**
   - `verifyLog` records each verified device in `LogState.attestedDevices`.
   - A device keeps its attested status across later entries that keep the same `keyLine`. Once an entry removes a device key, the key log rules forbid adding that key again.
   - When `policy.requireAttested === true`, every approving owner must provide at least one valid signature from a device with `custodyTier === 3` (`attested === true`).
   - `requiredSuites` and `head.entry.suites` govern co-signing post-quantum software suites (`ssh-mldsa44-ed25519`, `xps-mldsa65-ed25519`, and `xps-slhdsa-shake-192s`). Those suites do not require hardware attestation.

## Whole-history `forbidGuardians` and narrow WebAuthn passkeys

### Whole-history `forbidGuardians` enforcement

In `OwnerPolicy`, an absent `forbidGuardians` field means `true` (the policy forbids guardians).
Setting `forbidGuardians: false` is an explicit opt-in for consumer projects.
`policyStep` enforces a one-way floor: once a policy forbids guardians, no later rotation can set `forbidGuardians: false`.

When `policy.forbidGuardians !== false`, every verifier enforces a whole-history ban on each owner's key log:

1. Scan every entry `0` through `head` in the owner's verified key log.
2. Reject the owner if any entry sets `entry.guardians !== undefined` or has `entry.kind === "guardian-rotation"`.
3. Removing `guardians` in a later entry does not clear prior guardian history.

This ban applies uniformly across `verifyRelease`, `checkRotation` (both new-owner joins and prior-owner approvals), CLI `propose` and `sign`, and all root, `software:*`, and `registry:*` scopes.

### Narrow WebAuthn passkeys (`webauthn-sk-ecdsa-sha2-nistp256@openssh.com`)

WebAuthn passkeys use a separate suite identifier (`webauthn-sk-ecdsa-sha2-nistp256@openssh.com`) with `custodyTier: 1` so no verifier can confuse a browser-mediated passkey with a FIDO2 CTAP hardware key (`custodyTier: 2` or `3`).

**Public-key blob:**

```text
string  "webauthn-sk-ecdsa-sha2-nistp256@openssh.com"
string  "nistp256"
string  Q[65]          // uncompressed P-256 point (0x04 || x[32] || y[32]), on curve
string  rpId           // relying party identifier, such as "localhost"
```

**Inner signature field:**

```text
string  "webauthn-sk-ecdsa-sha2-nistp256@openssh.com"
string  ecdsa_sig      // string(mpint r) || string(mpint s), minimal positive, low-S
byte    flags          // authenticator flags (both UP 0x01 and UV 0x04 required)
uint32  counter        // authenticator signature counter
string  origin         // exact HTTP origin (at most 256 bytes)
string  clientDataJSON // exact WebAuthn clientDataJSON UTF-8 bytes (at most 1,024 bytes)
string  extensions     // CBOR extension bytes (at most 256 bytes; empty when unused)
```

**Strict verification and isolation rules:**

1. **Default-closed RP allow-list:** `allowedWebAuthnRpIds` defaults to `[]`. Every verifier rejects passkeys unless the caller opts in with an explicit RP ID list.
2. **Localhost companion binding:** the local companion vault keeps its TCP listener bound to `127.0.0.1` and opens `http://localhost:<port>` with `rpId = "localhost"`.
3. **Strict `clientDataJSON` and signature check:**
   - Parse `clientDataJSON` as strict UTF-8 RFC 8259 JSON with bounded nesting depth (at most 8) and zero duplicate object keys at any depth (rejecting duplicate members such as trailing `"challenge"`, `"type"`, or `"origin"` keys, including Unicode-escaped duplicates).
   - Require `challenge === base64urlNoPad(data)`, where `data` is the raw SSHSIG signed-data preamble (matching OpenSSH `ssh-keygen -Y verify`).
   - Require `clientDataJSON` to start with the exact literal prefix `{"type":"webauthn.get","challenge":"<challenge>","origin":"<origin>"` followed immediately by `}` or `,` (matching W3C WebAuthn serialized member order and OpenSSH prefix rules, with zero whitespace inside the prefix).
   - Require `type === "webauthn.get"`, `origin` equal to the `origin` field and exact-host consistent with `rpId` (`http:` or `https:` for `localhost`, `https:` only for all other RP IDs, no subdomains, credentials, paths, queries, fragments, or default ports), and `crossOrigin` absent or strictly `false`.
   - Require both `UP` (`0x01`) and `UV` (`0x04`) in `flags`, require `AT` (`0x40`) clear, and require `ED` (`0x80`) set if and only if `extensions` is non-empty.
   - Require canonical minimal-positive low-S P-256 integers (`1 <= r < n`, `1 <= s <= (n - 1) / 2`).
   - Verify the P-256 signature over `SHA-256(rpId) || flags || uint32(counter) || extensions || SHA-256(clientDataJSON)`.
4. **Zero elevated privileges:** a passkey has `allowsRecovery: false`, `allowsRootOrRoleScope: false`, `allowsPolicyRotation: false`, `allowsAnchors: false`, and `allowsAgent: false`.
   - Verifiers reject passkeys on key-log rotations, anchors, `requireAttested: true` policies, `requireHardware: true` nodes, root or role scopes (`software:*`, `registry:*`), operator records, venue records, hosting grants, and any key log that also holds a `custodyTier >= 2` hardware key.
5. **Readers before writers:** TypeScript, Rust, website, and node readers must ship and pass conformance tests before any UI enrolls passkeys.

## Conformance test vectors

[`packages/protocol/test-vectors/suites-v1.json`](../../../packages/protocol/test-vectors/suites-v1.json) fixes the shared conformance cases for every implementation:

1. `suites`: the exact 7 `SuiteInfo` records in canonical order.
2. `parseCases`: bare suite IDs, OpenSSH `.pub` lines, and strict refusal inputs (empty, leading whitespace, bare trailing whitespace, multi-line smuggling, BOM, legacy OpenSSH 10.5 hybrid name, unknown `sk-*`, and prototype keys).
3. `strengthCases`: `suiteStrength` with `attested` omitted, `false`, and `true` across all 7 suites and unknown inputs.
4. `custodyCases`: `headHasHardwareDevice`, `hasHardwareSuite`, `hasPostQuantumSuite`, and `meetsHumanCustody` across hardware, software, PQ, passkey, empty, and unknown device sets.
5. `attestationChallengeCases`: exact preimage hex and SHA-256 hex for inception and `keylog1:` rotations, plus invalid ID rejections.
