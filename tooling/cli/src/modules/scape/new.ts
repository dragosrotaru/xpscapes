import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, rmSync, type Stats } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isPostQuantumSuite, type OwnerPolicy } from '../../deps.ts'
import { hasIdentity, loadIdentity } from '../identity/_repo/home.ts'
import { readArgs } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { jsonText, writeNew } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { GITIGNORE, STARTER, scapeText, starterFaults, titleFromName } from './_domain/starter.ts'
import { findScape, readHeader, readProjectFile, writeProjectFile } from './_repo/folder.ts'
import { PROJECT_FILE, makePolicy, newProjectId, slug, type Project } from './_schemas/project.ts'

type ObjectFormat = 'sha1' | 'sha256'

const SHA256_NOTICE =
  'Git object format: sha256. Note: GitHub does not accept sha256 repositories yet; push to an XP Scapes node or a Git host that supports sha256.'

const USAGE = `xpscapes new <folder> [--title <text>] [--object-format sha1|sha256] [--no-git] [--json]
xpscapes new --here [--json]

Makes a new Scape folder that plays at once: scape.pal with the title, the starter entries in content/,
xpscapes.json with a new project ID, and .gitignore. Then it runs git init. It makes no commit.
The folder must be new or empty. The default title comes from the folder name: my-first-scape gives
"My First Scape". A title cannot hold a double quote, a backslash or a line break.
When you have an identity, xpscapes.json names you as the owner of the releases.

--object-format <sha1|sha256> sets the Git object format (default: sha1).
${SHA256_NOTICE}

--here adds xpscapes.json to the Scape in this folder when the file is absent. It changes nothing else.`

const GIT_TIMEOUT = 60_000

type Result = { value: unknown; lines: string[] }

/**
 * The project file of a new project. With an identity, the person is the only owner. When the head of the key
 * log has a hybrid post-quantum device, each release also needs a signature of that key type.
 */
async function newProject(env: Env, title: string): Promise<Project> {
  const project: Project = { v: 1, project: newProjectId(), branch: 'branch1:main', repo: slug(title) + '.git' }
  if (!hasIdentity(env.home)) return project
  const identity = await loadIdentity(env.home)
  const devices = identity.state.entries.at(-1)?.entry.devices ?? []
  const hybrid = devices.find(isPostQuantumSuite)
  const suite = hybrid?.slice(0, hybrid.indexOf(' '))
  let policy: OwnerPolicy
  try {
    policy = makePolicy({
      owners: [identity.config.person],
      threshold: 1,
      ...(suite ? { requiredSuites: [suite] } : {}),
    })
  } catch (error) {
    throw new Failure(`The owner policy cannot be made from your identity: ${reason(error)} Run xpscapes doctor.`)
  }
  return { ...project, policy }
}

/** Runs `git init -b main` (with `--object-format=sha256` when requested) with no shell. Gives false when Git is not installed. */
function gitInit(folder: string, env: Env, objectFormat: ObjectFormat): Promise<boolean> {
  const gitArgs = ['init', '-q', '-b', 'main', ...(objectFormat === 'sha256' ? ['--object-format=sha256'] : [])]
  return new Promise((done, fail) => {
    execFile(
      'git',
      gitArgs,
      { cwd: folder, env: { ...env.vars }, timeout: GIT_TIMEOUT, maxBuffer: 64 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) return done(true)
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return done(false)
        const last = String(stderr).trim().split('\n').at(-1) || error.message
        fail(new Failure(`git init did not work: ${last} Check your Git, or use --no-git.`))
      },
    )
  })
}

/**
 * A path for a line that a person copies into a terminal. A path that starts with "-" or "+" gets `./`: cd reads
 * "-" as an option, and zsh reads "+" as an entry of the folder stack, also in quotes.
 */
function shellWord(given: string): string {
  const path = /^[-+]/.test(given) ? './' + given : given
  return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`
}

function policyLines(policy: OwnerPolicy | undefined): string[] {
  if (!policy)
    return ['Owner policy: none yet. You have no identity. Run xpscapes init; then xpscapes sign adds the policy.']
  const suites = policy.requiredSuites ?? []
  return [
    `Owner: ${policy.owners.join(', ')}`,
    ...(suites.length ? [`Each release needs a signature of type ${suites.join(', ')}.`] : []),
  ]
}

/** `new <folder>`: writes the files of a new Scape. A failure removes what this command made. */
async function makeScape(
  env: Env,
  given: string,
  options: { title?: string; git: boolean; objectFormat: ObjectFormat },
): Promise<Result> {
  const folder = resolve(env.cwd, given)
  const title = options.title ?? titleFromName(basename(folder))
  let header: string
  try {
    header = scapeText(title)
  } catch (error) {
    const hint = options.title === undefined ? ' Give a title with --title.' : ' Choose another title.'
    throw new Failure(`The title ${JSON.stringify(title)} cannot go into scape.pal: ${reason(error)}${hint}`)
  }
  const faults = starterFaults()
  if (faults.length) throw new Failure(`The starter entries do not play: ${faults.join('; ')}`)

  let stat: Stats | undefined
  try {
    stat = lstatSync(folder, { throwIfNoEntry: false })
  } catch (error) {
    throw new Failure(`The folder ${folder} cannot be used: ${reason(error)} Choose another place.`)
  }
  if (stat && (!stat.isDirectory() || readdirSync(folder).length > 0))
    throw new Failure(`${folder} is there already and is not an empty folder. Choose a new folder name.`)
  // Read the identity before the first write, so that a refusal leaves nothing behind.
  const project = await newProject(env, title)

  // The top folder that this command makes, or else the items that it adds to an empty folder that was there.
  let madeTop: string | undefined
  const made: string[] = []
  const add = (name: string) => {
    made.push(join(folder, name))
    return join(folder, name)
  }
  let git = false
  try {
    madeTop = stat ? undefined : mkdirSync(folder, { recursive: true })
    writeNew(add('scape.pal'), header)
    mkdirSync(add('content'))
    for (const [path, text] of Object.entries(STARTER)) {
      const file = join(folder, 'content', path)
      mkdirSync(dirname(file), { recursive: true })
      writeNew(file, text)
    }
    writeNew(add('.gitignore'), GITIGNORE)
    add(PROJECT_FILE)
    writeProjectFile(folder, project)
    if (options.git) {
      add('.git')
      git = await gitInit(folder, env, options.objectFormat)
      if (!git) env.io.err('Git is not installed, so the folder has no Git repository. Install Git, then run git init.')
    }
  } catch (error) {
    if (madeTop) rmSync(madeTop, { recursive: true, force: true })
    else for (const path of made.toReversed()) rmSync(path, { recursive: true, force: true })
    if (error instanceof Failure) throw error
    throw new Failure(`The Scape cannot be made in ${folder}: ${reason(error)}`)
  }

  const files = ['.gitignore', PROJECT_FILE, 'scape.pal', ...Object.keys(STARTER).map((path) => 'content/' + path)]
  return {
    value: {
      folder,
      title,
      project: project.project,
      branch: project.branch,
      repo: project.repo,
      policy: project.policy ?? null,
      git,
      ...(git ? { objectFormat: options.objectFormat } : {}),
      files: files.toSorted(),
    },
    lines: [
      `Made the Scape "${title}" in ${folder}.`,
      `Project ${project.project}, branch ${project.branch}, repository ${project.repo}`,
      ...policyLines(project.policy),
      ...(options.objectFormat === 'sha256' ? [SHA256_NOTICE] : []),
      '',
      'Next steps:',
      `  cd ${shellWord(relative(env.cwd, folder) || '.')}`,
      '  xpscapes dev',
      ...(git
        ? []
        : [options.objectFormat === 'sha256' ? '  git init -b main --object-format=sha256' : '  git init -b main']),
      '  git add -A',
      '  git commit -m "First version"',
      '  xpscapes sign',
    ],
  }
}

/** `new --here`: writes the project file of the Scape that holds the folder, when it has none. */
async function adoptScape(env: Env): Promise<Result> {
  const folder = findScape(env.cwd)
  const { title } = readHeader(folder)
  const present = readProjectFile(folder)
  const project = present ?? (await newProject(env, title))
  if (!present) writeProjectFile(folder, project)
  const value = {
    folder,
    title,
    project: project.project,
    branch: project.branch,
    repo: project.repo,
    policy: project.policy ?? null,
    state: present ? 'unchanged' : 'written',
  }
  if (present) {
    env.io.err(`${join(folder, PROJECT_FILE)} is there already. Nothing changed.`)
    return { value, lines: jsonText(present).trimEnd().split('\n') }
  }
  return {
    value,
    lines: [
      `Wrote ${join(folder, PROJECT_FILE)} for "${title}".`,
      `Project ${project.project}, branch ${project.branch}, repository ${project.repo}`,
      ...policyLines(project.policy),
    ],
  }
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const args = readArgs(
    argv,
    env.io,
    USAGE,
    {
      title: { type: 'string' },
      'object-format': { type: 'string' },
      'no-git': { type: 'boolean' },
      here: { type: 'boolean' },
    },
    { max: 1 },
  )
  if (!args) return 0
  const rawFormat = args.text('object-format')
  let result: Result
  if (args.flag('here')) {
    if (args.positionals.length || args.text('title') !== undefined)
      throw wrongUse('Give --here alone: it uses the folder and the title of the Scape here.\n' + USAGE)
    if (args.flag('no-git')) throw wrongUse('--here never runs Git, so it takes no --no-git.\n' + USAGE)
    if (rawFormat !== undefined) throw wrongUse('--here never runs Git, so it takes no --object-format.\n' + USAGE)
    result = await adoptScape(env)
  } else {
    const given = args.positionals[0]
    if (given === undefined) throw wrongUse('Give the name of the new folder, or use --here.\n' + USAGE)
    if (rawFormat !== undefined && args.flag('no-git'))
      throw wrongUse('--no-git skips Git, so it takes no --object-format.\n' + USAGE)
    if (rawFormat !== undefined && rawFormat !== 'sha1' && rawFormat !== 'sha256')
      throw wrongUse('Give --object-format sha1 or sha256.\n' + USAGE)
    const objectFormat: ObjectFormat = rawFormat ?? 'sha1'
    const title = args.text('title')
    result = await makeScape(env, given, {
      ...(title === undefined ? {} : { title }),
      git: !args.flag('no-git'),
      objectFormat,
    })
  }
  report(env.io, args.flag('json'), result.value, result.lines)
  return 0
}
