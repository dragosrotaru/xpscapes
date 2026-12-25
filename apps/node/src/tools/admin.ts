import { resolve } from 'node:path'
import { configuredGuardianHoldHours } from '../lib/config.ts'
import { IdentitiesRepo } from '../modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from '../modules/identities/_services/identities-service.ts'
import { OperatorService } from '../modules/operator/_services/operator-service.ts'
import { branchCheckpoints, planRewind } from '../modules/owners/_domain/rewind.ts'
import { OwnersRepo } from '../modules/owners/_repo/owners-repo.ts'
import { OwnersService } from '../modules/owners/_services/owners-service.ts'
import { ReleasesRepo } from '../modules/releases/_repo/releases-repo.ts'
import { validateRepoName } from '../modules/repos/_domain/policy.ts'
import { ReposRepo } from '../modules/repos/_repo/repos-repo.ts'
import { ReposService } from '../modules/repos/_services/repos-service.ts'

export type NodeAdminOptions = {
  readonly dataDir: string
  readonly keyPath?: string
}

export async function runNodeAdminCommand(argv: readonly string[], options: NodeAdminOptions): Promise<unknown> {
  const dataDir = resolve(options.dataDir)
  const identitiesRepo = new IdentitiesRepo(dataDir)
  const reposRepo = new ReposRepo(dataDir)
  const releasesRepo = new ReleasesRepo(dataDir)
  const ownersRepo = new OwnersRepo(dataDir)

  let reposService!: ReposService
  const identitiesService = new IdentitiesService({
    repo: identitiesRepo,
    requireHardware: false,
    guardianHoldHours: configuredGuardianHoldHours(),
    onUpdated: async (person) => {
      await reposService?.syncOwnerSignersAsync(person)
    },
  })
  const operatorService = new OperatorService({
    dataDir,
    keyPath: options.keyPath,
    identities: identitiesService,
  })
  reposService = new ReposService({
    repo: reposRepo,
    identities: identitiesService,
    operator: operatorService,
    maxClockSkewMs: 300_000,
  })
  const ownersService = new OwnersService({
    repo: ownersRepo,
    repos: reposService,
    releasesRepo,
    identities: identitiesService,
    operator: operatorService,
  })
  reposService.setBranchOwnersResolver((meta, target) => ownersService.resolveActiveBranchOwners(meta, target))

  const [cmd, ...rest] = argv
  if (cmd === 'follow' || cmd === 'rewind') {
    const flag = cmd === 'follow' && (rest[0] === '--none' || rest[0] === '--clear') ? rest[0] : undefined
    const [name, branch, ...args] = flag ? rest.slice(1) : rest
    if (cmd === 'rewind' && (!name || !branch || (args.length && (args.length !== 3 || args[0] !== '--confirm'))))
      throw new Error('Usage: admin.ts rewind <repo> <branch> [--confirm <old-tip-id> <target-id|none>]')
    if (!name || !branch || (cmd === 'follow' && (flag === '--clear' ? args.length !== 0 : args.length !== 1)))
      throw new Error('Usage: admin.ts follow [--none] <repo> <branch> <stmt1:...> or follow --clear <repo> <branch>')

    const repo = validateRepoName(name)
    return ownersService.withRepoLock(repo, async () => {
      const meta = reposService.get(repo)
      if (!meta) throw new Error(`Repository ${repo} not found.`)
      const target = ownersService.resolveTargetBranch(meta, branch)
      const base = { ok: true, repo, branch: target.releaseBranch }

      if (cmd === 'rewind') {
        const index = releasesRepo.getIndex(repo)
        if (index.repo !== repo) throw new Error('The release index belongs to a different repository.')
        const { checkpoint } = branchCheckpoints(index, target)
        const { walk } = await ownersService.walkBranch(meta, target, { checkpoint })
        const { next, ...preview } = planRewind(index, target, walk)
        const end = preview.to ?? 'none'
        if (!args.length)
          return {
            ...base,
            status: 'preview',
            ...preview,
            confirm: ['rewind', repo, target.releaseBranch, '--confirm', preview.from, end],
          }
        if (args[1] !== preview.from || args[2] !== end)
          throw new Error('The release tip or rewind target differs from your confirmation. Preview the rewind again.')
        // One atomic index write. The original packages, proofs and trust files remain untouched.
        releasesRepo.saveIndex(next)
        return { ...base, status: 'rewound', ...preview }
      }

      const id = args[0]!
      const choice = flag ? undefined : await ownersService.planFollow(meta, target, id)
      const follow =
        flag === '--none'
          ? operatorService.removeBranchFollow(repo, target.releaseBranch, id)
          : operatorService.setBranchFollow(repo, target.releaseBranch, choice?.follow ?? [])
      await reposService.syncRepoAccessFilesAsync(meta)
      const described = await ownersService.describeBranchPolicy(meta, target)
      return { ...base, ...choice, follow, ...described }
    })
  }

  if (cmd === 'replace-log') {
    const person = rest[0]
    const headFlagIdx = rest.indexOf('--head')
    const expectedHead = headFlagIdx >= 0 ? rest[headFlagIdx + 1] : undefined
    if (!person || !expectedHead) {
      throw new Error('Usage: admin.ts replace-log <keylog1:...> --head <keylog1:...>')
    }
    const result = await identitiesService.replaceStoredLogFromEvidence(person, expectedHead)
    await reposService.syncOwnerSignersAsync(person)
    return {
      ok: true,
      person: result.person,
      previousHead: result.previousHead,
      newHead: result.newHead,
      firstDifferingEntry: result.firstDifferingEntry,
    }
  }

  if (cmd === 'evidence') {
    const person = rest[0]
    return { ok: true, evidence: identitiesService.listEvidence(person) }
  }

  throw new Error(
    'Usage:\n' +
      '  node apps/node/src/tools/admin.ts --data <dir> [--key-path <pem>] follow <repo> <branch> <stmt1:...>\n' +
      '  node apps/node/src/tools/admin.ts --data <dir> [--key-path <pem>] follow --none <repo> <branch> <stmt1:...>\n' +
      '  node apps/node/src/tools/admin.ts --data <dir> [--key-path <pem>] follow --clear <repo> <branch>\n' +
      '  node apps/node/src/tools/admin.ts --data <dir> [--key-path <pem>] rewind <repo> <branch> [--confirm <old-tip-id> <target-id|none>]\n' +
      '  node apps/node/src/tools/admin.ts --data <dir> [--key-path <pem>] replace-log <keylog1:...> --head <keylog1:...>\n' +
      '  node apps/node/src/tools/admin.ts --data <dir> [--key-path <pem>] evidence [keylog1:...]',
  )
}

function parseCliArgs(argv: readonly string[]): { options: NodeAdminOptions; commandArgs: string[] } {
  let dataDir = process.env.XPS_NODE_DATA ?? ''
  let keyPath = process.env.XPS_NODE_KEY_PATH
  const commandArgs: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--data' && i + 1 < argv.length) {
      dataDir = argv[++i]!
      continue
    }
    if (arg === '--key-path' && i + 1 < argv.length) {
      keyPath = argv[++i]!
      continue
    }
    commandArgs.push(arg)
  }
  if (!dataDir) {
    throw new Error('Missing --data <dir> (or XPS_NODE_DATA env var).')
  }
  return { options: { dataDir, ...(keyPath ? { keyPath } : {}) }, commandArgs }
}

if (import.meta.main) {
  const { options, commandArgs } = parseCliArgs(process.argv.slice(2))
  runNodeAdminCommand(commandArgs, options)
    .then((res) => {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n')
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}
