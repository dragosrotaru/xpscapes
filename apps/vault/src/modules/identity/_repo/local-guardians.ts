import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  localGuardianReader,
  MAX_LOG_ENTRIES,
  MAX_ENTRY_SIGNATURES,
  MAX_ENTRY_BYTES,
  MAX_SIGNATURE_TEXT,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { strictBase64 } from '@xpscapes/protocol/sshsig'
import { readJsonIfExists } from '../../../lib/store.ts'

/** Read only signed entries. CLI contacts do not require Vault's extra display and discovery fields. */
function contactHistory(home: string, person: string): Signed[] | undefined {
  if (!/^keylog1:[0-9a-f]{64}$/.test(person)) return
  const directory = join(home, 'contacts')
  const name = person.slice('keylog1:'.length) + '.json'
  const path = join(directory, name)
  try {
    if (!lstatSync(directory).isDirectory()) return
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || !readdirSync(directory).includes(name)) return
    const contact = readJsonIfExists<{ log?: unknown }>(path)
    if (!Array.isArray(contact?.log) || contact.log.length > MAX_LOG_ENTRIES) return
    const log: Signed[] = []
    for (const entry of contact.log) {
      if (typeof entry?.bytes !== 'string' || entry.bytes.length > 4 * Math.ceil(MAX_ENTRY_BYTES / 3)) return
      const bytes = strictBase64(entry.bytes)
      const signatures: unknown = entry.signatures
      if (
        !bytes ||
        !Array.isArray(signatures) ||
        signatures.length > MAX_ENTRY_SIGNATURES ||
        !signatures.every((s) => typeof s === 'string' && s.length <= MAX_SIGNATURE_TEXT)
      )
        return
      log.push({ bytes, signatures })
    }
    return log
  } catch {
    // Missing and unreadable contacts both leave the recovery unverified.
    return
  }
}

export const VAULT_WEBAUTHN_RP_IDS: readonly string[] = Object.freeze(['localhost'])

export function vaultLogReader(home: string) {
  return localGuardianReader((person) => contactHistory(home, person), {
    allowedWebAuthnRpIds: VAULT_WEBAUTHN_RP_IDS,
  })
}
