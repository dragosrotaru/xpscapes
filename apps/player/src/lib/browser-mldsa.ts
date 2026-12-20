import { ml_dsa44, ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { slh_dsa_shake_192s } from '@noble/post-quantum/slh-dsa.js'
import { providePqVerifiers, type PqVerifiers, type PqVerifyCheck } from '@xpscapes/protocol/sshsig'

type NobleVerifier = {
  readonly verify: (sig: Uint8Array, msg: Uint8Array, publicKey: Uint8Array, opts?: { context?: Uint8Array }) => boolean
}

const MAX_FIPS_CONTEXT_BYTES = 255
const MLDSA44_PUBLIC_KEY_BYTES = 1312
const MLDSA44_SIGNATURE_BYTES = 2420
const MLDSA65_PUBLIC_KEY_BYTES = 1952
const MLDSA65_SIGNATURE_BYTES = 3309
const SLHDSA192_PUBLIC_KEY_BYTES = 48
const SLHDSA192_SIGNATURE_BYTES = 16224

function isBytes(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]')
  )
}

function wrapNobleVerifier(signer: NobleVerifier, publicKeyBytes: number, signatureBytes: number): PqVerifyCheck {
  return (publicKey, message, signature, context) => {
    try {
      if (
        !isBytes(publicKey) ||
        !isBytes(message) ||
        !isBytes(signature) ||
        !isBytes(context) ||
        publicKey.length !== publicKeyBytes ||
        signature.length !== signatureBytes ||
        context.length > MAX_FIPS_CONTEXT_BYTES
      ) {
        return false
      }
      return signer.verify(signature, message, publicKey, { context }) === true
    } catch {
      return false
    }
  }
}

/** Browser fallback verifiers for all post-quantum SSHSIG suites backed by `@noble/post-quantum`. */
export const browserPqVerifiers: Readonly<Required<PqVerifiers>> = Object.freeze({
  mldsa44: wrapNobleVerifier(ml_dsa44, MLDSA44_PUBLIC_KEY_BYTES, MLDSA44_SIGNATURE_BYTES),
  mldsa65: wrapNobleVerifier(ml_dsa65, MLDSA65_PUBLIC_KEY_BYTES, MLDSA65_SIGNATURE_BYTES),
  slhdsa192: wrapNobleVerifier(slh_dsa_shake_192s, SLHDSA192_PUBLIC_KEY_BYTES, SLHDSA192_SIGNATURE_BYTES),
})

let installed = false

/** Registers all browser post-quantum fallback verifiers once (safe to call multiple times). */
export function provideBrowserPq(): void {
  if (installed) return
  providePqVerifiers(browserPqVerifiers)
  installed = true
}

/** Alias of `provideBrowserPq` for browser entrypoints that explicitly install offline PQ fallbacks. */
export function installBrowserPq(): void {
  provideBrowserPq()
}

// Each browser entry imports this module once. The SSH reader checks Ed25519 and chooses
// native WebCrypto/Node post-quantum checks first. The FIPS 204/205 context is separate from the signed bytes.
installBrowserPq()
