/**
 * Every import from outside the command-line tool passes through this file. When the shared code moves, only
 * these paths change.
 */

// Canonical ordering, signatures, key logs, releases and records.
export { compareUtf8 } from '@xpscapes/protocol/canonical'
export {
  KEY_TYPES,
  SIGNER_FORM_TEXT,
  XPSCAPES_APPLICATION,
  canonicalSignature,
  fingerprint,
  hasMlDsa,
  readPublicKey,
  signatureForm,
  verifySignature,
  type Policy as SignaturePolicy,
  type Result as SignatureResult,
} from '@xpscapes/protocol/sshsig'
export {
  SUITE_ED25519,
  SUITE_MLDSA44_ED25519,
  SUITE_SK_ED25519,
  SUITE_SK_P256,
  SUITE_WEBAUTHN_SK_P256,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
  hasHardwareSuite,
  headHasHardwareDevice,
  isHardwareSuite,
  isPostQuantumSuite,
  suiteInfo,
} from '@xpscapes/protocol/suites'
export {
  KEYLOG_NAMESPACE,
  MAX_ANCHORS,
  MAX_LOG_ENTRIES,
  anchorItems,
  anchoredAt,
  commitment,
  compareLogs,
  encodeEntry,
  keyLine,
  mergeLogs,
  signerAt,
  verifyLog,
  type Anchor,
  type AnchorItem,
  type Entry,
  type Forked,
  type LogState,
  type OfferedLog,
  type Signed,
} from '@xpscapes/protocol/keylog'
export {
  MAX_RELEASE_BYTES,
  MAX_RELEASE_SIGNATURES,
  RELEASE_NAMESPACE,
  decodeRelease,
  encodeRelease,
  firstSteps,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
// The digest of the source tree of a release (`tree1`): the record, the readers of Git and of a copy.
export {
  TREE_ID,
  TREE_LIMITS,
  TreeFault,
  showPath,
  treeId,
  type TreeEntry,
  type TreeFaultCode,
} from '@xpscapes/protocol/tree'
export {
  GitReadFault,
  readBareRepository,
  readWorkTree,
  runGit,
  type CommitWalk,
  type GitReadCode,
  type GitTree,
  type GitTreeOptions,
  type TreeWalk,
} from '@xpscapes/protocol/tree-git'
export { CopyReadFault, readCopy, type CopyReadCode } from '@xpscapes/protocol/tree-folder'
export { decodeRecord, encodeRecord, recordId, type Value } from '@xpscapes/protocol/record'
export {
  MAX_HEAD_SIGNERS,
  MAX_POLICY_OWNERS,
  POLICY_ID_PREFIX,
  policyId as sharedPolicyId,
  policyOrder,
  policyProblem,
  policyRecord,
  policyStep,
  type HeadSigners,
  type PolicyContent,
} from '@xpscapes/protocol/policy'
// Changes of owners: the records, the checks and the walk from the first policy.
export {
  MAX_CARRY,
  MAX_CHANGES,
  MAX_DROP,
  MAX_FOLLOW,
  MAX_JOINS,
  MAX_RECORDS,
  MAX_RESOLVE_BYTES,
  MAX_ROTATION_BYTES,
  MAX_VERSION,
  ROTATION_NAMESPACE,
  approvedBy,
  joinAnswers,
  checkResolve,
  checkRotation,
  decodeResolve,
  decodeRotation,
  encodeResolve,
  encodeRotation,
  followPolicy,
  joinBytes,
  releaseFields,
  slotOf,
  staleCheckpoint,
  type Candidate,
  type Carry,
  type Checkpoint as WalkCheckpoint,
  type Cut,
  type Join,
  type Need,
  type PolicyResolve,
  type PolicyRotation,
  type StaleCheckpoint,
  type Step,
  type Walk,
} from '@xpscapes/protocol/rotation'
// Scopes: root bootstrap, grants, revokes, heads, walks, release checks, folder names, and checkpoint guard.
export {
  CHECKPOINT_GRANT,
  HEAD_NAMESPACE,
  ROOT_BOOTSTRAP,
  SCOPE_LIMITS,
  UNDER_ROOT,
  chainAllows,
  checkpointMoves,
  countedHeads,
  countedSigners,
  coversScope,
  decodeBootstrapHex,
  decodeGrant,
  decodeHead,
  decodeRevoke,
  delegateTeam,
  droppedEndedText,
  effectiveRegistryDeadline,
  encodeBootstrap,
  encodeGrant,
  encodeHead,
  encodeRevoke,
  folderName,
  followScope,
  headLive,
  headPlaces,
  headRank,
  holdHeads,
  holderOf,
  isScopeTime,
  keepHeads,
  loadBootstrap,
  loadBootstrapHex,
  mayKeep,
  needKey,
  noRoleText,
  noRootText,
  parseScopeTime,
  poolHeads,
  rawDelegateWalks,
  reachesThreshold,
  readerOf,
  roleNameText,
  roleOf,
  scopeApproval,
  scopeSlot,
  takeOfferedHeads,
  topHeadSigners,
  usableText,
  verifyScoped,
  type DelegateBounds,
  type Expiry,
  type HeadFile,
  type HeadScope,
  type Holder,
  type LoadedBootstrap,
  type Need as ScopeNeed,
  type Role,
  type RootBootstrap,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeCode,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRecord,
  type ScopeRevoke,
  type ScopeWalk,
  type ScopeWalkValid,
  type Segment,
  type Through,
  type WalkHead,
} from '@xpscapes/protocol/scope'
export { nodeOrigin, sameNodeOrigin } from '@xpscapes/protocol/node/address'
// The one reader of a node answer with a byte limit, which the website and the companion app use too.
export { BodyTooLarge, readBoundedBody } from '@xpscapes/protocol/node/public-api'
// The artifact entry of a software release: the download of this tool names its archive in this form.
export { cliArtifact, type SoftwareArtifact } from '@xpscapes/protocol/software'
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
export {
  MAX_BYTES,
  digest,
  fileRole,
  isPackedPath,
  pack,
  packageAgainstSource,
  playback,
  unpack,
  type Bounded,
  type PackageAgainstSource,
} from '@xpscapes/scape-core/package'
export {
  EVIDENCE_FORM,
  EVIDENCE_NOT_JSON,
  EVIDENCE_TOO_LARGE,
  MAX_CHANGE_TEXT,
  MAX_LATER_PROOFS,
  MAX_LATER_TOTAL,
  MAX_OFFERED,
  MAX_PROOF,
  MAX_TRUST_CHANGES,
  MAX_TRUST_HEADS,
  MAX_TRUST_LOGS,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  acceptedTrust,
  checkScoped,
  checkWithLater,
  evidenceRootText,
  evidenceToJson,
  keptChains,
  laterChains,
  mergeOffer,
  mergeTrust,
  officialRegistryTrust,
  openRelease,
  openScoped,
  readEvidence as readScopeEvidence,
  trustFromJson as readTrustText,
  trustFromRoot,
  trustToJson as trustText,
  type Offer,
  type Offered,
  type OfferedChange,
  type OfferedCopy,
  type OpenScopedOptions,
  type OpenScopedResult,
  type ScopeEvidence,
  type ScopeHeld,
  type ScopeProof,
  type Trust as CheckedTrust,
  type TrustFile,
} from '@xpscapes/scape-core/proof'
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
export { CLOSURE_ID } from '@xpscapes/scape-core/closure'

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
