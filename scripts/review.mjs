import { execFileSync } from 'node:child_process'

export function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    timeout: 45000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
}

export function commit(ref) {
  return git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
}

export function profile(name) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(name ?? '') || name.endsWith('-'))
    throw Error('Choose a profile such as codex or claude.')
  return name
}

// Query origin itself. A tracking ref can survive the deletion or replacement of a branch.
export function revisions(branch, target) {
  if (!branch || !target || branch === target) throw Error('Give two different published branches.')
  for (const name of [branch, target]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9./_-]*$/.test(name)) throw Error('Invalid review branch.')
    git('check-ref-format', 'refs/heads/' + name)
  }
  const refs = git('ls-remote', '--heads', 'origin', 'refs/heads/' + branch, 'refs/heads/' + target)
  const remote = new Map(refs.split('\n').map((row) => row.split('\t').toReversed()))
  const lookup = (name) => {
    const sha = remote.get('refs/heads/' + name)
    if (!sha) throw Error('Not published on origin: ' + name)
    try {
      return commit(sha)
    } catch {
      throw Error('Fetch origin first. Missing commit ' + sha)
    }
  }
  const head = lookup(branch),
    base = lookup(target)
  return { branch, target, base, head, ancestor: git('merge-base', base, head) }
}

export function checkReview(message, actor, requireReviewer = true) {
  const { branch, target, base, head, ancestor, reviewer, author } = message.labels
  if (message.channel !== 'reviews' || !message.task || !head || !base || !ancestor || !reviewer || !author)
    throw Error('Choose a review task.')
  if ((message.by.profile ?? 'owner') !== author || message.task.for !== message.by.principal + '+' + reviewer)
    throw Error('The labels do not match the original review assignment.')
  if (requireReviewer && (actor !== reviewer || actor === author))
    throw Error('This review belongs to ' + reviewer + '.')
  const now = revisions(branch, target)
  if (head !== now.head || base !== now.base || ancestor !== now.ancestor)
    throw Error('This review is stale. Request another review for the current commits.')
  return now
}
