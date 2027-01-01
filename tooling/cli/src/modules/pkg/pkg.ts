import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  LOCKFILE_FILENAME,
  LOCK_FORMAT,
  PKG_MANIFEST_FILENAME,
  PKG_NAMESPACE,
  applyLockUpdatePlan,
  collectAttributions,
  encodePackageRecord,
  parsePackageRef,
  parseSemverRange,
  planLockUpdate,
  readLockfileFromDir,
  readPackageManifestFile,
  treeId,
  validatePackageDirectory,
  writeLockfileToDir,
  writePackageManifestFile,
  type LockChannel,
  type LockUpdateCandidate,
  type Lockfile,
  type PackageManifest,
  type TreeEntry,
} from '../../deps.ts'
import { hasIdentity, loadIdentity } from '../identity/_repo/home.ts'
import { humanKey } from '../identity/_services/human-key.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { readArgs } from '../shared/args.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { readLimited, writeNew } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import {
  buildScaffold,
  formatAddedLines,
  formatCreditsLines,
  formatSearchLines,
  formatUpdatePlanLines,
  formatValidationLines,
  parsePackageKindArg,
} from './_domain/scaffold.ts'
import {
  ensureIdentityOnNode,
  listNodePackages,
  postSignedPackage,
  resolveNodeOrigin,
  resolvePackageRefOnNode,
  searchNodePackages,
} from './_services/node-api.ts'

const USAGE = `xpscapes pkg <subcommand> [options]

Create, validate, discover, lock, update, credit, and publish signed XP Scapes packages.

Subcommands:
  init      Scaffold a new xpscapes.pkg.json and starter file
  validate  Validate a package directory and manifest (no symlinks, strict SPDX, references)
  search    Search verified packages and curated Venues on a node
  add       Pin a verified package into xpscapes.lock.json (zero postinstall execution)
  update    Check for package updates and enforce author continuity (use --apply to write)
  credits   Print the full creator attribution and license roll-up
  publish   Sign and publish a validated package directory to a node

Run xpscapes pkg <subcommand> --help for details.`

const INIT_USAGE = `xpscapes pkg init [dir] --kind <plugin|expression|content|skill|prompt> --name <slug> [--title <t>] [--license <spdx>] [--author <a>] [--json]

Scaffolds a valid xpscapes.pkg.json and starter entrypoint file in [dir] (default: current folder).`

const VALIDATE_USAGE = `xpscapes pkg validate [dir] [--json]

Validates xpscapes.pkg.json, files, entrypoints, license, and references in [dir].`

const SEARCH_USAGE = `xpscapes pkg search <query> [--kind <kind>] [--node <url>] [--json]

Searches signed packages and active curated Venues on a node.`

const ADD_USAGE = `xpscapes pkg add <ref> [--range <semver-range>] [--node <url>] [--dir <project-dir>] [--json]

Resolves <ref> (@channel/slug, keylog1:<hex>/slug, or pkg1:<hex>) and pins its exact
cryptographic digests into xpscapes.lock.json without running any install scripts.`

const UPDATE_USAGE = `xpscapes pkg update [--dir <project-dir>] [--node <url>] [--allow-major] [--apply] [--json]

Checks all entries in xpscapes.lock.json against the node and plans safe SemVer updates.
Refuses silent author-key swaps, downgrades, and digest mismatches on the same version.`

const CREDITS_USAGE = `xpscapes pkg credits [dir] [--json]

Collects and prints all credited creators, licenses, external sources, and references.`

const PUBLISH_USAGE = `xpscapes pkg publish [dir] [--node <url>] [--json]

Validates [dir], computes its deterministic tree1 digest, signs once with your hardware key
(xpscapes-pkg@1), and publishes to POST /api/v1/packages on the node.`

const MAX_TREE_FILE_BYTES = 32 * 1024 * 1024

async function computeValidatedTreeId(dir: string, files: readonly string[]): Promise<string> {
  const entries: TreeEntry[] = []
  for (const relPath of files) {
    const fullPath = join(dir, ...relPath.split('/'))
    const bytes = readLimited(fullPath, MAX_TREE_FILE_BYTES, `package file ${relPath}`)
    const st = statSync(fullPath)
    const mode = (st.mode & 0o100) !== 0 ? '100755' : '100644'
    const digest = createHash('sha256').update(bytes).digest()
    entries.push({
      path: Buffer.from(relPath, 'utf8'),
      mode,
      size: bytes.byteLength,
      sha256: digest,
    })
  }
  return treeId(entries)
}

async function runInit(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(
    argv,
    env.io,
    INIT_USAGE,
    {
      kind: { type: 'string' },
      name: { type: 'string' },
      title: { type: 'string' },
      license: { type: 'string' },
      author: { type: 'string' },
    },
    { min: 0, max: 1 },
  )
  if (!args) return EXIT.ok

  const kind = parsePackageKindArg(args.text('kind'))
  const name = args.text('name')
  if (!name) throw wrongUse(`Missing required --name <slug>.\n${INIT_USAGE}`)

  const targetDir = args.positionals[0] ? resolve(env.cwd, args.positionals[0]) : env.cwd
  mkdirSync(targetDir, { recursive: true })
  const manifestPath = join(targetDir, PKG_MANIFEST_FILENAME)
  if (existsSync(manifestPath)) {
    throw new Failure(`${manifestPath} already exists. Choose a new folder or remove the existing manifest.`)
  }

  let defaultAuthor = args.text('author')
  let person: string | undefined
  if (hasIdentity(env.home)) {
    try {
      const identity = await loadIdentity(env.home)
      person = identity.config.person
      defaultAuthor ??= identity.config.label
    } catch {
      // Identity optional for local scaffolding
    }
  }

  const scaffold = buildScaffold({
    kind,
    name,
    title: args.text('title'),
    license: args.text('license'),
    author: defaultAuthor,
    person,
  })

  const starterFullPath = join(targetDir, scaffold.starterFile.path)
  if (!existsSync(starterFullPath)) {
    writeNew(starterFullPath, scaffold.starterFile.content, 0o644)
  }
  await writePackageManifestFile(targetDir, scaffold.manifest)

  report(
    env.io,
    args.flag('json'),
    {
      dir: targetDir,
      manifestPath,
      starterPath: starterFullPath,
      manifest: scaffold.manifest,
    },
    [
      `Initialized ${scaffold.manifest.kind} package "${scaffold.manifest.name}" (${scaffold.manifest.version}).`,
      `  Manifest: ${manifestPath}`,
      `  Starter:  ${starterFullPath}`,
      `  License:  ${scaffold.manifest.license}`,
    ],
  )
  return EXIT.ok
}

async function runValidate(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(argv, env.io, VALIDATE_USAGE, {}, { min: 0, max: 1 })
  if (!args) return EXIT.ok

  const targetDir = args.positionals[0] ? resolve(env.cwd, args.positionals[0]) : env.cwd
  const result = await validatePackageDirectory(targetDir)
  report(env.io, args.flag('json'), { dir: targetDir, ...result }, formatValidationLines(targetDir, result))
  return result.ok ? EXIT.ok : EXIT.failed
}

async function runSearch(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(
    argv,
    env.io,
    SEARCH_USAGE,
    {
      kind: { type: 'string' },
      node: { type: 'string' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok

  const query = args.positionals[0]!
  if (query.length > 120) throw wrongUse('Search query must be at most 120 characters.')
  const kindRaw = args.text('kind')
  const kind = kindRaw !== undefined ? parsePackageKindArg(kindRaw) : undefined
  const origin = await resolveNodeOrigin(args.text('node'), env)
  const hits = await searchNodePackages(origin, query, env, kind)

  report(
    env.io,
    args.flag('json'),
    { node: origin, query, ...(kind ? { kind } : {}), total: hits.length, packages: hits },
    formatSearchLines(query, origin, hits),
  )
  return EXIT.ok
}

async function runAdd(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(
    argv,
    env.io,
    ADD_USAGE,
    {
      range: { type: 'string' },
      node: { type: 'string' },
      dir: { type: 'string' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok

  const ref = args.positionals[0]!
  try {
    parsePackageRef(ref)
  } catch (error) {
    throw wrongUse(reason(error))
  }
  const range = args.text('range')
  if (range !== undefined) {
    try {
      parseSemverRange(range)
    } catch (error) {
      throw wrongUse(reason(error))
    }
  }

  const projectDir = args.text('dir') ? resolve(env.cwd, args.text('dir')!) : env.cwd
  mkdirSync(projectDir, { recursive: true })
  const origin = await resolveNodeOrigin(args.text('node'), env)

  let currentLock: Lockfile = { format: LOCK_FORMAT, channels: {}, packages: [] }
  const lockPath = join(projectDir, LOCKFILE_FILENAME)
  if (existsSync(lockPath)) {
    try {
      currentLock = await readLockfileFromDir(projectDir)
    } catch (error) {
      throw new Failure(`Could not read ${lockPath}: ${reason(error)}`)
    }
  }

  const resolved = await resolvePackageRefOnNode(origin, ref, env, currentLock)

  const channels: Record<string, LockChannel> = { ...currentLock.channels }
  if (resolved.channelBinding) {
    channels[resolved.channelBinding.alias] = resolved.channelBinding.channel
  }
  const lockWithChannel: Lockfile = {
    format: LOCK_FORMAT,
    channels,
    packages: currentLock.packages,
  }

  const plan = planLockUpdate(
    lockWithChannel,
    [resolved.entry],
    range !== undefined ? { ranges: { [ref]: range } } : undefined,
  )
  if (plan.hasBlocked) {
    const blocked = plan.actions.find((a) => a.status === 'blocked')
    throw new Failure(
      `Cannot pin ${ref}: ${blocked && blocked.status === 'blocked' ? `${blocked.reason} — ${blocked.message}` : 'blocked by lock policy.'}`,
    )
  }

  const nextLock = applyLockUpdatePlan(lockWithChannel, plan, { allowMajor: true })
  await writeLockfileToDir(projectDir, nextLock)

  const rollup = collectAttributions(null, nextLock)
  report(
    env.io,
    args.flag('json'),
    {
      node: origin,
      lockfile: lockPath,
      added: resolved.entry,
      credits: rollup,
    },
    formatAddedLines(resolved.entry, rollup),
  )
  return EXIT.ok
}

async function runUpdate(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(argv, env.io, UPDATE_USAGE, {
    dir: { type: 'string' },
    node: { type: 'string' },
    'allow-major': { type: 'boolean' },
    apply: { type: 'boolean' },
  })
  if (!args) return EXIT.ok

  const projectDir = args.text('dir') ? resolve(env.cwd, args.text('dir')!) : env.cwd
  const lockPath = join(projectDir, LOCKFILE_FILENAME)
  if (!existsSync(lockPath)) {
    throw new Failure(`No ${LOCKFILE_FILENAME} found in ${projectDir}. Run xpscapes pkg add first.`)
  }
  let lock: Lockfile
  try {
    lock = await readLockfileFromDir(projectDir)
  } catch (error) {
    throw new Failure(`Could not read ${lockPath}: ${reason(error)}`)
  }

  const allowMajor = args.flag('allow-major')
  const apply = args.flag('apply')

  // Read declared dependency ranges from xpscapes.pkg.json if present (unless --allow-major explicitly overrides)
  let ranges: Readonly<Record<string, string>> | undefined
  const manifestPath = join(projectDir, PKG_MANIFEST_FILENAME)
  if (!allowMajor && existsSync(manifestPath)) {
    try {
      const manifest = await readPackageManifestFile(projectDir)
      if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) {
        ranges = manifest.dependencies
      }
    } catch {
      // If manifest isn't present or readable, proceed with lockfile checks
    }
  }

  const origin = await resolveNodeOrigin(args.text('node'), env)
  const candidates: LockUpdateCandidate[] = []
  for (const current of lock.packages) {
    const resolved = await resolvePackageRefOnNode(origin, current.ref, env, lock)
    candidates.push(resolved.entry)
  }

  const plan = planLockUpdate(lock, candidates, ranges ? { ranges } : undefined)

  if (plan.hasBlocked) {
    report(
      env.io,
      args.flag('json'),
      { node: origin, lockfile: lockPath, applied: false, plan },
      formatUpdatePlanLines(plan, false),
    )
    return EXIT.failed
  }

  let applied = false
  if (apply) {
    const needsMajor = plan.actions.some((a) => a.status === 'update' && a.change === 'major')
    if (needsMajor && !allowMajor) {
      report(
        env.io,
        args.flag('json'),
        {
          node: origin,
          lockfile: lockPath,
          applied: false,
          error: 'Major version updates require --allow-major.',
          plan,
        },
        [...formatUpdatePlanLines(plan, false), 'Refused to apply major version update without --allow-major.'],
      )
      return EXIT.failed
    }
    const nextLock = applyLockUpdatePlan(lock, plan, { allowMajor })
    await writeLockfileToDir(projectDir, nextLock)
    applied = true
  }

  report(
    env.io,
    args.flag('json'),
    { node: origin, lockfile: lockPath, applied, plan },
    formatUpdatePlanLines(plan, applied),
  )
  return EXIT.ok
}

async function runCredits(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(argv, env.io, CREDITS_USAGE, {}, { min: 0, max: 1 })
  if (!args) return EXIT.ok

  const targetDir = args.positionals[0] ? resolve(env.cwd, args.positionals[0]) : env.cwd
  let lockfile: Lockfile | null = null
  let manifest: PackageManifest | null = null

  if (existsSync(join(targetDir, LOCKFILE_FILENAME))) {
    try {
      lockfile = await readLockfileFromDir(targetDir)
    } catch (error) {
      throw new Failure(`Could not read ${LOCKFILE_FILENAME}: ${reason(error)}`)
    }
  }
  if (existsSync(join(targetDir, PKG_MANIFEST_FILENAME))) {
    try {
      manifest = await readPackageManifestFile(targetDir)
    } catch (error) {
      throw new Failure(`Could not read ${PKG_MANIFEST_FILENAME}: ${reason(error)}`)
    }
  }
  if (!lockfile && !manifest) {
    throw new Failure(`No ${LOCKFILE_FILENAME} or ${PKG_MANIFEST_FILENAME} found in ${targetDir}.`)
  }

  const rollup = collectAttributions(null, lockfile, manifest ? [manifest] : undefined)
  report(env.io, args.flag('json'), rollup, formatCreditsLines(rollup))
  return EXIT.ok
}

async function runPublish(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(
    argv,
    env.io,
    PUBLISH_USAGE,
    {
      node: { type: 'string' },
    },
    { min: 0, max: 1 },
  )
  if (!args) return EXIT.ok

  const targetDir = args.positionals[0] ? resolve(env.cwd, args.positionals[0]) : env.cwd
  const validation = await validatePackageDirectory(targetDir)
  if (!validation.ok || !validation.manifest) {
    throw new Failure(formatValidationLines(targetDir, validation).join('\n'))
  }
  const manifest = validation.manifest

  const identity = await loadIdentity(env.home)
  const key = humanKey(identity)
  if (!env.signer.holds(key)) {
    throw new Failure(`This computer does not hold the signing key ${key.path}.`)
  }
  const refusal = env.signer.refusal?.(key)
  if (refusal) throw new Failure(refusal)

  if (manifest.attribution.person !== undefined && manifest.attribution.person !== identity.config.person) {
    throw new Failure(
      `manifest.attribution.person (${manifest.attribution.person}) does not match your identity (${identity.config.person}).`,
    )
  }

  const origin = await resolveNodeOrigin(args.text('node'), env)
  const tree = await computeValidatedTreeId(targetDir, validation.files)

  // Ensure author's keylog is registered and check prior sequence for this slug
  await ensureIdentityOnNode(origin, identity, env)
  const existing = (
    await listNodePackages(origin, env, {
      author: identity.config.person,
      q: manifest.name,
      limit: 100,
    })
  ).find((pkg) => pkg.record.author === identity.config.person && pkg.record.manifest.name === manifest.name)

  const recordBytes = encodePackageRecord({
    v: 1,
    kind: 'package',
    package: existing ? existing.record.package : null,
    sequence: existing ? existing.record.sequence + 1 : 0,
    previous: existing ? existing.id : null,
    author: identity.config.person,
    manifest,
    tree,
    issued: env.now().toISOString(),
  })

  // Sign ONCE with the author's hardware key (`xpscapes-pkg@1`)
  const signature = await signChecked(env.signer, key, PKG_NAMESPACE, recordBytes)
  const published = await postSignedPackage(
    origin,
    {
      recordBytesBase64: toBase64(recordBytes),
      signer: {
        key: key.line,
        keylog: identity.state.head,
        signature,
      },
    },
    env,
  )

  report(
    env.io,
    args.flag('json'),
    {
      node: origin,
      package: published.record.package,
      id: published.id,
      sequence: published.record.sequence,
      version: published.record.manifest.version,
      tree: published.record.tree,
      historyCount: published.historyCount,
    },
    [
      `Published ${published.record.manifest.name}@${published.record.manifest.version} (${published.record.manifest.kind}) to ${origin}.`,
      `  Package:  ${published.record.package}`,
      `  Release:  ${published.id} (sequence ${published.record.sequence})`,
      `  Tree:     ${published.record.tree}`,
      `  License:  ${published.record.manifest.license}`,
    ],
  )
  return EXIT.ok
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const [sub, ...rest] = argv
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') {
    env.io.out(USAGE)
    return sub === undefined ? EXIT.usage : EXIT.ok
  }
  switch (sub) {
    case 'init':
      return runInit(rest, env)
    case 'validate':
      return runValidate(rest, env)
    case 'search':
      return runSearch(rest, env)
    case 'add':
      return runAdd(rest, env)
    case 'update':
      return runUpdate(rest, env)
    case 'credits':
      return runCredits(rest, env)
    case 'publish':
      return runPublish(rest, env)
    default:
      throw wrongUse(`xpscapes pkg has no subcommand ${sub}.\n${USAGE}`)
  }
}
