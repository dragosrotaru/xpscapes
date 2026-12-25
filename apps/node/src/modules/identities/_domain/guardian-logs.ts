import { MAX_ENTRY_GUARDIANS, verifyLog, type LogResult, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { parseWireLog, PERSON_ID_RE, type StoredIdentity } from './identity.ts'

// This is a node resource limit, not a limit on the number of rosters in the protocol.
const MAX_LOCAL_GUARDIAN_LOGS = 32

/** Decode only lookup hints. The protocol verifier checks membership, pins, signatures and every entry. */
function requestedPins(signed: readonly Signed[], from: number): Map<string, Set<string>> | null {
  const pins = new Map<string, Set<string>>()
  for (const item of signed.slice(from)) {
    let raw
    try {
      raw = decodeRecord(item.bytes)
    } catch {
      return null
    }
    if (!raw || typeof raw !== 'object' || !('kind' in raw) || raw.kind !== 'guardian-rotation') continue
    if (
      !('guardianSigners' in raw) ||
      !Array.isArray(raw.guardianSigners) ||
      raw.guardianSigners.length > MAX_ENTRY_GUARDIANS
    )
      return null
    for (const signer of raw.guardianSigners) {
      if (
        !signer ||
        typeof signer.person !== 'string' ||
        !PERSON_ID_RE.test(signer.person) ||
        typeof signer.keylog !== 'string' ||
        !PERSON_ID_RE.test(signer.keylog)
      )
        return null
      const heads = pins.get(signer.person) ?? new Set<string>()
      heads.add(signer.keylog)
      pins.set(signer.person, heads)
      if (pins.size > MAX_LOCAL_GUARDIAN_LOGS) return null
    }
  }
  return pins
}

/** Consult only published local logs. No peer requests, caller-supplied maps or recursive verification. */
export async function verifyWithLocalGuardians(
  signed: readonly Signed[],
  lookup: (person: string) => StoredIdentity | null,
): Promise<LogResult> {
  const checked = await verifyLog(signed)
  if (checked.status !== 'cannot-verify' || !checked.missingGuardians?.length) return checked
  const pins = requestedPins(signed, checked.at)
  if (!pins?.size) return checked

  const guardianLogs = new Map<string, LogState>()
  for (const [person, heads] of pins) {
    const record = lookup(person)
    if (!record || record.person !== person) continue
    const { signed: history } = parseWireLog(record.log)
    // A later recovery by this guardian must not invalidate an earlier, independently verifiable pin.
    let end = 0
    for (const item of history) {
      end++
      heads.delete(await recordId('keylog1', item.bytes))
      if (!heads.size) break
    }
    if (heads.size) continue
    const guardian = await verifyLog(history.slice(0, end))
    if (guardian.status !== 'valid' || guardian.state.person !== person) continue
    guardianLogs.set(person, guardian.state)
  }
  // Preserve every verified prefix. The first pass had no local evidence, so
  // its list also includes guardians whose histories we found on this node.
  return guardianLogs.size ? verifyLog(signed, { guardianLogs }) : checked
}
