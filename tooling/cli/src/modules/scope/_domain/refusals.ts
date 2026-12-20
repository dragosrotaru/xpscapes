import type { RootRef } from '../../../deps.ts'

/**
 * Exact refusal and warning texts for the `xpscapes scope` command family, root owner changes,
 * role-project signing, and private scope files.
 *
 * Pure module: no I/O, no clock.
 */

export const SCOPE_REFUSE = {
  // Private files
  otherRoot: (root: RootRef) =>
    `This place already has a checkpoint under the root ${root.project} ${root.branch} ${root.chain}. ` +
    'Remove its folder to start again.',
  fileFields: (path: string) => `The file ${path} has a field that this program does not know, or lacks one.`,

  // scope root
  rootHasRole: (project: string) => `${project} has a role. A root is a project without software: or registry:.`,
  headSignerIsOwner: () => 'A head signer cannot be an owner of the root.',

  // scope grant
  projectNoRole: (project: string) => `${project} has no role. Use software:<name> or registry:<name>.`,
  grantTooLong: () => 'A grant lives at most 399 days.',
  newDelegateNeedsCut: () => 'A new delegate needs --through <release id> or --none.',
  cutNotHeld: () => 'The cut must be a release of this scope that you hold.',
  grantCurrentPolicy: () => 'Grant the current policy of the team, not its first policy.',
  chainEnded: (project: string, branch: string, changeId: string) =>
    `The grants of ${project} ${branch} ended at the change ${changeId} of the root. A new grant does not start ` +
    `them again. Propose a change of owners of the root with --end ${project} ${branch} first.`,
  needsRevive: (grantId: string) =>
    `This policy had grant ${grantId}, which ended. A new grant brings back its releases after the cut. ` +
    'Remove the stolen device first, then add --revive.',
  tooManyScopes: () => 'This root has 64 live scopes. End one first.',

  // scope renew
  renewChangesOnly: () =>
    'Only the end date and wider bounds can change in a renewal. For another delegate use scope grant --through.',

  // scope revoke
  alreadyEnded: () => 'The scope is already ended.',

  // scope head
  headTooLong: () => 'A head lives at most 29 days.',
  notHeadSigner: (rootProject: string, rootBranch: string) =>
    `You are not a head signer of the root ${rootProject} ${rootBranch}.`,
  channelUnreadable: () =>
    'I cannot read the channel of the root owners. A head made from node copies can hide a revoke. I do not sign a head.',
  rootAlarm: () =>
    'The root owners approved a change of owners of the root that this computer does not hold. I do not sign a head.',
  clockSkew: () => 'The clock of this computer differs from the node clock by more than 5 minutes.',

  // scope fetch
  noNewerEvidence: (project: string, branch: string, rootLabel: string) =>
    `No node gave a newer grant or head of ${project} ${branch}. Ask the owner of ${rootLabel}, or try later.`,

  // owners propose / approve on a root place
  duplicateSlot: () => 'You approved another record at this position first.',
  tooManyInEntry: () => 'One entry holds at most 64 records.',
  renewalAfterDeviceRemoval: () =>
    'A renewal does not end the releases of the removed device. Use scope revoke --through <n>, then scope grant --revive.',
  missingHeadSigners: () => 'The change names no head signers. Every reader would stop. Add --head-signers.',
  doesNotKeepGrant: (project: string, branch: string) =>
    `The change does not keep the grant for ${project} ${branch}. To end that grant, add --end ${project} ${branch}.`,
  staleCarryTip: (tip: string, project: string, branch: string, currentTip: string) =>
    `The change carries ${tip}, but the grants of ${project} ${branch} now end in ${currentTip}. Propose the change again.`,
  brokenCarryPath: (tip: string, project: string, branch: string, fromId: string) =>
    `The change carries ${tip} of ${project} ${branch}, but the records from ${fromId} to ${tip} break the chain rules, ` +
    `cross a version of the root, or do not lead to the chain tip. Every reader would end the grants of ${project} ` +
    `${branch}. Propose the change again.`,

  // sign in a role project
  roleProjectOwnersFromGrant: () => 'A role project takes its owners from its grant.',
  liveGrantEnded: (grantId: string, project: string, branch: string, expires: string) =>
    `Grant ${grantId} for ${project} ${branch} ended on ${expires}. Readers do not accept new releases. ` +
    'Ask the root owners to renew it.',
} as const

export const SCOPE_WARN = {
  doNotSignAfterCut: (sequence: number) =>
    `The team must not sign a release after ${sequence} until the grant is anchored.`,
  manyRecordsInVersion: (project: string, branch: string, count: number, version: number) =>
    `Warning: ${project} ${branch} has ${count} of 64 records in root version ${version}. ` +
    'Propose a change of owners of the root before reaching 64.',
  grantUnder30Days: (grantId: string, project: string, branch: string, expires: string) =>
    `Warning: Grant ${grantId} for ${project} ${branch} ends on ${expires} (fewer than 30 days left). ` +
    'Ask the root owners to renew it.',
} as const
