# Signature suites, post-quantum wire forms, and hardware attestation

This page is the protocol contract for signature suites, post-quantum wire forms, hardware attestation, social guardian recovery (`guardian-rotation`), guardian bans, and WebAuthn passkeys.
Every reader and writer in TypeScript, Rust, the creator CLI, the companion app, the node, and the website will follow these exact rules across the staged rollout.
At the registry landing, `@xpscapes/protocol/suites` and `people/_domain/records.ts` implement the registry in TypeScript while the remaining CLI, site, node, vault, and Rust consumers migrate in the follow-up landings, and the three `reserved` suites stay rejected by verifiers until reader rollout completes.

The code and test vectors are the reference:

- [`suites.ts`](../../../packages/protocol/src/modules/identity/_domain/suites.ts) (`@xpscapes/protocol/suites`): the immutable `SUITE_REGISTRY`, `suiteTypeOf`, `suiteInfo`, `suiteStrength`, custody helpers, and `attestationChallengeBytes`.
- [`sshsig.ts`](../../../packages/protocol/src/modules/identity/_domain/sshsig.ts) (`@xpscapes/protocol/sshsig`): the one-form SSHSIG armor, public-key blob reader, and signature verifier.
- [`attestation.ts`](../../../packages/protocol/src/modules/identity/_domain/attestation.ts) (`@xpscapes/protocol/attestation`): the offline `ssh-sk-attest-v01` verifier, X.509 DER chain checker, and `DEFAULT_ATTESTATION_ROOTS`.
- [`attestation-roots.ts`](../../../packages/protocol/src/modules/identity/_domain/attestation-roots.ts): the 10 active self-signed X.509 v3 vendor roots in `VENDOR_ATTESTATION_ROOTS` and their metadata.
- [`keylog.ts`](../../../packages/protocol/src/modules/identity/_domain/keylog.ts) (`@xpscapes/protocol/keylog`): Key Log `v: 2` entry rules, `guardian-rotation`, `localGuardianReader`, `MAX_SIGNATURE_TEXT`, `verifyAttestation` hook handling, and device separation.
- [`policy.ts`](../../../packages/protocol/src/modules/release/_domain/policy.ts) (`@xpscapes/protocol/policy`): `requireAttested`, `forbidGuardians`, and one-way policy floors.
- [`suites-v1.json`](../../../packages/protocol/test-vectors/suites-v1.json): cross-language conformance vectors for signature suites and attestation challenges.
- [`guardian-rotation-v1.json`](../../../packages/protocol/test-vectors/guardian-rotation-v1.json): 49 cross-language conformance vectors for `guardian-rotation` and guardian fork freezes.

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
3. **Verify X.509 DER chain offline:** parse `attestationCert` and optional `intermediatesBase64` with a strict ASN.1 DER parser and verify cryptographic signatures up to a pinned hardware vendor root passed in `VerifyAttestationOptions.roots` (for example `VENDOR_ATTESTATION_ROOTS`; `DEFAULT_ATTESTATION_ROOTS` stays empty `[]` for explicit opt-in).
   - Supported X.509 algorithms are ECDSA P-256 (`secp256r1`) with SHA-256, ECDSA P-384 (`secp384r1`) with SHA-384, and RSASSA-PKCS1-v1_5 with SHA-256 or SHA-384.
   - Check `BasicConstraints` (`CA = true` on roots and intermediates, `CA = false` on the leaf), `KeyUsage` (`keyCertSign` on CA certificates), and `pathLenConstraint`.
   - **Do not check wall-clock `notAfter`:** archival key logs must verify deterministically ten years after enrollment.
   - **Unsupported curves or signature algorithms return `cannot-verify`, never `invalid`:** when a syntactically valid DER X.509 certificate in the leaf, intermediate, or root list uses an unsupported curve or signature algorithm (such as `secp521r1` or `ecdsa-with-SHA512`), `verifyCertificateChain` and `verifySkAttestation` return `{ status: "cannot-verify", algorithm, reason }`. Valid future or vendor certificates are never reported as malformed or forged.
   - If the chain is syntactically valid and internally consistent with supported algorithms, but chains to an unrecognized root CA, `verifySkAttestation` returns `{ status: "unrecognized-root", aaguid }`.
4. **Unwrap and check `authenticatorData`:**
   - Strictly decode the single definite-length canonical CBOR byte string (`major type 2`, shortest length encoding, zero trailing bytes) to obtain `rawAuthData`.
   - Verify `rawAuthData[0..32]` equals `SHA-256("ssh:xpscapes")` byte for byte (`rpIdHash`).
   - Read flags byte `rawAuthData[32]`: require both `AT` (`0x40`, attested credential data present) and `UP` (`0x01`, user present).
   - Read 4-byte `signCount` (`rawAuthData[33..37]`), 16-byte `AAGUID` (`rawAuthData[37..53]`), 2-byte big-endian `credIdLen` (`rawAuthData[53..55]`), and `credId` (`rawAuthData[55..55 + credIdLen]`).
   - Reject the all-zero `AAGUID` (`00000000-0000-0000-0000-000000000000`) and any known software or virtual authenticator `AAGUID`.
   - Under strict root policy, reject YubiKey certificates whose firmware OID identifies pre-5.7 firmware affected by EUCLEAK.
   - Parse the canonical CBOR `COSE_Key` starting at `55 + credIdLen` and verify byte-exact equality with `readPublicKey(item.key).key`:
     - For `sk-ecdsa-sha2-nistp256@openssh.com`: `kty = 2 (EC2)`, `alg = -7 (ES256)`, `crv = 1 (P-256)`, `x` (32 bytes), `y` (32 bytes), matching `0x04 || x || y`.
     - For `sk-ssh-ed25519@openssh.com`: `kty = 1 (OKP)`, `alg = -8 (EdDSA)`, `crv = 6 (Ed25519)`, `x` (32 bytes), matching the 32-byte Ed25519 public key.
   - If the `ED` (`0x80`, extension data) flag is clear, require zero trailing bytes after `COSE_Key`. If `ED` is set (as OpenSSH `10.6p2` emits for `verify-required` CTAP2 extensions such as `credProtect` / `hmac-secret`), require a non-empty canonical RFC 8949 CBOR map (`1..256` bytes, non-empty UTF-8 text keys in deterministic order, zero trailing bytes) and reject CTAP1 `fido-u2f` fallback so all extension bytes remain signed under `packed`.
5. **Verify `enrollmentSignature` with the leaf certificate public key:**
   - Recompute `challenge = SHA-256(attestationChallengeBytes(entry.previous))`.
   - Compute `clientDataHash = SHA-256(challenge)` (`OPENSSH_CLIENT_DATA_HASH_MODE = "sha256"`). Empirically locked on OpenSSH `10.6p2` + real YubiKey 5C NFC (`AAGUID a25342c0-3cdc-4414-8e46-f4807fca511c`, `packed` format, verified against `Yubico U2F Root CA Serial 457200631`): OpenSSH passes the 32-byte challenge file through `fido_cred_set_clientdata`, which hashes it once more with SHA-256.
   - For FIDO2 CTAP2 (`packed`): verify `enrollmentSignature` over `rawAuthData || clientDataHash`.
   - For CTAP1 / U2F (`fido-u2f`, P-256 only, `ED` clear): verify `enrollmentSignature` over `0x00 || rpIdHash[32] || clientDataHash[32] || credId || 0x04 || x[32] || y[32]`.
6. **Propagate state and enforce `requireAttested: true`:**
   - `verifyLog` accepts an optional `verifyAttestation(item, { previous, seq })` hook that returns `"valid"`, `"invalid"`, `"unrecognized-root"`, or `"cannot-verify"`.
   - If an entry contains `attestations` and the caller omits `verifyAttestation`, `verifyLog` fails closed and returns `{ status: "cannot-verify", at, reason }`.
   - When `verifyAttestation` returns `"invalid"`, `verifyLog` rejects the entry as `invalid`.
   - When `verifyAttestation` returns `"valid"`, `verifyLog` records the device key in `LogState.attestedDevices`.
   - When `verifyAttestation` returns `"unrecognized-root"` or `"cannot-verify"`, `verifyLog` records the device key in `LogState.unrecognizedAttestations` instead of `attestedDevices`. The log stays valid, and the device remains at `custodyTier: 2` rather than upgrading to `custodyTier: 3`.
   - A device keeps its attested status across later entries that keep the same `keyLine`. Once an entry removes a device key, the key log rules forbid adding that key again.
   - When `policy.requireAttested === true`, every approving owner must provide at least one valid signature from a device with `custodyTier === 3` (`attested === true`).
   - `requiredSuites` and `head.entry.suites` govern co-signing post-quantum software suites (`ssh-mldsa44-ed25519`, `xps-mldsa65-ed25519`, and `xps-slhdsa-shake-192s`). Those suites do not require hardware attestation.

### Pinned vendor attestation roots (`VENDOR_ATTESTATION_ROOTS`)

`DEFAULT_ATTESTATION_ROOTS` in [`attestation.ts`](../../../packages/protocol/src/modules/identity/_domain/attestation.ts) stays empty (`[]`) so verifiers stay opt-in and backward-compatible.
Callers that verify hardware attestation against real vendor roots pass `VENDOR_ATTESTATION_ROOTS` from [`attestation-roots.ts`](../../../packages/protocol/src/modules/identity/_domain/attestation-roots.ts) in `VerifyAttestationOptions.roots`.

`VENDOR_ATTESTATION_ROOTS` pins **10 active, self-signed X.509 v3 root CA certificates** (Yubico: 3, Feitian: 6, Google Titan: 1):

| Vendor | Root CA name | Certificate SHA-256 | Validity window (UTC) |
| --- | --- | --- | --- |
| Yubico | `Yubico U2F Root CA Serial 457200631` | `0fa1386f80eb8713263ae5c1d84deb455bdf08aea50ab05503cefee82b092d42` | `2014-08-01` to `2050-09-04` |
| Yubico | `Yubico FIDO Root CA Serial 450203556` | `35f1a54b353bfb711e6d42adbeb76c0e9dead095018e6a94783ba2192fd6faad` | `2024-05-01` to `2060-04-30` |
| Yubico | `Yubico Attestation Root 1` | `62760c6a6ef91679f454c8902b80fd009825b3f25da90f1fbace2ec6586cd5a8` | `2024-12-01` to `9999-12-31` |
| Feitian | `FT FIDO 0200` | `2c86cb00e189ca0431d33867bbb145cc3abbd4900508e3e26e92e35f2e22877a` | `2016-05-01` to `2050-05-01` |
| Feitian | `Feitian FIDO Root CA (US, 2018)` | `492bfc9bb0c655f695a9447b445ec4703cd92d63fd910b5043ba3b0a3964506d` | `2018-04-01` to `2048-03-31` |
| Feitian | `Feitian FIDO Root CA (CN, 2018)` | `925f79f4350ac09645dc71adc611badc248e837625246f11558edb3d5ee615f6` | `2018-04-01` to `2048-03-31` |
| Feitian | `Feitian FIDO Root CA (US, 2022)` | `d6358e8e4547793345fd98c4d1f768183cc847499506ebd736634beff4793ca2` | `2022-06-08` to `2052-06-07` |
| Feitian | `Feitian FIDO Root CA (CN, 2022)` | `2b7f7417734ad972791ac23a53c596ff67d98c02d391c09ff1c128f097d9f8cc` | `2022-06-08` to `2052-06-07` |
| Feitian | `Feitian FIDO EA Root (US, 2023)` | `cc7dd421c2c559c30279bd9b56a90fb644377d370cfdeb6f9cd488466e4425b9` | `2023-01-01` to `2052-12-31` |
| Google Titan | `Google Titan Security Key Root` | `198493807e92540a44a9e1cc9cb0634e27ac68eb37a442da8af9cf60f99e70a6` | `2021-12-01` to `2121-12-02` |

**Provenance and offline JWS verification:**

- All 10 root certificates come from FIDO Alliance Metadata Service v3 (MDS3 `no`: `312`, `nextUpdate`: `2027-01-01`, 561 entries).
- The MDS3 JWS (`RS256`) was verified offline through the `x5c` chain `CN=mds.fidoalliance.org` -> `CN=GlobalSign GCC R46 EV TLS CA 2025` -> official self-signed `CN=GlobalSign Root R46` (SHA-256 `4fa3126d8d3a11d1c4855a4f807cbad6cf919d3a5a88b03bea2c6372d93c40c9`, valid `2019-03-20` to `2046-03-20`; `x5c[2]` is the R3 cross-sign with the same SubjectPublicKeyInfo).
- The three active Yubico FIDO/U2F roots were also cross-checked byte-for-byte against the Yubico PKI root bundle (`yubico-ca-certs.txt`).

**Explicit exclusions:**

- **Nitrokey `CN=FIDO CA 4` (`a7b409e665fd918d...`):** non-self-signed intermediate certificate issued by `C=DE, O=Nitrokey GmbH, CN=Root 3`, which is absent from MDS3 v312.
- **Feitian 2025 P-521 roots (`1d0e48061d16ad77...`, `3b0e51e8199d3d4a...`):** use `secp521r1` (`1.3.132.0.35`) and `ecdsa-with-SHA512` (`1.2.840.10045.4.3.4`). The verifier reports these as `cannot-verify` rather than `invalid`.
- **SoloKeys Root CA (`215f6d7bfc47c8bfabaec0a21c9954aa3b3e4912b0c128d12c56d41841891ee9`, valid `2018-11-11` to `2068-10-29`):** X.509 v1 certificate without `BasicConstraints` or `KeyUsage` extensions. It stays excluded until TypeScript and Rust agree on identical RFC 5280 v1 trust-anchor handling.
- **Expired and non-FIDO Yubico CAs:** expired Yubico Preview CAs (`2020-2021`, `2023-2024`) and Yubico PIV / OpenPGP attestation CAs are excluded.

## Social guardian recovery (`guardian-rotation`)

Social guardian recovery lets a threshold of trusted contacts replace every device and rotation key in a person's key log when the person loses their own keys.
Because guardians hold full takeover power over an account that opts in, tools that configure guardians must display `GUARDIAN_CONSENT_WARNING`:

> "Guardians who agree can replace every key in your identity at once. The only defense is your own recovery key used in time, which freezes the account on a fork."

### Roster bounds and `next: []`

Any Key Log `v: 2` entry may include an optional `guardians` object with two exact fields:

- `members`: `2` to `16` (`MAX_ENTRY_GUARDIANS`) distinct `keylog1:<64 hex>` IDs sorted strictly ascending by UTF-8 bytes (`compareUtf8`).
- `threshold`: a safe integer with `2 <= threshold <= members.length`.

Additional entry rules:

1. **No self-guardianship:** after inception (`seq > 0`), `guardians.members` must not contain the person's own key log ID (`entries[0].id`).
2. **`next: []` only with `guardians`:** an entry may set `next: []` only when `guardians` is present on that same entry. Otherwise `next` must contain `1` to `16` SHA-384 commitments. When `next` is empty, `nextThreshold` and `nextRequiredSuites` must be omitted.

### Pinned guardian signers (`guardianSigners`) and namespace separation

A `guardian-rotation` entry (`seq > 0`, `previous === before.id`) replaces keys using the guardian set declared in the entry immediately before it (`before.entry.guardians`):

1. **Kind-scoped fields:** a `guardian-rotation` entry must include `guardianSigners`, must omit `reveals`, and must omit `anchors`.
2. **Pinned head references:** `guardianSigners` holds `2` to `16` `{ person, keylog }` objects sorted strictly ascending by `person`, with count at least `before.entry.guardians.threshold`. Every `person` must appear in `before.entry.guardians.members`, and `keylog` pins the exact `keylog1:<64 hex>` entry ID in that guardian's verified key log at signing time.
3. **Separate signing namespaces:**
   - Guardians sign the raw `csexp1` entry bytes under `GUARDIAN_RECOVERY_NAMESPACE` (`xpscapes-guardian-recover@1`) with `application = "ssh:xpscapes"` and human flags (`UP` and `UV`).
   - Each added device key proves possession under `KEYLOG_NAMESPACE` (`xpscapes-keylog@1`) with `UP` and `UV`.
4. **Pre-decode and exact signature bounds:** one entry holds at most `MAX_ENTRY_SIGNATURES` (`112`) signatures and at most `MAX_ENTRY_SIGNATURE_TEXT_TOTAL` (`1,048,576` characters) in total, with no duplicate signature texts. The exact required signature count is `added.length` plus the sum of required guardian signatures across all pinned guardian heads.
5. **Missing guardian logs fail closed:** callers pass pre-verified guardian logs in `VerifyLogOptions.guardianLogs`. If a guardian's log is absent or does not contain the pinned `signer.keylog` entry, `verifyLog` returns `{ status: "cannot-verify", at, reason, missingGuardians }`. Filing a guardian log under the wrong person ID throws a caller error.

### Full-suite requirement, hardware floor, eligibility, and shared keys

For each `{ person, keylog }` in `guardianSigners`, `verifyLog` checks the guardian's pinned `head` entry:

1. **Full suite coverage:** the guardian must provide a valid `xpscapes-guardian-recover@1` signature for every suite in `head.suites`. An unknown suite returns `cannot-verify`; a suite with `allowsRecovery: false` (such as a WebAuthn passkey) makes the entry `invalid`.
2. **Hardware floor:** if the guardian's pinned `head.devices` includes any FIDO2 hardware key (`isHardwareSuite`), the guardian must provide at least one valid hardware-key signature. If `head.suites` does not already include a hardware suite, this adds one extra required signature slot for that guardian.
3. **Hold-vs-sign eligibility:** a device key on the guardian's pinned head is eligible to sign only when its suite has `allowsRecovery: true` and the key is not currently a device, was never a device, and never rotated the recovering person's log. Holding an ineligible key (such as a passkey or a key shared with the recovering person) on the guardian's head does not invalidate the recovery; that key simply cannot fill a signature slot.
4. **Zero-credit shared keys:** one device key belongs to one person. If the same device key produces a valid signature matching two or more guardians in the same `guardian-rotation`, that key receives zero credit for every guardian, and the entry fails as `invalid`.

### `mergeLogs` fork-freeze exit limit

When `mergeLogs` finds two conflicting key-log copies at entry `at`, and any conflicting copy at entry `at` has `entry.kind === "guardian-rotation"` or sets `entry.guardians`, the reader freezes the key log on that fork (`Key log frozen for ...`).
The reader keeps only its locally pinned copy (or the verified common prefix `0..at-1` when newer offered copies split, or no copy when untrusted copies split).
A frozen key log has no in-log unfreeze operation. To recover from a freeze, the owner must create a new key log and move the owners' policy to the new key log.

### Opt-in `localGuardianReader`

`localGuardianReader(lookup)` in [`keylog.ts`](../../../packages/protocol/src/modules/identity/_domain/keylog.ts) wraps `verifyLog` for local stores that want automatic guardian resolution without network I/O:

1. **Raw signed entries only:** `lookup(person)` returns local `readonly Signed[] | undefined`, never pre-trusted `LogState`, URLs, or remote fetches.
2. **Depth-one verification:** the reader verifies each needed guardian log with plain `verifyLog` from inception through the last pinned entry needed by the subject log (falling back to an earlier valid pin if the guardian's local copy fails after that pin). It never looks up guardians of guardians recursively.
3. **32-source local budget:** one reader instance caches and verifies at most `32` distinct guardian logs across related copies. If a log requires more than `32` guardian sources, the reader returns the initial `cannot-verify` result with `missingGuardians`. This budget bounds local work and is not a protocol limit.
4. **Plain trust-bundle reader (`packages/scape-core`):** in [`proof-trust.ts`](../../../packages/scape-core/src/modules/package/_domain/proof-trust.ts) and [`proof.ts`](../../../packages/scape-core/src/modules/package/_domain/proof.ts), `readLocalTrust` enables `localGuardianReader` only for plain, rootless (`root === null`) trust bundles whose policy explicitly sets `forbidGuardians: false`. It reads only the signed histories already bundled in the original `trust.logs` (depth-one, zero network). Offered logs in `mergeTrust` and `readTrust` cannot bootstrap their own guardian evidence during a merge, and publishers do not automatically assemble guardian histories into every trust file.

## Whole-history `forbidGuardians` and narrow WebAuthn passkeys

### Whole-history `forbidGuardians` enforcement

In `OwnerPolicy`, an absent `forbidGuardians` field means `true` (the policy forbids guardians).
Setting `forbidGuardians: false` is an explicit opt-in for consumer projects.
`policyStep` enforces a one-way floor: once a policy forbids guardians, no later rotation can set `forbidGuardians: false`.

When `policy.forbidGuardians !== false`, every verifier enforces a whole-history ban on each owner's key log:

1. Scan every entry `0` through `head` in the owner's verified key log (`hasGuardianHistory(state)` checks both `state.everHadGuardians === true` and every entry `0..head`, so a caller-built `LogState` cannot hide guardian history by omitting the flag).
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

[`packages/protocol/test-vectors/suites-v1.json`](../../../packages/protocol/test-vectors/suites-v1.json) fixes the shared conformance cases for signature suites and attestation challenges:

1. `suites`: the exact 7 `SuiteInfo` records in canonical order.
2. `parseCases`: bare suite IDs, OpenSSH `.pub` lines, and strict refusal inputs (empty, leading whitespace, bare trailing whitespace, multi-line smuggling, BOM, legacy OpenSSH 10.5 hybrid name, unknown `sk-*`, and prototype keys).
3. `strengthCases`: `suiteStrength` with `attested` omitted, `false`, and `true` across all 7 suites and unknown inputs.
4. `custodyCases`: `headHasHardwareDevice`, `hasHardwareSuite`, `hasPostQuantumSuite`, and `meetsHumanCustody` across hardware, software, PQ, passkey, empty, and unknown device sets.
5. `attestationChallengeCases`: exact preimage hex and SHA-256 hex for inception and `keylog1:` rotations, plus invalid ID rejections.

[`packages/protocol/test-vectors/guardian-rotation-v1.json`](../../../packages/protocol/test-vectors/guardian-rotation-v1.json) fixes **49 shared conformance cases** (`10` `valid`, `32` `invalid`, `4` `cannot-verify`, and `3` `merge` cases) covering `xpscapes-guardian-recover@1`, roster bounds (`members: 2..16`, `threshold: 2..members.length`), pinned `{ person, keylog }` heads, full-suite and hardware-floor enforcement, hold-vs-sign eligibility, zero-credit shared keys, `next: []`, `missingGuardians`, unsupported suites, and `mergeLogs` guardian fork freezes.
