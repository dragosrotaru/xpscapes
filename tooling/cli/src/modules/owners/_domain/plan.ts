import {
  SUITE_MLDSA44_ED25519,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
  type Cut,
} from '../../../deps.ts'
import { EXIT } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'

/**
 * The pure parts of `xpscapes owners`: the plain words that a person reads before a key signs, the notes, and
 * each refusal (docs/tooling/cli.md, 'Change the owners') as data. Each text of a record, a name or a file passes
 * through `plain()` here or in the caller, so a file that anyone can write cannot write over a line of the terminal.
 */

/** A refusal: the exact text and the exit code. Nothing is written before it. */
export type Refusal = { text: string; exit: number }

const refusal = (text: string, exit: number = EXIT.failed): Refusal => ({ text, exit })

/** The short form of a statement ID in the plain words: `stmt1:4f2a…`. */
export const shortId = (id: string) => id.slice(0, id.indexOf(':') + 5) + '…'

/** A release as the texts name it: `release 12 (stmt1:…)`, or `none` when there is no release. */
export const releaseText = (release: { id: string; sequence: number } | null | undefined) =>
  release ? `release ${release.sequence} (${release.id})` : 'none'

/** The refusals of `xpscapes owners`, with their exact texts. A text holds only IDs, numbers and plain names. */
export const REFUSE = {
  openAtThreshold: (version: number, file: string) =>
    refusal(
      `A change of owners for version ${version} is open: ${plain(file)}. Finish it, or drop it with xpscapes owners drop.`,
    ),
  notOwner: () => refusal('You are not an owner of this project. Only an owner can propose a change.'),
  notContact: (person: string) => refusal(`Add ${person} as a contact first: xpscapes contact add.`),
  samePolicy: () => refusal('The change gives the same owners, threshold and suites. Nothing changes.', EXIT.usage),
  allMustSign: () =>
    refusal('Each owner would have to sign each release. Add --all-must-sign if you want that.', EXIT.usage),
  noSuiteDevice: (name: string, suite: string) =>
    refusal(
      `The owner ${name} has no device of the type ${plain(suite)}. They must add one first: ` +
        'xpscapes rotate --key <path>.',
    ),
  tooLarge: (fit: number) => refusal(`At most ${fit} new owners with these keys fit in one change. Split it.`),
  tip: (accepted: string, where: string, found: string) =>
    refusal(
      `Your last accepted release is ${accepted}, ${where} has ${found}. Run xpscapes verify --accept on the ` +
        'last release first.',
    ),
  notNewOwner: () => refusal('You are not a new owner in this change.'),
  joinSuite: (suite: string) =>
    refusal(
      `The next policy needs a signature of the type ${plain(suite)}. Add a device of that type first: ` +
        'xpscapes rotate --key <path>.',
    ),
  headChanged: () =>
    refusal('Your key log changed after you joined. Join again from the start: ask for a new proposal.'),
  otherBranch: (branch: string, folder: string) =>
    refusal(`This change of owners is for branch ${plain(branch)}. This folder is branch ${plain(folder)}.`),
  notJoined: (name: string) =>
    refusal(`The new owner ${name} has not joined yet. Send them the file. Approve when each new owner joined.`),
  notBeforeOwner: () => refusal('You are not an owner of the policy before the change. Only those owners approve it.'),
  /**
   * `approve` of a resolve by a person who is in no group of step 4 of `checkResolve` and of the exception of rule
   * L2 (docs/packages/protocol/policy-change.md): no owner before, and no owner of the next policy of the kept change
   * or of a change that the resolve drops.
   */
  notResolveOwner: () =>
    refusal(
      'You are not an owner before this resolve record, and no change that it keeps or drops names you as an ' +
        'owner. Only those persons approve it.',
    ),
  approvedOther: (version: number, other: string, drop: string) =>
    refusal(
      `You approved another change of owners for version ${version}: ${other}. Only your first approval counts. ` +
        `Drop it first: xpscapes owners drop ${plain(drop)}.`,
    ),
  inForce: (id: string, version: number) =>
    refusal(`Change ${id} is in force for version ${version}. Propose a change for version ${version + 1}.`),
  /**
   * The exception of rule L2: a resolve excuses the first approval only when it reaches its threshold in
   * each group that it needs. The last sentence names the owners who must still approve it (a choice: the table
   * gives no words for it).
   */
  resolveShort: (resolve: string, other: string, count: number, threshold: number, waiting: string) =>
    refusal(
      `The resolve record ${resolve} drops ${other}, with ${count} of ${threshold} approvals. Approve this change ` +
        `when it has ${threshold}. It still needs the approval of: ${waiting}.`,
    ),
  twoInBatch: (version: number) =>
    refusal(`These files hold two changes of owners for version ${version}. Approve one.`),
  notAfterTop: () =>
    refusal('This change does not come after the last accepted release. Drop it and propose it again.'),
  /** `where`: the node, or (a choice) the owners file that holds the newer copy; `node` is then `<node>`. */
  newerHead: (where: string, node: string) =>
    refusal(
      `Your key log has a newer entry on ${plain(where)}. Fetch it first: xpscapes rotate --fetch ${plain(node)}.`,
    ),
  forkedHead: (at: number, node: string, others: boolean) =>
    refusal(
      `Another copy of your key log differs from entry ${at}, and the nodes keep that copy. Continue it: ` +
        `xpscapes rotate --fetch ${plain(node)} replaces your local log with it; your entries from entry ${at} on ` +
        'this computer are lost, so approve those changes again.' +
        (others ? ' Tell the other owners.' : ''),
    ),
  logFull: (entries: number) =>
    refusal(`Your key log is almost full (${entries} of 128 entries). Keep the last entries to replace a lost device.`),
  noConflict: () => refusal('The owners did not make two changes with one version. There is nothing to choose.'),
  notRival: (version: number, ids: readonly string[]) =>
    refusal(`This change is not one of the changes of version ${version}: ${ids.join(', ')}.`),
  twoPicks: (trust: string, mine: string, version: number) =>
    refusal(
      `Your trust file follows ${trust} and this computer follows ${mine}. Remove one: xpscapes owners follow ` +
        `--none ${version}, or edit the trust file.`,
    ),
} as const

/** The text of `approve` when this person anchored each record already (exit 0, no touch). */
export const APPROVED_ALREADY = 'You approved this change already.'
/** The warning of `propose` when an open change is below its threshold. */
export const RIVAL_WARNING = 'This makes a rival change. If both reach the threshold, every reader stops.'
/** The last line of `join`. */
export const JOIN_END = 'This shows that you take part. Only the owners before can approve the change.'
/** The words of `owners follow` before it writes. */
export const CHANNEL =
  'You choose which owners this computer accepts for this project. Ask the person who gave you this Scape, or ' +
  'an owner who approved one of them, on a channel that you trust.'
export const RESET_AFTER = 'Then run xpscapes verify --reset.'
export const stopsAgain = (version: number) => `Version ${version} stops again until you choose.`

/** The last line of `approve`: one entry, the same devices, and the recovery key that stays or changes. */
export function approveEnd(newRecovery: boolean): string {
  return (
    'This adds one entry to your key log. Your devices do not change. ' +
    (newRecovery ? 'Your recovery key changes to the keys of --recovery.' : 'Your recovery key stays the same.')
  )
}

/** Where a change starts: the sentence of the second line of the plain words. */
export function startText(cut: Cut): string {
  // Choice: the layout (cli.md, 'What each owner sees before a key signs') shows only a cut after a release; a cut at
  // release 0 has no release before.
  if (cut.effectiveAfter === null) return 'It starts at release 0. No release comes before it.'
  return `It starts at release ${cut.from}, after release ${cut.from - 1} (${shortId(cut.effectiveAfter)}).`
}

/** A policy in the plain words: `2 of A, B`. */
export const ownersText = (policy: { owners: readonly string[]; threshold: number }, name: (id: string) => string) =>
  `${policy.threshold} of ${policy.owners.map(name).join(', ')}`

/** The facts of one change that the plain words show. Each person is an ID; `name` gives the plain name. */
export type ChangeView = {
  project: string
  branch: string
  /** The version of the next policy. */
  version: number
  cut: Cut
  before: { owners: readonly string[]; threshold: number }
  after: { owners: readonly string[]; threshold: number }
  /**
   * For each new owner: `true` when the joins pass checks 8 to 10 of `checkRotation`, else the reason of the check
   * that fails. 'joined: yes' shows only for `true`.
   */
  joined: (person: string) => true | string
  /** The owners of the policy before whose approval counts now. */
  approvers: readonly string[]
  /** The owner who approves now: an approver's own rival never counts (L2), so the first note leaves them out. */
  approving?: string
  /** The warnings of `policyStep`. */
  warnings: readonly string[]
}

/**
 * The notes (cli.md, 'What each owner sees before a key signs'). Removed owners who did not approve and are a threshold
 * of the policy before can make a rival later. A threshold that equals the number of owners locks the owners when one
 * recovery key is lost. Choice: the second note is for two or more owners; one owner always signs each release.
 */
export function notes(view: ChangeView, name: (id: string) => string): string[] {
  const out: string[] = []
  const removed = view.before.owners.filter((owner) => !view.after.owners.includes(owner))
  const silent = removed.filter((owner) => !view.approvers.includes(owner) && owner !== view.approving)
  if (silent.length && silent.length >= view.before.threshold)
    out.push(
      `${silent.map(name).join(', ')} can make a rival change at any later time. Then each reader stops until ` +
        'its person chooses a change.',
    )
  if (view.after.owners.length >= 2 && view.after.threshold === view.after.owners.length)
    out.push('Each owner must sign each release. One lost recovery key locks the owners for ever.')
  return out
}

/** 'yes.', or 'no.' and the reason of the check of the joins in one line. */
const joinedWords = (answer: true | string) => (answer === true ? 'yes.' : `no. ${plain(answer, 600)}`)

/** The column where `Owners after` starts in the third line of the plain words. */
const AFTER_COLUMN = 36

/**
 * The plain words of a change before a key signs (cli.md, 'What each owner sees before a key signs'), without
 * the last line:
 *
 *   Change of owners for project <project>, branch <branch>
 *     Version 1 → 2. It starts at release 13, after release 12 (stmt1:4f2a…).
 *     Owners before: 2 of A, B          Owners after: 2 of A, C
 *     B is no longer an owner. C is a new owner. C joined: yes.
 *     Approved so far: 0 of 2.   Warning: <each warning>
 *
 * Each further warning gets a line of its own.
 */
export function changeBlock(view: ChangeView, name: (id: string) => string): string[] {
  const before = `  Owners before: ${ownersText(view.before, name)}`
  const removed = view.before.owners.filter((owner) => !view.after.owners.includes(owner))
  const added = view.after.owners.filter((owner) => !view.before.owners.includes(owner))
  const who = [
    ...removed.map((owner) => `${name(owner)} is no longer an owner.`),
    ...added.map((owner) => `${name(owner)} is a new owner. ${name(owner)} joined: ${joinedWords(view.joined(owner))}`),
  ]
  const warnings = [...view.warnings, ...notes(view, name)].map((warning) => plain(warning, 2000))
  const approved = `  Approved so far: ${view.approvers.length} of ${view.before.threshold}.`
  return [
    `Change of owners for project ${plain(view.project)}, branch ${plain(view.branch)}`,
    `  Version ${view.version - 1} → ${view.version}. ${startText(view.cut)}`,
    before.padEnd(Math.max(AFTER_COLUMN, before.length + 2)) + `Owners after: ${ownersText(view.after, name)}`,
    '  ' + (who.length ? who.join(' ') : 'The owners stay the same.'),
    warnings.length ? `${approved}   Warning: ${warnings[0]}` : approved,
    ...warnings.slice(1).map((warning) => `  Warning: ${warning}`),
  ]
}

/**
 * The role in which a person approves a resolve record: an owner of the policy before it, an owner of the next
 * policy of the change that it keeps, or of a change that it drops (step 4 of `checkResolve`
 * and the exception of rule L2).
 */
export type ResolveRole = { as: 'before' } | { as: 'kept'; id: string } | { as: 'dropped'; id: string }

/** The line of the plain words that says the role of the person who approves a resolve record. */
export function roleText(role: ResolveRole): string {
  if (role.as === 'before') return 'You approve as an owner before the change.'
  if (role.as === 'kept') return `You approve as an owner that the kept change ${plain(role.id)} names.`
  return `You approve as an owner that the dropped change ${plain(role.id)} names.`
}

/** The plain words of a resolve record before a key signs, without the last line. */
export function resolveBlock(view: {
  project: string
  branch: string
  version: number
  keep: string | null
  drop: readonly string[]
  count: number
  threshold: number
  role: ResolveRole
}): string[] {
  return [
    `Resolve record for project ${plain(view.project)}, branch ${plain(view.branch)}`,
    `  Version ${view.version}. It drops: ${view.drop.map((id) => plain(id)).join(', ')}. ` +
      (view.keep === null ? 'It keeps no change.' : `It keeps: ${plain(view.keep)}.`),
    `  Approved so far by the owners before: ${view.count} of ${view.threshold}.`,
    `  ${roleText(view.role)}`,
  ]
}

function signatureSize(type: string): number {
  switch (type) {
    case SUITE_MLDSA44_ED25519:
      // ML-DSA-44 (2 420 bytes) and Ed25519 (64 bytes), with framing margin.
      return 2420 + 64 + 64
    case SUITE_XPS_MLDSA65_ED25519:
      // ML-DSA-65 (3 309 bytes) and Ed25519 (64 bytes), with framing margin.
      return 3309 + 64 + 64
    case SUITE_XPS_SLHDSA_SHAKE_192S:
      // SLH-DSA-SHAKE-192s (16 224 bytes), with framing margin.
      return 16224 + 64
    default:
      // Classical suites (Ed25519, P-256, FIDO2 SK) give at most ~80 bytes, with framing margin.
      return 160
  }
}

/** The rough size of an armored SSHSIG of a key: the blob of the key, the signature and the frame, in base64. */
function armorSize(type: string, keyBlobBytes: number): number {
  const signature = signatureSize(type)
  // The frame: magic, namespace, reserved, hash algorithm and the length fields.
  const blob = keyBlobBytes + signature + 2 * type.length + 128
  const base64 = Math.ceil(blob / 3) * 4
  return base64 + Math.ceil(base64 / 70) + 64
}

/**
 * The size of the joins of one new owner, with a margin: a key line and an armored signature for each suite. The
 * caller adds it to the size of the proposal. `keys` holds the `.pub` line of the device for each suite.
 */
export function joinSize(keys: readonly string[]): number {
  let size = 0
  for (const line of keys) {
    const space = line.indexOf(' ')
    const type = line.slice(0, space)
    const blob = Math.floor(((line.length - space - 1) * 3) / 4)
    // The person, the head, the key line and the signature, with the frame of csexp1.
    size += 2 * 80 + line.length + armorSize(type, blob) + 64
  }
  return size
}

/**
 * The number of new owners, in their order, whose joins fit in `limit` bytes after the proposal. `sizes` gives the
 * joins of each new owner.
 */
export function fitting(proposal: number, sizes: readonly number[], limit: number): number {
  let total = proposal
  let fit = 0
  for (const size of sizes) {
    total += size
    if (total > limit) break
    fit++
  }
  return fit
}
