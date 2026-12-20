import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine } from '@xpscapes/protocol/keylog'
import { isPqKeyFile, signWithPqKeyFile } from '@xpscapes/protocol/pq-signer'
import { canonicalSignature, readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { isHardwareSuite } from '@xpscapes/protocol/suites'
import { resolveSshKeygen } from './host-bins.ts'

export type SignedResult = {
  readonly key: string
  readonly signature: string
}

export type SignerAdapter = {
  sign(options: { keyPath: string; bytes: Uint8Array; namespace: string; passphrase?: string }): Promise<SignedResult>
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
 * Default local signer: delegates native Node 24 PQ key files (`xpscapes-pq-key@1`) to `signWithPqKeyFile`,
 * otherwise runs OpenSSH `ssh-keygen -Y sign` (blocking `SSH_AUTH_SOCK` & askpass, using non-interactive stdio
 * for software PQ OpenSSH keys so they never hang), normalizes to canonical wire form, and verifies before returning.
 */
export const opensshSigner: SignerAdapter = {
  async sign({ keyPath, bytes, namespace, passphrase }): Promise<SignedResult> {
    if (isPqKeyFile(keyPath)) {
      return signWithPqKeyFile({ keyPath, bytes, namespace, passphrase, requireEncrypted: true })
    }
    const pubText = readFileSync(`${keyPath}.pub`, 'utf8')
    const pubLine = keyLine(pubText)
    const isHardware = isHardwareSuite(pubLine)
    const dir = mkdtempSync(join(tmpdir(), 'xps-vault-sign-'))
    const msgFile = join(dir, 'payload')
    try {
      writeFileSync(msgFile, bytes, { mode: 0o600 })
      const env: NodeJS.ProcessEnv = { ...process.env, SSH_ASKPASS_REQUIRE: 'never' }
      delete env.SSH_AUTH_SOCK
      execFileSync(resolveSshKeygen(), ['-Y', 'sign', '-f', keyPath, '-n', namespace, msgFile], {
        env,
        stdio: isHardware ? 'inherit' : ['ignore', 'ignore', 'pipe'],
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
        throw new Error(
          `${isHardware ? 'Hardware' : 'Local'} signature verification failed: ${verified.reason ?? verified.status}`,
        )
      }
      return { key: pubLine, signature }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
}
