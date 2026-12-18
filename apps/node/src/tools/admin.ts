import { resolve } from 'node:path'
import { IdentitiesRepo } from '../modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from '../modules/identities/_services/identities-service.ts'
import { OperatorService } from '../modules/operator/_services/operator-service.ts'
import { OwnersRepo } from '../modules/owners/_repo/owners-repo.ts'
import { OwnersService } from '../modules/owners/_services/owners-service.ts'
import { ReleasesRepo } from '../modules/releases/_repo/releases-repo.ts'
import { allRepoBranches } from '../modules/repos/_domain/policy.ts'
import { ReposRepo } from '../modules/repos/_repo/repos-repo.ts'
import { ReposService } from '../modules/repos/_services/repos-service.ts'

export type NodeAdminOptions = {
  readonly dataDir: string
  readonly keyPath?: string
}

export async function runNodeAdminCommand(args: readonly string[], options: NodeAdminOptions): Promise<unknown> {
  const dataDir = resolve(options.dataDir)
  const identitiesRepo = new IdentitiesRepo(dataDir)
  const reposRepo = new ReposRepo(dataDir)
  const releasesRepo = new ReleasesRepo(dataDir)
  const ownersRepo = new OwnersRepo(dataDir)

  let reposService!: ReposService
  const identitiesService = new IdentitiesService({
    repo: identitiesRepo,
    requireHardware: false,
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

  const [cmd, ...rest] = args
  if (cmd === 'follow') {
    if (rest[0] === '--clear') {
      const [, repoName, branch] = rest
      if (!repoName || !branch) {
        throw new Error('Usage: admin.ts follow --clear <repo> <branch>')
      }
      const meta = reposService.get(repoName)
      if (!meta) throw new Error(`Repository ${repoName} not found.`)
      const target = allRepoBranches(meta).find((b) => b.releaseBranch === branch || b.branch === branch)
      if (!target) throw new Error(`Branch ${branch} not found on repository ${meta.name}.`)
      const follow = operatorService.setBranchFollow(meta.name, target.releaseBranch, [])
      await reposService.syncRepoAccessFilesAsync(meta)
      return { ok: true, repo: meta.name, branch: target.releaseBranch, follow }
    }
    if (rest[0] === '--none') {
      const [, repoName, branch, id] = rest
      if (!repoName || !branch || !id) {
        throw new Error('Usage: admin.ts follow --none <repo> <branch> <stmt1:...>')
      }
      const meta = reposService.get(repoName)
      if (!meta) throw new Error(`Repository ${repoName} not found.`)
      const target = allRepoBranches(meta).find((b) => b.releaseBranch === branch || b.branch === branch)
      if (!target) throw new Error(`Branch ${branch} not found on repository ${meta.name}.`)
      const follow = operatorService.removeBranchFollow(meta.name, target.releaseBranch, id)
      await reposService.syncRepoAccessFilesAsync(meta)
      return { ok: true, repo: meta.name, branch: target.releaseBranch, follow }
    }
    const [repoName, branch, id] = rest
    if (!repoName || !branch || !id) {
      throw new Error('Usage: admin.ts follow <repo> <branch> <stmt1:...>')
    }
    const meta = reposService.get(repoName)
    if (!meta) throw new Error(`Repository ${repoName} not found.`)
    const target = allRepoBranches(meta).find((b) => b.releaseBranch === branch || b.branch === branch)
    if (!target) throw new Error(`Branch ${branch} not found on repository ${meta.name}.`)
    const follow = operatorService.addBranchFollow(meta.name, target.releaseBranch, id)
    await reposService.syncRepoAccessFilesAsync(meta)
    const described = await ownersService.describeBranchPolicy(meta, target)
    return { ok: true, repo: meta.name, branch: target.releaseBranch, follow, ...described }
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
