/**
 * Pinned active, self-signed hardware vendor attestation root CA certificates.
 *
 * Sources:
 * - Yubico PKI (`yubico-ca-certs.txt`, updated 2025-02-03; FIDO/U2F roots only, cross-checked byte-for-byte with FIDO MDS3 v312).
 * - FIDO Alliance Metadata Service v3 (MDS3 no. 312, nextUpdate 2027-01-01).
 *
 * Intentionally excluded:
 * - Expired Yubico Preview CAs (2020-2021, 2023-2024).
 * - Yubico PIV and OpenPGP attestation CAs (not FIDO2/U2F).
 * - Nitrokey `CN=FIDO CA 4` (`sha256: a7b409e665fd918d...`): non-self-signed intermediate issued by
 *   `C=DE, O=Nitrokey GmbH, CN=Root 3`, which is not present in MDS3 v312.
 * - Feitian 2025 P-521 roots (`1d0e48061d16ad77...`, `3b0e51e8199d3d4a...`): use secp521r1 (`1.3.132.0.35`),
 *   which `parseX509Certificate` does not currently support.
 *
 * Note on SoloKeys Root CA (`215f6d7bfc47c8bf...`): X.509 v1 certificate with no BasicConstraints or KeyUsage
 * extensions. It parses cleanly with `parseX509Certificate`, though `verifyCertificateChain` currently requires
 * `BasicConstraints CA=true` and `KeyUsage keyCertSign` on matched roots.
 *
 * Zero external dependencies, zero network access, zero wall-clock checks.
 */

import type { AttestationRoot } from './attestation.ts'

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export type PinnedAttestationRootMetadata = {
  readonly name: string
  readonly sha256: string
  readonly notBefore: string
  readonly notAfter: string
}

export const VENDOR_ATTESTATION_ROOT_METADATA: readonly PinnedAttestationRootMetadata[] = Object.freeze([
  Object.freeze({
    name: 'Yubico U2F Root CA Serial 457200631',
    sha256: '0fa1386f80eb8713263ae5c1d84deb455bdf08aea50ab05503cefee82b092d42',
    notBefore: '2014-08-01T00:00:00Z',
    notAfter: '2050-09-04T00:00:00Z',
  }),
  Object.freeze({
    name: 'Yubico FIDO Root CA Serial 450203556',
    sha256: '35f1a54b353bfb711e6d42adbeb76c0e9dead095018e6a94783ba2192fd6faad',
    notBefore: '2024-05-01T00:00:00Z',
    notAfter: '2060-04-30T00:00:00Z',
  }),
  Object.freeze({
    name: 'Yubico Attestation Root 1',
    sha256: '62760c6a6ef91679f454c8902b80fd009825b3f25da90f1fbace2ec6586cd5a8',
    notBefore: '2024-12-01T00:00:00Z',
    notAfter: '9999-12-31T23:59:59Z',
  }),
  Object.freeze({
    name: 'FT FIDO 0200',
    sha256: '2c86cb00e189ca0431d33867bbb145cc3abbd4900508e3e26e92e35f2e22877a',
    notBefore: '2016-05-01T00:00:00Z',
    notAfter: '2050-05-01T00:00:00Z',
  }),
  Object.freeze({
    name: 'Feitian FIDO Root CA (US, 2018)',
    sha256: '492bfc9bb0c655f695a9447b445ec4703cd92d63fd910b5043ba3b0a3964506d',
    notBefore: '2018-04-01T00:00:00Z',
    notAfter: '2048-03-31T23:59:59Z',
  }),
  Object.freeze({
    name: 'Feitian FIDO Root CA (CN, 2018)',
    sha256: '925f79f4350ac09645dc71adc611badc248e837625246f11558edb3d5ee615f6',
    notBefore: '2018-04-01T00:00:00Z',
    notAfter: '2048-03-31T23:59:59Z',
  }),
  Object.freeze({
    name: 'Feitian FIDO Root CA (US, 2022)',
    sha256: 'd6358e8e4547793345fd98c4d1f768183cc847499506ebd736634beff4793ca2',
    notBefore: '2022-06-08T00:00:00Z',
    notAfter: '2052-06-07T23:59:59Z',
  }),
  Object.freeze({
    name: 'Feitian FIDO Root CA (CN, 2022)',
    sha256: '2b7f7417734ad972791ac23a53c596ff67d98c02d391c09ff1c128f097d9f8cc',
    notBefore: '2022-06-08T00:00:00Z',
    notAfter: '2052-06-07T23:59:59Z',
  }),
  Object.freeze({
    name: 'Feitian FIDO EA Root (US, 2023)',
    sha256: 'cc7dd421c2c559c30279bd9b56a90fb644377d370cfdeb6f9cd488466e4425b9',
    notBefore: '2023-01-01T00:00:00Z',
    notAfter: '2052-12-31T23:59:59Z',
  }),
  Object.freeze({
    name: 'Google Titan Security Key Root',
    sha256: '198493807e92540a44a9e1cc9cb0634e27ac68eb37a442da8af9cf60f99e70a6',
    notBefore: '2021-12-01T15:23:51Z',
    notAfter: '2121-12-02T15:23:51Z',
  }),
  Object.freeze({
    name: 'SoloKeys Root CA',
    sha256: '215f6d7bfc47c8bfabaec0a21c9954aa3b3e4912b0c128d12c56d41841891ee9',
    notBefore: '2018-11-11T12:51:42Z',
    notAfter: '2068-10-29T12:51:42Z',
  }),
])

/**
 * Pinned vendor root CA certificates for hardware attestation verification.
 *
 * Kept separate from `DEFAULT_ATTESTATION_ROOTS` (which remains empty for backward-compatible
 * verifier defaults) so callers opt in explicitly via `VerifyAttestationOptions.roots`.
 */
export const VENDOR_ATTESTATION_ROOTS: readonly AttestationRoot[] = Object.freeze([
  // Yubico U2F Root CA Serial 457200631
  // sha256: 0fa1386f80eb8713263ae5c1d84deb455bdf08aea50ab05503cefee82b092d42
  // valid:  2014-08-01T00:00:00Z .. 2050-09-04T00:00:00Z
  Object.freeze({
    name: 'Yubico U2F Root CA Serial 457200631',
    der: decodeBase64(
      'MIIDHjCCAgagAwIBAgIEG0BT9zANBgkqhkiG9w0BAQsFADAuMSwwKgYDVQQDEyNZdWJpY28gVTJG' +
        'IFJvb3QgQ0EgU2VyaWFsIDQ1NzIwMDYzMTAgFw0xNDA4MDEwMDAwMDBaGA8yMDUwMDkwNDAwMDAw' +
        'MFowLjEsMCoGA1UEAxMjWXViaWNvIFUyRiBSb290IENBIFNlcmlhbCA0NTcyMDA2MzEwggEiMA0G' +
        'CSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQC/jwYuhBVlqaiYWEMsrWFisgJ+PtM91eSrpI4TK7U5' +
        '3mwCIawSDHy8vUmk5N2KAj9abvT9NP5SMS1hQi3usxoYGonXQgfO6ZXyUA9a+KAkqdFnBnlyugSe' +
        'COep8EdZFfsaRFtMjkwz5Gcz2Py4vIYvCdMHPtwaz0bVuzneueIEz6TnQjE63Rdt2zbwnebwTG5Z' +
        'ybeWSwbzy+BJ34ZHcUhPAY89yJQXuE0IzMZFcEBbPNRbWECRKgjq//qT9nmDOFVlSRCt2wiqPSzl' +
        'uwn+v+suQEBsUjTGMEd25tKXXTkNW21wIWbxeSyUoTXwLvGS6xlwQSgNpk2qXYwf8iXg7VWZAgMB' +
        'AAGjQjBAMB0GA1UdDgQWBBQgIvz0bNGJhjgpToksyKpP9xv9oDAPBgNVHRMECDAGAQH/AgEAMA4G' +
        'A1UdDwEB/wQEAwIBBjANBgkqhkiG9w0BAQsFAAOCAQEAjvjuOMDSa+JXFCLyBKsycXtBVZsJ4Ue3' +
        'LbaEsPY4MYN/hIQ5ZM5p7EjfcnMG4CtYkNsfNHc0AhBLdq45rnT87q/6O3vUEtNMafbhU6kthX7Y' +
        '+9XFN9NpmYxr+ekVY5xOxi8h9JDIgoMP4VB1uS0aunL1IGqrNooL9mmFnL2kLVVee6/VR6C5+KST' +
        'CMCWppMuJIZII2v9o4dkoZ8Y7QRjQlLfYzd3qGtKbw7xaF1UsG/5xUb/Btwb2X2g4InpiB/yt/3C' +
        'pQXpiWX/K4mBvUKiGn05ZsqeY1gx4g0xLBqcU9psmyPzK+Vsgw2jeRQ5JlKDyqE0hebfC1tvFu0C' +
        'CrJFcw==',
    ),
  }),
  // Yubico FIDO Root CA Serial 450203556
  // sha256: 35f1a54b353bfb711e6d42adbeb76c0e9dead095018e6a94783ba2192fd6faad
  // valid:  2024-05-01T00:00:00Z .. 2060-04-30T00:00:00Z
  Object.freeze({
    name: 'Yubico FIDO Root CA Serial 450203556',
    der: decodeBase64(
      'MIIDMzCCAhugAwIBAgIUSOEjTf//yqRfPW7Qq8qtIyCrAg8wDQYJKoZIhvcNAQELBQAwLzEtMCsG' +
        'A1UEAwwkWXViaWNvIEZJRE8gUm9vdCBDQSBTZXJpYWwgNDUwMjAzNTU2MCAXDTI0MDUwMTAwMDAw' +
        'MFoYDzIwNjAwNDMwMDAwMDAwWjAvMS0wKwYDVQQDDCRZdWJpY28gRklETyBSb290IENBIFNlcmlh' +
        'bCA0NTAyMDM1NTYwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCdvl27w2gu1fPXeEFb' +
        'Idqx0BalvVDVWrQPJ7HqviuEtZHlxSLxSFtcXpTolvLvof8f4tMerQTkVGzcmYzm1EBT4IJuMmoE' +
        'qfkEEhWpsADMFrjZkqlZY9EqxQzLoVEEonE5oGxSdVCxCcLIackpyR/CCXvj1Bt/hTgE9hTlF4pR' +
        'qxMkx3plF7y8dDZlRHWs7vbnhmBCGeI0ZPEQ6nl2mCg2r74adF2u6K9rrLfhBC3QLE8EPrgqUsI+' +
        'hkuq2tK4M2SMOp8uUVVkqUeu3h0kr3WVI0W02pkgrOgiFKLFNkSrbYhdjMBDj5izmqfc9xJRKoDX' +
        '612qd8ZGVHpT5AYFX+1hAgMBAAGjRTBDMB0GA1UdDgQWBBTZyU5DiQ/a2UEgE7qBK0zhIsRNRjAS' +
        'BgNVHRMBAf8ECDAGAQH/AgEAMA4GA1UdDwEB/wQEAwIBBjANBgkqhkiG9w0BAQsFAAOCAQEAXvnB' +
        '4SLuUJfYMSVGAhssL/SmWli3FSccgxydvKlACcidIIWKQqa3q/QSUEQzC9DgEfMgr7iC1BkTZbIL' +
        'boV6UZ5knNsvjEZWuMeogJ8tgZs1hVvKwZizwJ+mEcmsjhIrBYuoL1T6yrOJvKFg1jv+Cy4ZwA9B' +
        'pk/V3UOir1VyK8dCtyHu6vfosotAdYx8FAuR243gRTMV6Jx8Jdig2JDIAQMlzVeDpSUHX/K2HXRH' +
        'xHwfgjbgUjjBu/72r8OfehyhzHXI3K8CFFdflO+8nEOJK3y8F1ivgS5uN/8SmcYw/STQYwhrxPuw' +
        'z3nP8baMum4BB2nnYmpB60sX3bl5k8QUSw==',
    ),
  }),
  // Yubico Attestation Root 1
  // sha256: 62760c6a6ef91679f454c8902b80fd009825b3f25da90f1fbace2ec6586cd5a8
  // valid:  2024-12-01T00:00:00Z .. 9999-12-31T23:59:59Z
  Object.freeze({
    name: 'Yubico Attestation Root 1',
    der: decodeBase64(
      'MIIDPjCCAiagAwIBAgIUXzeiEDJEOTt14F5n0o6Zf/bBwiUwDQYJKoZIhvcNAQENBQAwJDEiMCAG' +
        'A1UEAwwZWXViaWNvIEF0dGVzdGF0aW9uIFJvb3QgMTAgFw0yNDEyMDEwMDAwMDBaGA85OTk5MTIz' +
        'MTIzNTk1OVowJDEiMCAGA1UEAwwZWXViaWNvIEF0dGVzdGF0aW9uIFJvb3QgMTCCASIwDQYJKoZI' +
        'hvcNAQEBBQADggEPADCCAQoCggEBAMZ6/TxM8rIT+EaoPvG81ontMOo/2mQ2RBwJHS0QZcxVaNXv' +
        'l12LUhBZ5LmiBScIZd1Rnx1od585h+/dhK7hEm7JAALkKKts1fO53KGNLZujz5h3wGncr4hyKF0G' +
        '74b/U3K9hE5mGND6zqYchCRAHfrYMYRDF4YL0X4D5nGdxvppAy6nkEmtWmMnwO3i0TAucsrbE485' +
        'HvGM4r0VpgVdJpvgQjiTJCTIq+D35hwtT8QDIv+nGvpcyi5wcIfCkzyCimJukhYy6KoqNMKQEdpN' +
        'iSOvWyDMTMt1bwCvEzpw91u+msUt4rj0efnO9s0ZOwdwMRDnH4xgUl5ZLwrrPkfC1/0CAwEAAaNm' +
        'MGQwHQYDVR0OBBYEFNLu71oijTptXCOXPfKF1SbxJXuSMB8GA1UdIwQYMBaAFNLu71oijTptXCOX' +
        'PfKF1SbxJXuSMBIGA1UdEwEB/wQIMAYBAf8CAQMwDgYDVR0PAQH/BAQDAgGGMA0GCSqGSIb3DQEB' +
        'DQUAA4IBAQC3IW/sgB9pZ8apJNjxuGoX+FkILks0wMNrdXL/coUvsrhzsvl6mePMrbGJByJ1Xnqu' +
        'B5sgcRENFxdQFma3mio8Upf1owM1ZreXrJ0mADG2BplqbJnxiyYa+R11reIFTWeIhMNcZKsDZrFA' +
        'yPuFjCWSQvJmNWe9mFRYFgNhXJKkXIb5H1XgEDlwiedYRM7VolBNlld6pRFKlX8ust6OTMOeADl2' +
        'xNF0m1LThSdeuXvDyC1g9+ILfz3S6OIYgc3iroRcFD354g7rKfu67qFAw9gC4yi0xBTPrY95rh4/' +
        'HqaUYCA/L8ldRk6H7Xk35D+WVpmq2Sh/xT5HiFuhf4wJb0bK',
    ),
  }),
  // FT FIDO 0200
  // sha256: 2c86cb00e189ca0431d33867bbb145cc3abbd4900508e3e26e92e35f2e22877a
  // valid:  2016-05-01T00:00:00Z .. 2050-05-01T00:00:00Z
  Object.freeze({
    name: 'FT FIDO 0200',
    der: decodeBase64(
      'MIIBfjCCASWgAwIBAgIBATAKBggqhkjOPQQDAjAXMRUwEwYDVQQDDAxGVCBGSURPIDAyMDAwIBcN' +
        'MTYwNTAxMDAwMDAwWhgPMjA1MDA1MDEwMDAwMDBaMBcxFTATBgNVBAMMDEZUIEZJRE8gMDIwMDBZ' +
        'MBMGByqGSM49AgEGCCqGSM49AwEHA0IABNBmrRqVOxztTJVN19vtdqcL7tKQeol2nnM2/yYgvksZ' +
        'nr50SKbVgIEkzHQVOu80LVEE3lVheO1HjggxAlT6o4WjYDBeMB0GA1UdDgQWBBRJFWQt1bvG3jM6' +
        'XgmV/IcjNtO/CzAfBgNVHSMEGDAWgBRJFWQt1bvG3jM6XgmV/IcjNtO/CzAMBgNVHRMEBTADAQH/' +
        'MA4GA1UdDwEB/wQEAwIBBjAKBggqhkjOPQQDAgNHADBEAiAwfPqgIWIUB+QBBaVGsdHy0s5RMxlk' +
        'zpSX/zSyTZmUpQIgB2wJ6nZRM8oX/nA43Rh6SJovM2XwCCH//+LirBAbB0M=',
    ),
  }),
  // Feitian FIDO Root CA (US, 2018)
  // sha256: 492bfc9bb0c655f695a9447b445ec4703cd92d63fd910b5043ba3b0a3964506d
  // valid:  2018-04-01T00:00:00Z .. 2048-03-31T23:59:59Z
  Object.freeze({
    name: 'Feitian FIDO Root CA (US, 2018)',
    der: decodeBase64(
      'MIIB2DCCAX6gAwIBAgIQGBUrQbdDrm20FZnDsX2CBTAKBggqhkjOPQQDAjBLMQswCQYDVQQGEwJV' +
        'UzEdMBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBS' +
        'b290IENBMCAXDTE4MDQwMTAwMDAwMFoYDzIwNDgwMzMxMjM1OTU5WjBLMQswCQYDVQQGEwJVUzEd' +
        'MBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBSb290' +
        'IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEsFYEEhiJuqqnMgQjSiivBjV7DGCTf4XBBH/B' +
        '7uvZsKxXShF0L8uDISWUvcExixRs6gB3oldSrjox6L8T94NOzqNCMEAwHQYDVR0OBBYEFEu9hyYR' +
        'rRyJzwRYvnDSCIxrFiO3MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49' +
        'BAMCA0gAMEUCIDHSb2mbNDAUNXvpPU0oWKeNye0fQ2l9D01AR2+sLZdhAiEAo3wz684IFMVsCCRm' +
        'uJqxH6FQRESNqezuo1E+KkGxWuM=',
    ),
  }),
  // Feitian FIDO Root CA (CN, 2018)
  // sha256: 925f79f4350ac09645dc71adc611badc248e837625246f11558edb3d5ee615f6
  // valid:  2018-04-01T00:00:00Z .. 2048-03-31T23:59:59Z
  Object.freeze({
    name: 'Feitian FIDO Root CA (CN, 2018)',
    der: decodeBase64(
      'MIIB2DCCAX6gAwIBAgIQFZ97ws2JGPEoa5NI+p8z1jAKBggqhkjOPQQDAjBLMQswCQYDVQQGEwJD' +
        'TjEdMBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBS' +
        'b290IENBMCAXDTE4MDQwMTAwMDAwMFoYDzIwNDgwMzMxMjM1OTU5WjBLMQswCQYDVQQGEwJDTjEd' +
        'MBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBSb290' +
        'IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEnfAKbjvMX1Ey1b6k+WQQdNVMt9JgGWyJ3PvM' +
        '4BSK5XqTfo++0oAj/4tnwyIL0HFBR9St+ktjqSXDfjiXAurs86NCMEAwHQYDVR0OBBYEFNGhmE2B' +
        'f8O5a/YHZ71QEv6QRfFUMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49' +
        'BAMCA0gAMEUCIQC3sT1lBjGeF+xKTpzV1KYU2ckahTd4mLJyzYOhaHv4igIgD2JYkfyH5Q4Bpo8r' +
        'roO0It7oYjF2kgy/eSZ3U9Glaqw=',
    ),
  }),
  // Feitian FIDO Root CA (US, 2022)
  // sha256: d6358e8e4547793345fd98c4d1f768183cc847499506ebd736634beff4793ca2
  // valid:  2022-06-08T00:00:00Z .. 2052-06-07T23:59:59Z
  Object.freeze({
    name: 'Feitian FIDO Root CA (US, 2022)',
    der: decodeBase64(
      'MIIB2TCCAX6gAwIBAgIQFQNKW+7zbg/7d+lTyrIWwDAKBggqhkjOPQQDAjBLMQswCQYDVQQGEwJV' +
        'UzEdMBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBS' +
        'b290IENBMCAXDTIyMDYwODAwMDAwMFoYDzIwNTIwNjA3MjM1OTU5WjBLMQswCQYDVQQGEwJVUzEd' +
        'MBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBSb290' +
        'IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEsFYEEhiJuqqnMgQjSiivBjV7DGCTf4XBBH/B' +
        '7uvZsKxXShF0L8uDISWUvcExixRs6gB3oldSrjox6L8T94NOzqNCMEAwHQYDVR0OBBYEFEu9hyYR' +
        'rRyJzwRYvnDSCIxrFiO3MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49' +
        'BAMCA0kAMEYCIQCB0NFQSN0z4lWz/yc36ewrTCzttK/qFvlaPOKh+T1o6wIhAP0oKKA+cicsDy3Y' +
        '3n+VlP8eB3PBzMkhvW/9ISXCw+VB',
    ),
  }),
  // Feitian FIDO Root CA (CN, 2022)
  // sha256: 2b7f7417734ad972791ac23a53c596ff67d98c02d391c09ff1c128f097d9f8cc
  // valid:  2022-06-08T00:00:00Z .. 2052-06-07T23:59:59Z
  Object.freeze({
    name: 'Feitian FIDO Root CA (CN, 2022)',
    der: decodeBase64(
      'MIIB2DCCAX6gAwIBAgIQBTmk3ZwilFXjsZywHDnMgDAKBggqhkjOPQQDAjBLMQswCQYDVQQGEwJD' +
        'TjEdMBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBS' +
        'b290IENBMCAXDTIyMDYwODAwMDAwMFoYDzIwNTIwNjA3MjM1OTU5WjBLMQswCQYDVQQGEwJDTjEd' +
        'MBsGA1UECgwURmVpdGlhbiBUZWNobm9sb2dpZXMxHTAbBgNVBAMMFEZlaXRpYW4gRklETyBSb290' +
        'IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEnfAKbjvMX1Ey1b6k+WQQdNVMt9JgGWyJ3PvM' +
        '4BSK5XqTfo++0oAj/4tnwyIL0HFBR9St+ktjqSXDfjiXAurs86NCMEAwHQYDVR0OBBYEFNGhmE2B' +
        'f8O5a/YHZ71QEv6QRfFUMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49' +
        'BAMCA0gAMEUCIByRz4OAlRZ9Hz9KV7g2QNtC0C8JxH/xLJY8FZEmtJ3sAiEAsreT0+eNkNcUjI9h' +
        '5OPCoH6NmsOkgvEABJZrF07ADkY=',
    ),
  }),
  // Feitian FIDO EA Root (US, 2023)
  // sha256: cc7dd421c2c559c30279bd9b56a90fb644377d370cfdeb6f9cd488466e4425b9
  // valid:  2023-01-01T00:00:00Z .. 2052-12-31T23:59:59Z
  Object.freeze({
    name: 'Feitian FIDO EA Root (US, 2023)',
    der: decodeBase64(
      'MIIB2DCCAX+gAwIBAgIRAMs8YXVBoBNuXUjqfCoX7y4wCgYIKoZIzj0EAwIwSzELMAkGA1UEBhMC' +
        'VVMxHTAbBgNVBAoMFEZlaXRpYW4gVGVjaG5vbG9naWVzMR0wGwYDVQQDDBRGZWl0aWFuIEZJRE8g' +
        'RUEgUm9vdDAgFw0yMzAxMDEwMDAwMDBaGA8yMDUyMTIzMTIzNTk1OVowSzELMAkGA1UEBhMCVVMx' +
        'HTAbBgNVBAoMFEZlaXRpYW4gVGVjaG5vbG9naWVzMR0wGwYDVQQDDBRGZWl0aWFuIEZJRE8gRUEg' +
        'Um9vdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABD2LHHAQqYbdR1WZluertM30rWhorYavWmMV' +
        'a4ndX9PZwuREpLQ4m1nElqQKMnRE8/4C+Rqwiav+mpI4kxd5e5ujQjBAMB0GA1UdDgQWBBS3ZZjy' +
        'GlhZ99N1vLoTPXVUa4ZEYDAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjAKBggqhkjO' +
        'PQQDAgNHADBEAiAoD+R6kolIWaNJz4hz03D3ges3GbMBjAWpkOUg9ayFgwIgbEw7AYSyk68OvxgX' +
        'ezgndTRTEuSWT+fdRnLaBNsaTw0=',
    ),
  }),
  // Google Titan Security Key Root
  // sha256: 198493807e92540a44a9e1cc9cb0634e27ac68eb37a442da8af9cf60f99e70a6
  // valid:  2021-12-01T15:23:51Z .. 2121-12-02T15:23:51Z
  Object.freeze({
    name: 'Google Titan Security Key Root',
    der: decodeBase64(
      'MIICMjCCAdmgAwIBAgIBATAKBggqhkjOPQQDAjBkMQswCQYDVQQGEwJVUzEPMA0GA1UECgwGR29v' +
        'Z2xlMSIwIAYDVQQLDBlBdXRoZW50aWNhdG9yIEF0dGVzdGF0aW9uMSAwHgYDVQQDDBdUaXRhbiBT' +
        'ZWN1cml0eSBLZXkgUm9vdDAgFw0yMTEyMDExNTIzNTFaGA8yMTIxMTIwMjE1MjM1MVowZDELMAkG' +
        'A1UEBhMCVVMxDzANBgNVBAoMBkdvb2dsZTEiMCAGA1UECwwZQXV0aGVudGljYXRvciBBdHRlc3Rh' +
        'dGlvbjEgMB4GA1UEAwwXVGl0YW4gU2VjdXJpdHkgS2V5IFJvb3QwWTATBgcqhkjOPQIBBggqhkjO' +
        'PQMBBwNCAARqmNWzcDNH63o8TzodB2jk9b49VPsfIvXpdhaWxfLayo4LBbDrXyxF3JR1P6W6ZsqW' +
        'CEYrX0oYIxAog3hCE4ydo3oweDAOBgNVHQ8BAf8EBAMCAQYwDwYDVR0TAQH/BAUwAwEB/zAdBgNV' +
        'HQ4EFgQU2d6JrFCoEZAe/LUpIMybltDsMh0wHwYDVR0jBBgwFoAU2d6JrFCoEZAe/LUpIMybltDs' +
        'Mh0wFQYLKwYBBAGC5RwCAQEEBgQEAwIAADAKBggqhkjOPQQDAgNHADBEAiANIQ48/nMp2KfYNiov' +
        'cyxWXJLiul4Sv+zcRJezrd/WWAIgVucQ531fqzY7ODoK+dIDykRudvlW/yBqza/AdS0Sq6Q=',
    ),
  }),
  // SoloKeys Root CA
  // sha256: 215f6d7bfc47c8bfabaec0a21c9954aa3b3e4912b0c128d12c56d41841891ee9
  // valid:  2018-11-11T12:51:42Z .. 2068-10-29T12:51:42Z
  Object.freeze({
    name: 'SoloKeys Root CA',
    der: decodeBase64(
      'MIIB9DCCAZoCCQDER2OSj/S+jDAKBggqhkjOPQQDAjCBgDELMAkGA1UEBhMCVVMxETAPBgNVBAgM' +
        'CE1hcnlsYW5kMRIwEAYDVQQKDAlTb2xvIEtleXMxEDAOBgNVBAsMB1Jvb3QgQ0ExFTATBgNVBAMM' +
        'DHNvbG9rZXlzLmNvbTEhMB8GCSqGSIb3DQEJARYSaGVsbG9Ac29sb2tleXMuY29tMCAXDTE4MTEx' +
        'MTEyNTE0MloYDzIwNjgxMDI5MTI1MTQyWjCBgDELMAkGA1UEBhMCVVMxETAPBgNVBAgMCE1hcnls' +
        'YW5kMRIwEAYDVQQKDAlTb2xvIEtleXMxEDAOBgNVBAsMB1Jvb3QgQ0ExFTATBgNVBAMMDHNvbG9r' +
        'ZXlzLmNvbTEhMB8GCSqGSIb3DQEJARYSaGVsbG9Ac29sb2tleXMuY29tMFkwEwYHKoZIzj0CAQYI' +
        'KoZIzj0DAQcDQgAEWHAN0CCJVZdMs0oktZ5m93uxmB1iyq8ELRLtqVFLSOiHQEab56qRTB/QzrpG' +
        'AY++Y2mw+vRuQMNhBiU0KzwjBjAKBggqhkjOPQQDAgNIADBFAiEAz9SlrAXIlEu87vra54rICPs+' +
        '4b0qhp3PdzcTg7rvnP0CIGjxzlteQQx+jQGd7rwSZuE5RWUPVygYhUstQO9zNUOs',
    ),
  }),
])
