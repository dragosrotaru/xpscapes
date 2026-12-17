import { basename, dirname, join, resolve } from 'node:path'
import {
  MAX_BYTES,
  PEOPLE_NAMESPACES,
  commitment,
  delegatedInput,
  encodePeopleRecord,
  fingerprint,
  readPublicKey,
  recordId,
  unpack,
  verifyDelegated,
  verifySignature,
  type Delegate,
  type LogState,
} from '../../deps.ts'
import { readArgs, wholeNumber } from '../shared/args.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { jsonText, readJson, readLimited, writeNew } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { readKeyFile, readPublicFile } from '../identity/_domain/keys.ts'
import { contactLog, deviceKeys, hasIdentity, loadIdentity } from '../identity/_repo/home.ts'
import { signChecked } from '../identity/_services/signer.ts'
import {
  AGENT_TYPE,
  DRAFT,
  DRAFT_NAMESPACE,
  KIND,
  LIMITS,
  MAX_KINDS,
  draftNote,
  encodeDraft,
  ended,
  expiry,
  neverForAgents,
  readDraft,
  readGrant,
  type Draft,
} from './_domain/draft.ts'
import { readSlots, writeSlots } from './_repo/slots.ts'
import {
  MAX_FILE,
  delegationFromJson,
  delegationToJson,
  draftFromJson,
  draftToJson,
  type Delegation,
  type DraftFile,
} from './_schemas/files.ts'

const USAGE = `xpscapes delegate <grant|draft|check> [options]

Lets an agent key sign a limited number of drafts for you. A draft says "this package is my proposal". A draft
is never a release: only owners approve a release, with their own keys.

  grant   You let an agent key sign drafts. You sign the grant with your own key.
  draft   The agent signs a draft of a package under a grant. It needs no identity and no terminal.
  check   A reader checks a draft. With --accept, the reader keeps its numbered place.

Run xpscapes delegate <action> --help for the options of an action.`

const GRANT_USAGE = `xpscapes delegate grant --agent <public key file> [--kinds <kind>[,<kind>]] [--count <n>] [--days <n>]
                        [--out <file>] [--json]

Lets an agent key sign at most --count statements of the given kinds (default: draft) for --days days. You sign
the grant with your own device key. The agent key must be a plain ssh-ed25519 key. It must never be one of your
devices. Count: 1 to 100, default 10. Days: 1 to 30, default 7. The default file is
delegation-<12 digits of the grant ID>.json in this folder. A file that is there already is never replaced.`

const DRAFT_USAGE = `xpscapes delegate draft <package.scape> --delegation <file> --key <agent key file> --number <n>
                        [--note <text>] [--out <file>] [--json]

Signs a draft of a package with the agent key of a grant. A draft says "this package is my proposal". It is
never a release. --number is the numbered place of the draft in the grant: from 1 to the count of the grant.
Use each number once. A note has at most 500 characters. The default file is
<package name>.draft-<number>.json beside the package. A file that is there already is never replaced.`

const CHECK_USAGE = `xpscapes delegate check <draft file> [--package <file>] [--accept] [--json]

Checks a draft: the grant of the person, the signature of the agent, the kind, the number and the date. You
need the key log of the person: your own identity, or a contact. With --package, the draft must name that
package. With --accept, a valid draft keeps its numbered place in inbox/state.json. A later draft with the same
number and another work is then not valid. Exit code 0: valid. 1: not valid, ended or withdrawn. 3: no answer.`

const NOT_A_RELEASE = 'A draft is not a release. No owner approved it.'

const at = (env: Env, path: string) => resolve(env.cwd, path)

/** The first 12 hex digits of an ID such as `stmt1:<hex>`. */
const short = (id: string) => id.slice(id.indexOf(':') + 1, id.indexOf(':') + 13)

function agentPrint(line: string): Promise<string> {
  return fingerprint(readPublicKey(line).blob)
}

function readDelegationFile(path: string): Delegation {
  try {
    return delegationFromJson(readJson(path, MAX_FILE, 'delegation file'))
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The delegation file ${path} cannot be read: ${reason(error)}`)
  }
}

function grantOf(delegation: Delegation, path: string): Delegate {
  try {
    return readGrant(delegation.bytes)
  } catch (error) {
    throw new Failure(`The grant in ${path} cannot be read: ${reason(error)}`)
  }
}

/** The manifest digest of a package. */
async function readPackage(path: string): Promise<string> {
  const data = readLimited(path, MAX_BYTES, 'package')
  try {
    return (await unpack(data)).id
  } catch (error) {
    throw new Failure(`The package ${path} cannot be read: ${reason(error)}`)
  }
}

function readKinds(value: string | undefined): string[] {
  const kinds = (value ?? DRAFT).split(',')
  if (kinds.length > MAX_KINDS) throw wrongUse(`Give at most ${MAX_KINDS} kinds.`)
  if (new Set(kinds).size !== kinds.length) throw wrongUse('Give each kind once.')
  for (const kind of kinds) {
    if (!KIND.test(kind) || kind.length > 64)
      throw wrongUse(`"${kind}" is not a kind. Use lower case letters, digits and hyphens, as in draft.`)
    if (neverForAgents(kind)) throw new Failure(`An agent can never sign a ${kind} statement.`)
  }
  return kinds
}

const grant: Command = async (argv, env) => {
  const args = readArgs(argv, env.io, GRANT_USAGE, {
    agent: { type: 'string' },
    kinds: { type: 'string' },
    count: { type: 'string' },
    days: { type: 'string' },
    out: { type: 'string' },
  })
  if (!args) return EXIT.ok
  const agentFile = args.text('agent')
  if (agentFile === undefined) throw wrongUse(GRANT_USAGE)
  const kinds = readKinds(args.text('kinds'))
  const { count: c, days: d } = LIMITS
  const count = wholeNumber(args.text('count'), 'count', c.min, c.max) ?? c.default
  const days = wholeNumber(args.text('days'), 'days', d.min, d.max) ?? d.default

  const identity = await loadIdentity(env.home)
  const agent = readPublicFile(at(env, agentFile))
  // A device key or a recovery key of the person stays with the person. An agent gets its own key.
  const rotation = await commitment(agent.line)
  const entries = identity.state.entries.map(({ entry }) => entry)
  if (entries.some((entry) => entry.devices.includes(agent.line) || entry.next.includes(rotation)))
    throw new Failure('Use a separate key for an agent.')
  // The check of a delegated statement asks no touch of the agent key and knows only the application "ssh:".
  if (agent.type !== AGENT_TYPE)
    throw new Failure(`The agent key has the type ${agent.type}. Make a plain ${AGENT_TYPE} key for the agent.`)

  const devices = deviceKeys(identity)
  const key = devices.find((item) => item.hardware) ?? devices[0]
  if (!key)
    throw new Failure('No device key of your identity is on this computer. Connect your hardware key and try again.')

  const record: Delegate = {
    v: 1,
    kind: 'delegate',
    person: identity.config.person,
    agent: agent.line,
    kinds,
    count,
    expires: expiry(env.now(), days),
  }
  const bytes = encodePeopleRecord(record)
  const id = await recordId('stmt1', bytes)
  const agentId = await agentPrint(agent.line)
  env.io.err(`You let the agent key ${agentId} sign for you.`)
  env.io.err(`  Kinds: ${kinds.join(', ')}`)
  env.io.err(`  At most ${count} statements, until ${record.expires}`)
  env.io.err(`You sign this grant with ${key.path}.`)
  const signature = await signChecked(env.signer, key, PEOPLE_NAMESPACES.delegate, bytes)

  const chosen = args.text('out')
  const file = chosen ? at(env, chosen) : join(env.cwd, `delegation-${short(id)}.json`)
  const delegation: Delegation = { bytes, signer: { key: key.line, keylog: identity.state.head, signature } }
  writeNew(file, jsonText(delegationToJson(delegation)))
  report(
    env.io,
    args.flag('json'),
    { id, file, person: record.person, agent: agentId, kinds, count, expires: record.expires },
    [`Grant ${id}`, `Wrote ${file}`, 'Give this file to the agent. The agent signs drafts only, never a release.'],
  )
  return EXIT.ok
}

const draft: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    DRAFT_USAGE,
    {
      delegation: { type: 'string' },
      key: { type: 'string' },
      number: { type: 'string' },
      note: { type: 'string' },
      out: { type: 'string' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok
  const delegationPath = args.text('delegation')
  const keyPath = args.text('key')
  const number = wholeNumber(args.text('number'), 'number', 1, Number.MAX_SAFE_INTEGER)
  if (delegationPath === undefined || keyPath === undefined || number === undefined) throw wrongUse(DRAFT_USAGE)
  let note: string | null
  try {
    note = draftNote(args.text('note'))
  } catch (error) {
    throw wrongUse(reason(error))
  }

  const packagePath = at(env, args.positionals[0]!)
  const manifest = await readPackage(packagePath)
  const file = at(env, delegationPath)
  const delegation = readDelegationFile(file)
  const given = grantOf(delegation, file)
  if (!given.kinds.includes(DRAFT)) throw new Failure('This grant does not allow drafts. Ask the person for one.')
  if (number > given.count)
    throw new Failure(`The grant allows ${given.count} drafts. Give --number from 1 to ${given.count}.`)
  if (ended(given.expires, env.now()))
    throw new Failure(`The grant ended at ${given.expires}. Ask the person for a new grant.`)
  const key = readKeyFile(at(env, keyPath))
  if (key.line !== given.agent)
    throw new Failure('This key is not the agent key of the grant. Use the key that the grant names.')

  const work = encodeDraft(manifest, note)
  const input = await delegatedInput(delegation.bytes, { kind: DRAFT, number, bytes: work })
  const agentSignature = await env.signer.sign(key, DRAFT_NAMESPACE, input)
  // Only a signature that a reader accepts leaves the tool.
  const own = await verifySignature(agentSignature, input, {
    namespace: DRAFT_NAMESPACE,
    key: readPublicKey(key.line).blob,
    present: false,
  })
  if (own.status !== 'valid') throw new Failure(`The signature of ${key.path} is not good: ${own.reason}`)

  const chosen = args.text('out')
  const name = basename(packagePath).replace(/\.scape$/, '')
  const out = chosen ? at(env, chosen) : join(dirname(packagePath), `${name}.draft-${number}.json`)
  const signed: DraftFile = { work, kind: DRAFT, number, namespace: DRAFT_NAMESPACE, agentSignature, delegation }
  writeNew(out, jsonText(draftToJson(signed)))
  const grantId = await recordId('stmt1', delegation.bytes)
  report(env.io, args.flag('json'), { file: out, grant: grantId, number, count: given.count, manifest, note }, [
    `Draft ${number} of ${given.count} for ${manifest}`,
    `Wrote ${out}`,
    NOT_A_RELEASE,
  ])
  return EXIT.ok
}

/** The key log of the person: the reader's own identity, or a contact. */
async function personLog(home: string, person: string): Promise<LogState | undefined> {
  if (hasIdentity(home)) {
    const identity = await loadIdentity(home)
    if (identity.config.person === person) return identity.state
  }
  return contactLog(home, person)
}

function exitOf(status: string): number {
  if (status === 'valid') return EXIT.ok
  if (status === 'cannot-verify') return EXIT.unknown
  return EXIT.failed
}

const check: Command = async (argv, env) => {
  const args = readArgs(
    argv,
    env.io,
    CHECK_USAGE,
    { package: { type: 'string' }, accept: { type: 'boolean' } },
    { min: 1, max: 1 },
  )
  if (!args) return EXIT.ok
  const path = at(env, args.positionals[0]!)
  let signed: DraftFile
  try {
    signed = draftFromJson(readJson(path, MAX_FILE, 'draft file'))
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The draft file ${path} cannot be read: ${reason(error)}`)
  }
  const given = grantOf(signed.delegation, path)
  const person = await personLog(env.home, given.person)
  if (!person)
    throw new Failure(
      `You do not have the key log of this person. Add ${given.person} as a contact and check again.`,
      EXIT.unknown,
    )

  const slots = readSlots(env.home)
  // The check writes to a copy. Only --accept stores the copy, and only after a valid check.
  const accepted = new Map(slots.accepted)
  let result = await verifyDelegated(
    {
      bytes: signed.work,
      kind: signed.kind,
      number: signed.number,
      namespace: signed.namespace,
      agentSignature: signed.agentSignature,
    },
    signed.delegation,
    { person, now: env.now(), accepted },
  )
  let work: Draft | undefined
  try {
    work = readDraft(signed.work)
  } catch (error) {
    if (result.status === 'valid') result = { status: 'invalid', reason: `The work is not a draft: ${reason(error)}` }
  }

  const packageFile = args.text('package')
  if (packageFile !== undefined) {
    const manifest = await readPackage(at(env, packageFile))
    if (work?.manifest !== manifest)
      throw new Failure(`The draft does not name the package ${packageFile}. Check that you have the right package.`)
  }

  const stored = result.status === 'valid' && args.flag('accept')
  if (stored) writeSlots(env.home, { ...slots, accepted })
  else if (args.flag('accept')) env.io.err('Nothing is stored: the draft is not valid.')

  const agent = await agentPrint(given.agent)
  const value = {
    status: result.status,
    reason: result.reason ?? null,
    person: given.person,
    agent,
    kind: signed.kind,
    number: signed.number,
    count: given.count,
    expires: given.expires,
    manifest: work?.manifest ?? null,
    note: work?.note ?? null,
    accepted: stored,
  }
  report(env.io, args.flag('json'), value, [
    `Status: ${result.status}${result.reason ? ` (${result.reason})` : ''}`,
    `Person: ${given.person}`,
    `Agent: ${agent}`,
    `Kind: ${signed.kind}, number ${signed.number} of ${given.count}`,
    `Grant ends: ${given.expires}`,
    `Manifest: ${work?.manifest ?? 'unknown'}`,
    `Note: ${work?.note ?? 'none'}`,
    ...(stored ? ['You accepted this work for this number.'] : []),
    NOT_A_RELEASE,
  ])
  return exitOf(result.status)
}

const ACTIONS: Readonly<Record<string, Command>> = { grant, draft, check }

export const run: Command = async (argv, env) => {
  const [action, ...rest] = argv
  if (action === '--help' || action === '-h') {
    env.io.out(USAGE)
    return EXIT.ok
  }
  const chosen = action !== undefined && Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined
  if (!chosen) throw wrongUse(USAGE)
  return chosen(rest, env)
}
