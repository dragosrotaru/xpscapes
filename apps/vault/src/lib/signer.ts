import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine } from '@xpscapes/protocol/keylog'
import { canonicalSignature, readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { resolveSshKeygen } from './host-bins.ts'

export type SignedResult = {
  readonly key: string
  readonly signature: string
}

export type SignerAdapter = {
  sign(options: { keyPath: string; bytes: Uint8Array; namespace: string }): Promise<SignedResult>
}

/**
 * Normalizes a freshly captured local `ssh-keygen -Y sign` output into the single canonical
 * protocol wire form (LF-only 70-column armor, minimal positive low-S P-256 `mpint`).
 * Never call on a signature received from another person.
 */
export function normalizeLocalSignature(rawArmored: string): string {
  return canonicalSignature(rawArmored)
}

/**
 * Default OpenSSH hardware signer: never holds private keys or PINs, blocks SSH_AUTH_SOCK & askpass,
 * normalizes the freshly captured signature into canonical wire form, and verifies it (UP+UV)
 * before returning it.
 */
export const opensshSigner: SignerAdapter = {
  async sign({ keyPath, bytes, namespace }): Promise<SignedResult> {
    const pubText = readFileSync(`${keyPath}.pub`, 'utf8')
    const pubLine = keyLine(pubText)
    const dir = mkdtempSync(join(tmpdir(), 'xps-vault-sign-'))
    const msgFile = join(dir, 'payload')
    try {
      writeFileSync(msgFile, bytes, { mode: 0o600 })
      const env: NodeJS.ProcessEnv = { ...process.env, SSH_ASKPASS_REQUIRE: 'never' }
      delete env.SSH_AUTH_SOCK
      execFileSync(resolveSshKeygen(), ['-Y', 'sign', '-f', keyPath, '-n', namespace, msgFile], {
        env,
        stdio: 'inherit',
      })
      const signature = normalizeLocalSignature(readFileSync(`${msgFile}.sig`, 'utf8'))
      const verified = await verifySignature(signature, bytes, {
        namespace,
        key: readPublicKey(pubLine).blob,
        application: XPSCAPES_APPLICATION,
        present: true,
        verified: true,
      })
      if (verified.status !== 'valid') {
        throw new Error(`Hardware signature verification failed: ${verified.reason ?? verified.status}`)
      }
      return { key: pubLine, signature }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
}
