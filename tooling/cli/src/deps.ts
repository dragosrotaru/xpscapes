/**
 * Every import from outside the command-line tool passes through this file. When the shared code moves, only
 * these paths change.
 */

// Signatures, key logs, releases and records.
export {
  KEY_TYPES,
  XPSCAPES_APPLICATIONS,
  fingerprint,
  hasMlDsa,
  readPublicKey,
  verifySignature,
  type Policy as SignaturePolicy,
  type Result as SignatureResult,
} from '@xpscapes/protocol/sshsig'
export {
  KEYLOG_NAMESPACE,
  commitment,
  compareLogs,
  encodeEntry,
  keyLine,
  signerAt,
  verifyLog,
  type Entry,
  type LogState,
  type Signed,
} from '@xpscapes/protocol/keylog'
export {
  MAX_RELEASE_BYTES,
  RELEASE_NAMESPACE,
  encodeRelease,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
export { decodeRecord, encodeRecord, recordId, type Value } from '@xpscapes/protocol/record'
export { POLICY_ID_PREFIX, policyId as sharedPolicyId, policyRecord } from '@xpscapes/protocol/policy'
export { policyProblem } from '@xpscapes/protocol/policy'
export { nodeOrigin, sameNodeOrigin } from '@xpscapes/protocol/node/address'
export {
  NAMESPACES as PEOPLE_NAMESPACES,
  NEVER_FOR_AGENTS,
  delegatedInput,
  encode as encodePeopleRecord,
  verifyDelegated,
  type Check as PeopleCheck,
  type Delegate,
  type Signature as PersonSignature,
} from '@xpscapes/protocol/people/records'

// Packages, proofs and reuse.
export { MAX_BYTES, digest, fileRole, pack, playback, unpack } from '@xpscapes/scape-core/package'
export { MAX_PROOF, openRelease } from '@xpscapes/scape-core/proof'
export { readIdeas } from '@xpscapes/scape-core/ideas'
export {
  MAX_REFERENCE,
  REFERENCE_NAME,
  audition,
  borrow,
  encodeReference,
  parseReference,
  type DynamicReference,
  type Reference,
  type StaticReference,
} from '@xpscapes/scape-core/reuse'
export { CLOSURE_ID, WRITE_VERSION, closureVersion, type ClosureVersion } from '@xpscapes/scape-core/closure'

// The meaning of the entries.
export { header, type Header } from '@xpscapes/scape-core/scape/header'
export { closure, inspect, related } from '@xpscapes/scape-core/scape/inspect'
export { compatibility, playerProfile, usage } from '@xpscapes/scape-core/scape/capabilities'
export {
  FLOORS,
  REQUIRED_NODE_PQC,
  compareVersions,
  evaluateHost,
  formatVer,
  parseVersion,
  type DoctorCheck,
  type HostProbe,
} from '@xpscapes/scape-core/doctor'

// Files of a Scape folder.
export {
  CONTENT,
  EXTENSION,
  FILE_TYPES,
  NAME,
  ROOT,
  contentPath,
  readContent,
  readScape,
} from '@xpscapes/scape-core/scape/content'
export { readSelection } from '@xpscapes/scape-core/selection'
export { inventoryDirectory } from '@xpscapes/scape-core/scape/inventory'

// The live folder: session words, the history of edits and its lock.
export {
  LABEL,
  SESSION_NAMES,
  isSessionName,
  readLabel,
  summary,
  type EditRecord,
  type SessionName,
  type Via,
  type Writer,
} from '@xpscapes/scape-core/live/history'
export { LIVE_FOLDER, openLive, type Live } from '@xpscapes/scape-core/live/store'

// The live server of the player.
export { attach as attachLive, localRequest } from '@xpscapes/player/live-server.ts'
