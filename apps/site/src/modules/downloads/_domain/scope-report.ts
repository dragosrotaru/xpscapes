import type {
  Need,
  RootRef,
  ScopeCheck,
} from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'

// Fixed product target by default. Never put text from an untrusted file into a command.
const defaultTarget = { project: 'software:xpscapes-cli', branch: 'main' }

function fetchCommand(target: { project: string; branch: string }) {
  return `xpscapes scope fetch ${target.project} ${target.branch} --out evidence.json`
}

function rootName(root: RootRef) {
  return root.project + ' / ' + root.branch + ' (' + root.chain + ')'
}

export function describeNeed(item: Need): string {
  switch (item.kind) {
    case 'keylog':
      return 'Key history for ' + item.person + (item.after ? ' after ' + item.after : '')
    case 'change':
      return 'Change of owners for version ' + item.version
    case 'record':
      return item.id
    case 'head':
      return 'Current signed list of permissions for ' + rootName(item.root)
    case 'grant':
      return (
        'Permission to publish ' +
        item.project +
        ' / ' +
        item.branch +
        (item.after ? ' after ' + item.after : '') +
        ' under ' +
        rootName(item.root)
      )
  }
}

export type Problem = Exclude<ScopeCheck, { status: 'verified' }>

// Worker messages carry only plain data. Recreate the error on the page.
export class ScopeRefusal extends Error {
  readonly problem: Problem

  readonly evidenceRefusal: string | null

  readonly trustIgnored: string | null

  constructor(problem: Problem, evidenceRefusal: string | null = null, trustIgnored: string | null = null) {
    super(problem.reason)
    this.problem = problem
    this.evidenceRefusal = evidenceRefusal
    this.trustIgnored = trustIgnored
  }
}

// Display the protocol explanation verbatim. Only typed fields drive the page.
// The page never saves a checkpoint or applies a reset automatically from a file.
export function scopeProblem(problem: Problem, target: { project: string; branch: string } = defaultTarget) {
  const values: Record<string, string> = { 'Check code': problem.code }
  if ('reset' in problem && problem.reset !== undefined) {
    values['Checkpoint guidance'] =
      problem.reset === null
        ? 'Remove the saved checkpoint before checking again.'
        : 'Go back to release ' + problem.reset.sequence + ' (' + problem.reset.id + ').'
  }
  let label: string
  switch (problem.status) {
    case 'invalid':
      label = 'Check failed'
      break
    case 'conflict':
      label = 'Conflicting records'
      problem.ids.forEach((id, index) => {
        values['Record ' + (index + 1)] = id
      })
      break
    case 'cannot-verify': {
      label = 'Cannot verify yet'
      const { expiry } = problem
      if (expiry) {
        values['Role'] = expiry.role
        values['Project and branch'] = expiry.project + ' / ' + expiry.branch
        values['Trusted root'] = rootName(expiry.root)
        if (expiry.expiredAt !== null) {
          const field = problem.code === 'D-NO-HEAD' ? 'Signed list expired at' : 'Publishing permission expired at'
          values[field] = expiry.expiredAt
        }
        if (expiry.checkpoint) values['Last accepted release ' + expiry.checkpoint.sequence] = expiry.checkpoint.id
      }
      problem.need.forEach((item, index) => {
        values['Missing record ' + (index + 1)] = describeNeed(item)
      })
      if (problem.code === 'D-NO-ROOT') {
        values['Next step'] =
          'Get a checker that includes the first policy approved by the project owners. An evidence file cannot supply that policy.'
      }
      const command = fetchCommand(target)
      const instruction =
        problem.code === 'D-NO-ROOT'
          ? 'Get evidence after you update the checker'
          : problem.need.length
            ? 'Get evidence on a connected device'
            : 'Optional evidence download'
      values[instruction] = command
      break
    }
  }
  return { label, note: problem.reason, values }
}
