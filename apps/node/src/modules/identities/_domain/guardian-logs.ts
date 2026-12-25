import { localGuardianReader, type LogResult, type Signed } from '@xpscapes/protocol/keylog'
import { parseWireLog, type StoredIdentity } from './identity.ts'

/** Consult only published local logs. No peer requests, caller-supplied maps or recursive verification. */
export async function verifyWithLocalGuardians(
  signed: readonly Signed[],
  lookup: (person: string) => StoredIdentity | null,
): Promise<LogResult> {
  const verify = localGuardianReader((person) => {
    const record = lookup(person)
    if (!record || record.person !== person) return undefined
    return parseWireLog(record.log).signed
  })
  return verify(signed)
}
