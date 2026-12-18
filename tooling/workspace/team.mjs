import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { checkReview, commit, git, profile, revisions } from './review.mjs'
import { prepare, sandbox } from './sandbox.mjs'

const usage = `pnpm xp link | serve | init | prepare | check [commit] | run <commit> <program> [args...]
git xp <profile> status | inbox | tasks | wait | read <channel-or-thread> | ack <id>
git xp <profile> post <channel> <text> | reply <thread> <text>
git xp <profile> task <assignee> <text> | claim <id> | renew <id> | release <id> | cancel <id> <reason>
git xp <profile> request <reviewer> <branch> <target>
git xp <profile> verify <id> | diff <id> | test <id> | finish <id> <result>
Use - instead of text for standard input. Profiles include owner, codex and claude.`
const messageId = /^(?:\d+|msg_[A-Za-z0-9_-]{1,256})$/
const channels = ['general', 'architecture', 'work', 'reviews', 'decisions']
const scope = process.env.XP_BOARD_TEAM
const port = Number(process.env.XP_BOARD_PORT ?? 4197)
const localURL = 'http://127.0.0.1:' + port + '/api/board'
const cli = join(import.meta.dirname, '../../node_modules/@vercel/board/dist/cli.mjs')
const common = () => git('rev-parse', '--path-format=absolute', '--git-common-dir')

function need(ok, message = usage) {
  if (!ok) throw Error(message)
}

function board(actor, args, { json = false, serve = false, ensure = false } = {}) {
  const env = { HOME: homedir(), PATH: process.env.PATH, USER: process.env.USER, LANG: process.env.LANG }
  let program = process.execPath
  const argv = [cli, ...args]
  if (actor && actor !== 'owner') argv.push('--as', profile(actor))
  if (json) argv.push('--json')
  if (scope) {
    need(!serve, 'Local serving needs XP_BOARD_TEAM unset.')
    profile(scope)
    const vault = process.env.XP_VAULT_PROFILE ?? 'xpscapes'
    const home = process.env.XP_HOMELAB ?? join(homedir(), 'Projects', 'homelab')
    program = join(home, 'scripts/secrets-run.sh')
    // Only the Board client gets the credential. Do not pass it to Git, Docker or an agent.
    argv.unshift(
      profile(vault),
      '--only',
      'BOARD_TOKEN',
      '--',
      '/bin/sh',
      '-ec',
      'test -n "$BOARD_TOKEN" || { echo "Bitwarden did not supply BOARD_TOKEN." >&2; exit 1; }; exec "$@"',
      'board',
      process.execPath,
    )
    argv.push('--scope', scope, '--name', 'xpscapes')
    if (ensure) argv.push('--ensure')
  } else if (!serve) argv.push('--url', localURL)
  const result = spawnSync(program, argv, {
    env,
    encoding: 'utf8',
    stdio: ['ignore', json ? 'pipe' : 'inherit', 'inherit'],
  })
  if (result.error) throw result.error
  need(result.status === 0, 'Board command failed. Check the profile and the board connection.')
  if (json) return JSON.parse(result.stdout)
}

// The first post can create a public channel. Check the private grants before a hosted write.
function privateChannels(init = false) {
  const { grants } = board('owner', ['grants'], { json: true, ensure: init })
  const { principal } = board('owner', ['whoami'], { json: true })
  for (const channel of channels) {
    const path = channel + '/'
    const rules = grants.filter((g) => Object.keys(g.can).some((key) => key === channel || key.startsWith(path)))
    if (!rules.length && init) {
      board('owner', ['channels', 'create', channel, '--private'])
      continue
    }
    const ownerOnly = rules.some(
      (g) =>
        g.can[path] === 'all' &&
        g.by === principal &&
        g.principals.length === 1 &&
        g.principals[0].kind === 'user' &&
        principal.endsWith(':user:' + g.principals[0].userId),
    )
    const closed = rules.some(
      (g) => g.principals.some((p) => p.kind === 'everyone') && Array.isArray(g.can[path]) && g.can[path].length === 0,
    )
    need(rules.length === 2 && ownerOnly && closed, 'Check the private grants for ' + channel + ' before use.')
  }
}

function text(value) {
  const body = value === '-' ? readFileSync(0, 'utf8').trim() : value
  need(body && body.trim(), 'Provide a message. Use standard input for a review.')
  return body.startsWith('-') ? ' ' + body : body
}

// Each worktree of this clone runs the script of one trusted checkout. A branch cannot change the Board tool.
function link() {
  const quoted = import.meta.filename.replaceAll("'", "'\\''")
  const alias = "!node '" + quoted + "'"
  const existing = spawnSync('git', ['config', '--get', 'alias.xp'], { encoding: 'utf8' })
  if (existing.status === 0 && existing.stdout.trim() === alias) return
  need(existing.status === 1, 'An existing git xp alias or an unreadable configuration prevents setup.')
  git('config', '--local', 'alias.xp', alias)
}

async function main([actor, action, ...args]) {
  need(Number.isInteger(port) && port > 1023 && port < 65536, 'Invalid XP_BOARD_PORT.')
  if (!actor || actor === '--help') return process.stdout.write(usage + '\n')
  if (actor === 'link') return link()
  if (actor === 'serve')
    return board(null, ['serve', '--dir', join(common(), 'xpscapes-board'), '--port', String(port), '--no-open'], {
      serve: true,
    })
  if (actor === 'init') return privateChannels(true)
  if (actor === 'prepare') return prepare()
  if (actor === 'check') return sandbox(commit(action ?? 'HEAD'))
  if (actor === 'run') {
    need(action && args.length)
    return sandbox(commit(action), args)
  }
  profile(actor)
  if (scope && ['task', 'request', 'post', 'reply', 'finish', 'cancel'].includes(action)) privateChannels()
  const run = (...parts) => board(actor, parts)
  const [first, second, third] = args
  const arity = (n) => need(args.length === n)
  if (action === 'status') {
    run('whoami')
    run('channels')
    return run('tasks')
  }
  if (action === 'inbox' || action === 'tasks') return run(action)
  if (action === 'wait') return run('inbox', '--wait', '10m')
  if (action === 'read' || action === 'post') {
    arity(action === 'read' ? 1 : 2)
    need(channels.includes(first) || (action === 'read' && messageId.test(first)), 'Unknown channel or thread.')
    return action === 'read' ? run('read', first) : run('post', first, text(second), '--no-sync')
  }
  if (action === 'task') {
    arity(2)
    need(first !== 'owner', 'Assign work to an agent profile.')
    return run('tasks', 'create', 'work', text(second), '--for', profile(first), '--no-sync')
  }
  if (action === 'request') {
    arity(3)
    const reviewer = profile(first)
    need(actor !== reviewer && reviewer !== 'owner', 'Choose another reviewer.')
    const ids = revisions(second, third)
    need(ids.head !== ids.ancestor, 'No new commits to review.')
    const labels = Object.entries({ ...ids, reviewer, author: actor }).flatMap(([k, v]) => ['--label', k + '=' + v])
    return run(
      'tasks',
      'create',
      'reviews',
      'Review for ' +
        reviewer +
        '. Check ' +
        second +
        ' at ' +
        ids.head +
        ' against ' +
        third +
        ' at ' +
        ids.base +
        '. Report findings and checks. Only the owner merges.',
      '--for',
      reviewer,
      '--no-sync',
      ...labels,
    )
  }
  need(messageId.test(first), 'Give a message ID.\n' + usage)
  if (action === 'ack') return run('inbox', 'mark', first)
  if (action === 'reply') {
    arity(2)
    return run('reply', first, text(second))
  }
  if (action === 'cancel') {
    arity(2)
    return run('tasks', 'cancel', first, text(second))
  }
  if (['renew', 'release'].includes(action)) return run('tasks', action, first)
  need(['diff', 'test', 'verify', 'claim', 'finish'].includes(action))
  arity(action === 'finish' ? 2 : 1)
  const { message } = board(actor, ['read', first], { json: true })
  need(message.id === first && message.task, 'Use the task ID at the start of the thread.')
  let result = action === 'finish' ? text(second) : ''
  if (message.channel === 'reviews') {
    const ids = checkReview(message, actor, action === 'claim' || action === 'finish')
    if (action === 'verify') return process.stdout.write(JSON.stringify(ids, null, 2) + '\n')
    if (action === 'diff')
      return process.stdout.write(git('diff', '--no-ext-diff', '--no-textconv', ids.ancestor, ids.head, '--') + '\n')
    if (action === 'test') return sandbox(ids.head)
    if (action === 'finish') {
      need(message.task.state === 'claimed', 'Claim the review before reporting findings.')
      result = 'Reviewed ' + ids.head + ' against ' + ids.base + ' as ' + actor + '. ' + result
      need(result.length <= 10000, 'Shorten the review to fit one Board message.')
      run('tasks', 'renew', first)
      run('reply', first, result)
    }
  } else need(action === 'claim' || action === 'finish', 'This command needs a review task.')
  if (action === 'claim') return run('tasks', 'claim', first)
  return run('tasks', 'complete', first, result.slice(0, 500).replace(/\s+/g, ' '))
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(error.message + '\n')
  process.exitCode = 1
})
