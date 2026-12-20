import { dirname } from 'node:path'
import {
  FLOORS,
  compareVersions,
  compatibility,
  evaluateHost,
  formatVer,
  inspect,
  parseVersion,
  playerProfile,
  roleOf,
  type Header,
  type HostProbe,
} from '../../../deps.ts'
import { policyId, type Project } from '../../scape/_schemas/project.ts'
import { RAW_BYTES } from '../../release/_domain/release.ts'
import { plain } from '../../shared/_domain/plain.ts'

/**
 * The rules of `xpscapes doctor`. Each function takes facts that a service read and gives rows. Nothing here
 * reads a file or starts a program.
 */

export type Group = 'host' | 'identity' | 'scape'
export type Status = 'ok' | 'warn' | 'fail'

export type Check = {
  group: Group
  id: string
  subject: string
  status: Status
  detail: string
  found?: string
  minimum?: string
}

export type Summary = { ok: boolean; warnings: number; failures: number; checks: Check[] }

/** A fact that a service read, or the reason that it cannot read it. */
export type Read<T> = { value: T } | { fault: string }

/** What the probe of this computer finds. The shared host rules take the first part. */
export type ComputerProbe = HostProbe & {
  /** The `ssh-keygen` that the tool signs with, and the version of the `ssh` in the same folder. */
  sshKeygen: Read<{ path: string; version: string | null }>
  /** The `ssh` in `PATH`. */
  ssh: string | null
  /** True when this Node can check an ML-DSA signature. */
  mlDsa: boolean
}

export type KeyFact = {
  role: 'primary' | 'backup' | 'pq'
  path: string
  /** The public part of the key, or the reason that the tool cannot read it. */
  key: Read<{ line: string; type: string; hardware: boolean; application?: string }>
}

export type IdentityFacts =
  | { state: 'none' }
  | { state: 'refused'; reason: string }
  | {
      state: 'loaded'
      person: string
      label: string
      entries: number
      /** The number of recovery keys that the head of the key log commits to. */
      recovery: number
      /** The device keys at the head of the key log, as `.pub` lines. */
      devices: string[]
      keys: KeyFact[]
      /** The number of entries that anchor a record and that a recovery key FILE signed (not a hardware key). */
      fileApprovals: number
    }

/** The changes of owners of a Scape folder (docs/tooling/cli.md, 'After the change', `doctor`). */
export type OwnersFacts = {
  /** The owners files that cannot be read. */
  problems: { file: string; reason: string }[]
  /** The owners files whose record is not of this branch, and those that carry a log that is not offered. */
  strangers: { file: string; belongs: boolean; reason: string }[]
  /**
   * The texts of rule L1 (docs/packages/protocol/policy-change.md) for copies of a key log that differ. Each one names
   * the file of the copy.
   */
  forked: string[]
  walk: { status: 'valid' } | { status: 'conflict' | 'cannot-verify' | 'invalid'; reason: string }
  /** The top step of the walk, or the last step before a conflict. */
  top?: { version: number; owners: string[]; threshold: number }
  /** Each open change, and the last accepted release when it is at or past the cut of the change. */
  open: { name: string; from: number; accepted?: number }[]
  /** The IDs of `follow.json` that no conflict of the walk uses. */
  unused: string[]
}

export type ScapeFacts = {
  root: string
  header: Read<Header>
  content: Read<{ texts: Record<string, string>; assets: string[] }>
  plugins: boolean
  /** The files that a package leaves out, as paths from the root. */
  leftOut: Read<string[]>
  project: Read<Project | undefined>
  git: RepoFact
  /** The changes of owners, or nothing when the project has no policy yet. */
  owners?: Read<OwnersFacts>
}

/** The Git repository of a Scape folder, as `xpscapes sign` needs it. */
export type RepoFact =
  | { state: 'missing' }
  | { state: 'none' }
  | { state: 'nested'; top: string }
  | { state: 'empty' }
  /** A refusal of `xpscapes sign` (S1 to S5, S7 to S10): its text. */
  | { state: 'error'; reason: string }
  | {
      state: 'ok'
      /** The source tree of the last commit, as `xpscapes sign` names it. */
      sourceTree: string
      /** Each difference of the folder or the index with the last commit: `<word> <path>`, as `xpscapes sign` shows it. */
      dirty: string[]
      /** True when the clone is partial (`git clone --filter`). */
      partial: boolean
    }

const has = <T>(read: Read<T>): read is { value: T } => 'value' in read

const HYBRID = 'ssh-mldsa44-ed25519'
/** A key log holds at most 128 entries for all projects of the person. */
const MAX_ENTRIES = 128
/** `owners approve` refuses at this number of entries: two entries stay to replace a lost device. */
const ALMOST_FULL = 126
const keyType = (line: string) => line.slice(0, line.indexOf(' ') < 0 ? line.length : line.indexOf(' '))
const isHardware = (type: string) => type.startsWith('sk-')
const isHybrid = (type: string) => type.startsWith(HYBRID)

/** Rows of the shared host rules for programs that xpscapes never starts. */
const NOT_USED = new Set(['git-lfs', 'rustc'])
/** `xpscapes sign` and `verify --source` refuse an older Git (S10, V19): 2.44 is the first with `--no-lazy-fetch`. */
const GIT_FOR_SOURCE = [2, 44, 0] as const

/**
 * The row of Git: the security floor of the shared rules, and the version that the reader of the source tree needs.
 * Below 2.44, `xpscapes sign` refuses: a failure when this computer has an identity, else a warning.
 */
function gitRow(row: Check, probe: ComputerProbe, identity: boolean): Check {
  const found = parseVersion(probe.git)
  if (!found || compareVersions(found, GIT_FOR_SOURCE) >= 0) return row
  return {
    ...row,
    status: identity ? 'fail' : 'warn',
    detail:
      `This tool needs Git 2.44 or later. This computer has Git ${formatVer(found)}. xpscapes sign and ` +
      'xpscapes verify --source read the source tree with Git.',
  }
}

/**
 * The rows of this computer: the shared host rules, the `ssh-keygen` of the tool and ML-DSA. With an identity on
 * this computer, no `ssh-keygen` is a failure: xpscapes cannot sign without it.
 */
export function hostChecks(probe: ComputerProbe, identity = false): Check[] {
  const shared = evaluateHost(probe).checks.filter((check) => !NOT_USED.has(check.id))
  const rows: Check[] = shared.map((check) => ({
    group: 'host',
    id: check.id,
    subject: check.tool,
    status: check.status,
    detail: check.detail,
    ...(check.found === null ? {} : { found: check.found }),
    minimum: check.minimum,
  }))
  const git = rows.findIndex((row) => row.id === 'git')
  if (git >= 0) rows[git] = gitRow(rows[git]!, probe, identity)
  rows.push(keygenCheck(probe, identity))
  rows.push({
    group: 'host',
    id: 'ml-dsa',
    subject: 'Post-quantum signatures',
    status: probe.mlDsa ? 'ok' : 'fail',
    detail: probe.mlDsa
      ? 'This Node can check an ML-DSA signature.'
      : 'This Node cannot check a post-quantum signature. Use Node 24.7 or later.',
    minimum: '24.7.0',
  })
  return rows
}

function keygenCheck(probe: ComputerProbe, identity: boolean): Check {
  const minimum = formatVer(FLOORS.openssh)
  const row = (status: Status, detail: string, found?: string): Check => ({
    group: 'host',
    id: 'ssh-keygen',
    subject: 'ssh-keygen',
    status,
    detail,
    ...(found === undefined ? {} : { found }),
    minimum,
  })
  if (!has(probe.sshKeygen))
    return row(identity ? 'fail' : 'warn', `${probe.sshKeygen.fault} xpscapes cannot sign without it.`)
  const { path, version } = probe.sshKeygen.value
  const parsed = parseVersion(version)
  const notes: string[] = [`xpscapes signs with ${path}.`]
  let status: Status = 'ok'
  if (!parsed) {
    status = 'warn'
    notes.push('No ssh is in the same folder, so its version is not known.')
  } else if (compareVersions(parsed, FLOORS.openssh) < 0) {
    status = 'warn'
    notes.push(`Its version is ${formatVer(parsed)}. Install OpenSSH ${minimum} or later.`)
  } else notes.push(`Its version is ${formatVer(parsed)}.`)
  if (probe.ssh !== null && dirname(probe.ssh) !== dirname(path)) {
    status = 'warn'
    notes.push(
      `ssh comes from ${dirname(probe.ssh)}, and ssh-keygen comes from ${dirname(path)}. Their versions can differ. Put one folder first in PATH.`,
    )
  }
  return row(status, notes.join(' '), parsed ? formatVer(parsed) : undefined)
}

const ROLES = { primary: 'Primary key', backup: 'Backup key', pq: 'Post-quantum key' } as const

function identityRow(id: string, subject: string, status: Status, detail: string): Check {
  return { group: 'identity', id, subject, status, detail }
}

function scapeRow(id: string, subject: string, status: Status, detail: string): Check {
  return { group: 'scape', id, subject, status, detail }
}

/** The rows of the identity of the person. With `scape`, a Scape is checked, and no identity is a failure. */
export function identityChecks(facts: IdentityFacts, scape = false): Check[] {
  if (facts.state === 'none')
    return [
      scape
        ? identityRow('identity', 'Identity', 'fail', 'No identity yet. xpscapes sign needs one. Run xpscapes init.')
        : identityRow('identity', 'Identity', 'warn', 'No identity yet. Run xpscapes init.'),
    ]
  if (facts.state === 'refused') return [identityRow('identity', 'Identity', 'fail', facts.reason)]
  const rows: Check[] = [
    identityRow('person', 'Person', 'ok', `${facts.person} (${facts.label}).`),
    identityRow(
      'keylog',
      'Key log',
      facts.entries >= ALMOST_FULL ? 'warn' : 'ok',
      `${facts.entries} ${facts.entries === 1 ? 'entry' : 'entries'}. Each one is valid. ` +
        `${MAX_ENTRIES - facts.entries} of ${MAX_ENTRIES} entries are left.` +
        (facts.entries >= ALMOST_FULL
          ? ` Your key log is almost full (${facts.entries} of ${MAX_ENTRIES} entries). Keep the last entries to replace a lost device.`
          : ''),
    ),
    identityRow(
      'recovery',
      'Recovery keys',
      'ok',
      `The key log commits to ${facts.recovery} recovery ${facts.recovery === 1 ? 'key' : 'keys'}.`,
    ),
  ]
  if (facts.fileApprovals)
    rows.push(
      identityRow(
        'recovery-file',
        'Recovery key',
        'warn',
        `${facts.fileApprovals} ${facts.fileApprovals === 1 ? 'approval' : 'approvals'} of a change of owners ` +
          'used a recovery key file, not a hardware key. This approval used a key file: no touch proved it.',
      ),
    )
  let signing = 0
  for (const fact of facts.keys) {
    const subject = ROLES[fact.role]
    if (!has(fact.key)) {
      rows.push(identityRow('key-' + fact.role, subject, 'fail', fact.key.fault))
      continue
    }
    const key = fact.key.value
    const notes: string[] = []
    let status: Status = 'ok'
    const kind = key.hardware ? 'a hardware key' : isHybrid(key.type) ? 'a hybrid post-quantum key' : 'a software key'
    notes.push(`${fact.path}.pub is ${kind} (${key.type}).`)
    if (facts.devices.includes(key.line)) {
      signing++
      notes.push('It is a device at the head of the key log.')
    } else {
      status = 'warn'
      notes.push('It is not a device at the head of the key log, so xpscapes does not sign with it.')
    }
    if (key.hardware) notes.push(`Its application is ${key.application}.`)
    rows.push(identityRow('key-' + fact.role, subject, status, notes.join(' ')))
  }
  if (signing === 0)
    rows.push(
      identityRow(
        'signing-key',
        'Signing key',
        'fail',
        'No key file of the identity is a device at the head of the key log. Check the key paths in identity/config.json.',
      ),
    )
  const types = facts.devices.map(keyType)
  const software = types.filter((type) => !isHardware(type) && !isHybrid(type))
  rows.push(
    software.length
      ? identityRow(
          'software-device',
          'Device keys',
          'warn',
          `${software.length} device ${software.length === 1 ? 'key is a software key' : 'keys are software keys'} (${software.join(', ')}). Such a key can sign with no person present. Use a hardware key.`,
        )
      : identityRow('software-device', 'Device keys', 'ok', 'Each device key is a hardware key or a hybrid key.'),
  )
  rows.push(
    types.some(isHybrid)
      ? identityRow('hybrid-device', 'Post-quantum device', 'ok', 'A device key is a hybrid key.')
      : identityRow(
          'hybrid-device',
          'Post-quantum device',
          'warn',
          'No device key is a hybrid key. Your releases then have no post-quantum signature.',
        ),
  )
  return rows
}

const MAX_LISTED = 8

function listed(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_LISTED).join(', ')
  return paths.length > MAX_LISTED ? `${shown} and ${paths.length - MAX_LISTED} more` : shown
}

/** The rows of the changes of owners of a Scape folder (cli.md, 'After the change', `doctor`). */
function ownersRows(owners: OwnersFacts): Check[] {
  const rows: Check[] = []
  for (const problem of owners.problems) rows.push(scapeRow('owners-file', problem.file, 'fail', problem.reason))
  for (const one of owners.strangers)
    rows.push(
      scapeRow(
        'owners-file',
        one.file,
        'warn',
        one.belongs
          ? `releases/${one.file} gives no key log of a person: ${one.reason}`
          : `releases/${one.file} does not belong to this branch: ${one.reason} Remove it.`,
      ),
    )
  for (const text of owners.forked) rows.push(scapeRow('forked', 'Key log copies', 'warn', text))
  const walk = owners.walk
  if (walk.status === 'valid') {
    const top = owners.top!
    rows.push(
      scapeRow(
        'owners',
        'Changes of owners',
        'ok',
        top.version === 1
          ? 'The owners never changed.'
          : `The owners changed ${top.version - 1} ${top.version === 2 ? 'time' : 'times'}: version ${top.version}.`,
      ),
    )
  } else
    rows.push(scapeRow('owners', 'Changes of owners', walk.status === 'cannot-verify' ? 'warn' : 'fail', walk.reason))
  for (const open of owners.open) {
    rows.push(scapeRow('open-change', open.name, 'warn', `A change of owners is open: ${open.name}.`))
    if (open.accepted !== undefined)
      rows.push(
        scapeRow(
          'stale-cut',
          open.name,
          'warn',
          `The change starts at release ${open.from}, and you accepted release ${open.accepted} already. It is ` +
            'stale: drop it with xpscapes owners drop, then propose it again.',
        ),
      )
  }
  for (const id of owners.unused)
    rows.push(
      scapeRow(
        'follow',
        'follow.json',
        'warn',
        `You follow ${id}, but it is not used: no conflict of the walk has it as a rival. Remove it with xpscapes owners follow --none <version>.`,
      ),
    )
  return rows
}

/** The rows of a Scape folder. A fault instead of facts means that the folder is no Scape. */
export function scapeChecks(facts: Read<ScapeFacts>, person?: string): Check[] {
  if (!has(facts)) return [scapeRow('scape', 'Scape', 'fail', facts.fault)]
  const scape = facts.value
  const rows: Check[] = []
  if (has(scape.header))
    rows.push(
      scapeRow('header', 'scape.pal', 'ok', `${scape.header.value.title}, in language ${scape.header.value.language}.`),
    )
  else rows.push(scapeRow('header', 'scape.pal', 'fail', scape.header.fault))

  if (has(scape.content)) {
    const { texts, assets } = scape.content.value
    const entries = Object.keys(texts).length
    rows.push(scapeRow('content', 'content/', 'ok', `${entries} entries and ${assets.length} media files.`))
    let clean = true
    for (const entry of Object.values(inspect(texts, {}, assets).entries)) {
      if (entry.fault !== undefined) {
        clean = false
        rows.push(scapeRow('entry', entry.name, 'fail', entry.fault))
      } else if (entry.missing.length) {
        clean = false
        rows.push(
          scapeRow(
            'entry',
            entry.name,
            'fail',
            `It reads ${entry.missing.join(', ')}, which is not here. xpscapes sign refuses it without --allow-faults.`,
          ),
        )
      }
    }
    if (clean) rows.push(scapeRow('entries', 'Entries', 'ok', 'Each entry reads with no fault.'))
  } else rows.push(scapeRow('content', 'content/', 'fail', scape.content.fault))

  if (has(scape.header)) {
    const { missing } = compatibility(scape.header.value, playerProfile('full'))
    for (const operation of missing)
      rows.push(scapeRow('operation', operation, 'fail', 'The player does not have this operation.'))
    if (!missing.length)
      rows.push(scapeRow('operations', 'Operations', 'ok', 'The player has each operation that scape.pal requires.'))
  }

  if (scape.plugins)
    rows.push(
      scapeRow('plugins', 'plugins/', 'warn', 'Own operations cannot travel in a package. The stock operations play.'),
    )

  if (has(scape.leftOut)) {
    const paths = scape.leftOut.value
    rows.push(
      scapeRow(
        'left-out',
        'Files left out',
        'ok',
        paths.length
          ? `The package leaves out ${paths.length} ${paths.length === 1 ? 'file' : 'files'}: ${listed(paths)}.`
          : 'The package leaves out no file.',
      ),
    )
  } else rows.push(scapeRow('left-out', 'Files left out', 'fail', scape.leftOut.fault))

  if (!has(scape.project)) rows.push(scapeRow('project', 'xpscapes.json', 'fail', scape.project.fault))
  else if (scape.project.value === undefined)
    rows.push(
      scapeRow(
        'project',
        'xpscapes.json',
        'fail',
        'There is no project file. xpscapes sign needs it. Run xpscapes new --here.',
      ),
    )
  else {
    const { project, branch } = scape.project.value
    // The owner row uses the owners of the TOP step of the walk, else the first policy.
    const top = scape.owners && has(scape.owners) ? scape.owners.value.top : undefined
    const policy =
      scape.project.value.policy && top ? { ...scape.project.value.policy, ...top } : scape.project.value.policy
    if (!policy)
      rows.push(
        scapeRow(
          'project',
          'xpscapes.json',
          'ok',
          roleOf(project) !== null
            ? `${project}, branch ${branch}. Role project: owners come from its grant.`
            : `${project}, branch ${branch}. The first xpscapes sign writes the owners.`,
        ),
      )
    else if (policyId(scape.project.value.policy!) !== policy.id)
      rows.push(
        scapeRow(
          'project',
          'xpscapes.json',
          'fail',
          `${project}, branch ${branch}. The ownership policy was changed by hand: its ID is not the hash of its content. Put the old content back.`,
        ),
      )
    else if (person !== undefined && !policy.owners.includes(person))
      rows.push(
        scapeRow(
          'project',
          'xpscapes.json',
          'fail',
          `${project}, branch ${branch}. The owners do not include you, so xpscapes sign refuses to approve a release.`,
        ),
      )
    else
      rows.push(
        scapeRow(
          'project',
          'xpscapes.json',
          'ok',
          `${project}, branch ${branch}. ${policy.threshold} of ${policy.owners.length} owners approve a release.`,
        ),
      )
  }

  if (scape.owners)
    rows.push(
      ...(has(scape.owners)
        ? ownersRows(scape.owners.value)
        : [scapeRow('owners', 'Changes of owners', 'fail', scape.owners.fault)]),
    )
  rows.push(repositoryRow(scape.git), ...partialRow(scape.git))
  return rows
}

const repositoryFail = (detail: string) => scapeRow('repository', 'Git repository', 'fail', detail)

/** The row of the Git repository. Each state that `xpscapes sign` refuses is a failure. */
function repositoryRow(git: RepoFact): Check {
  switch (git.state) {
    case 'missing':
      return repositoryFail(
        'Git is not installed. xpscapes sign names a commit as the source of a release. Install Git.',
      )
    case 'none':
      return repositoryFail(
        'The Scape is in no Git repository. xpscapes sign needs a commit. Run git init, git add -A and git commit.',
      )
    case 'nested':
      return repositoryFail(
        `The Scape is in the Git repository at ${git.top}, which holds more than the Scape. xpscapes sign needs a repository of the Scape folder. Move the Scape out of that repository, then run git init in its folder.`,
      )
    case 'empty':
      return repositoryFail(
        'The repository has no commit yet. xpscapes sign needs a commit. Run git add -A and git commit.',
      )
    case 'error':
      return repositoryFail(git.reason)
    case 'ok': {
      const count = git.dirty.length
      if (count)
        return repositoryFail(
          `The folder does not hold the last commit as it is (${count} ${count === 1 ? 'path' : 'paths'}): ` +
            `${listed(git.dirty)}. Commit these files, or sign with --allow-dirty. ${RAW_BYTES}`,
        )
      return scapeRow(
        'repository',
        'Git repository',
        'ok',
        `The Scape has its own Git repository. The folder holds the last commit as it is. Its source tree is ${git.sourceTree}.`,
      )
    }
  }
}

/**
 * The row of a partial clone (`git clone --filter`). `xpscapes sign` reads each object of the commit and never
 * fetches one: it works while the clone holds them all, and refuses (S4) when one is missing.
 */
function partialRow(git: RepoFact): Check[] {
  if (git.state !== 'ok' || !git.partial) return []
  return [
    scapeRow(
      'partial-clone',
      'Partial clone',
      'warn',
      'This is a partial clone (git clone --filter). xpscapes sign never fetches an object: it signs now, because ' +
        'the clone holds each object of the last commit, but a later commit can miss one. Make a full clone with no --filter.',
    ),
  ]
}

export function summarize(checks: Check[]): Summary {
  const warnings = checks.filter((check) => check.status === 'warn').length
  const failures = checks.filter((check) => check.status === 'fail').length
  return { ok: failures === 0, warnings, failures, checks }
}

/** 1 when a check fails. With `strict`, also 1 when a check warns. */
export function exitCode(summary: Summary, strict: boolean): number {
  return summary.failures > 0 || (strict && summary.warnings > 0) ? 1 : 0
}

const HEADINGS: Record<Group, string> = { host: 'This computer', identity: 'Your identity', scape: 'This Scape' }
const LABELS: Record<Status, string> = { ok: 'PASS', warn: 'WARN', fail: 'FAIL' }

/** The lines for a person: the rows under their group, then the summary. */
export function lines(summary: Summary): string[] {
  const out: string[] = []
  for (const group of Object.keys(HEADINGS) as Group[]) {
    const rows = summary.checks.filter((check) => check.group === group)
    if (!rows.length) continue
    if (out.length) out.push('')
    out.push(HEADINGS[group])
    for (const check of rows) {
      const values = [
        ...(check.found === undefined ? [] : ['found ' + check.found]),
        ...(check.minimum === undefined ? [] : ['minimum ' + check.minimum]),
      ]
      const suffix = values.length ? ` (${values.join(', ')})` : ''
      // Names of files and entries come from the folder: a control character in them must not reach the terminal.
      out.push(plain(`[${LABELS[check.status]}] ${check.subject} - ${check.detail}${suffix}`, Infinity))
    }
  }
  const passed = summary.checks.length - summary.warnings - summary.failures
  out.push('')
  out.push(
    `Summary: ${summary.ok ? 'READY' : 'BLOCKED'} (${passed} pass, ${summary.warnings} warn, ${summary.failures} fail)`,
  )
  return out
}
