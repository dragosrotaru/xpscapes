/**
 * Surroundings for the tests of `xpscapes owners`: persons with a home folder each, a hardware stand-in `a` and a
 * recovery key `paper`, a signer that counts the signatures of each key, one shared Scape folder, and a snapshot
 * of the folders to prove that a refusal writes nothing. Only tests import this file.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { encodeRotation, type OwnerPolicy, type PolicyRotation } from '../../deps.ts'
import { start } from '../../main.ts'
import { makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { contactFile } from '../identity/_repo/contacts.ts'
import { identityFiles, loadIdentity, type Identity } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { makePolicy } from '../scape/_schemas/project.ts'
import { jsonText } from '../shared/_services/files.ts'
import { ownersFileFromJson, ownersFileToJson } from './_schemas/owners-file.ts'
import { decodeOwners, ownersFileName } from './_repo/history.ts'

export type Who = Awaited<ReturnType<typeof person>>

/** A person with an identity made by `xpscapes init`, and a signer that counts each signature by key name. */
export async function person(label: string, options: { hybrid?: boolean } = {}) {
  const t = testEnv()
  const made = await makeIdentity(t, { hybrid: options.hybrid ?? false })
  // The label of the identity is the name that the plain words give to this person.
  const config = identityFiles(t.env.home).config
  writeFileSync(config, jsonText({ ...(JSON.parse(readFileSync(config, 'utf8')) as object), label }))
  const counts = new Map<string, number>()
  const inner = t.env.signer
  t.env.signer = {
    async sign(key, namespace, bytes) {
      const name = basename(key.path)
      counts.set(name, (counts.get(name) ?? 0) + 1)
      return inner.sign(key, namespace, bytes)
    },
    holds: (key) => inner.holds(key),
  }
  return {
    label,
    t,
    id: made.config.person,
    hybrid: made.hybrid,
    /** The path of the recovery key. */
    paper: join(t.dir, 'keys', 'paper'),
    run: (...argv: string[]) => start(argv, t.env),
    /** The signatures of each key since the last call, and the output. */
    touches(): Record<string, number> {
      const out = Object.fromEntries(counts)
      counts.clear()
      return out
    },
    out: () => t.takeOut(),
    err: () => t.takeErr(),
    identity: (): Promise<Identity> => loadIdentity(t.env.home),
  }
}

/** Puts the key log of `of` into the contacts of `into`, under the label of `of`. */
export async function contact(into: Who, of: Who): Promise<void> {
  const identity = await of.identity()
  const file = contactFile(into.t.env.home, of.id)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(
    file,
    jsonText({ person: of.id, personHex: of.id.slice(8), displayName: of.label, log: logToJson(identity.log) }),
  )
}

/** Persons who know each other, and one Scape folder with the first policy of `owners` at `threshold`. */
export async function world(
  labels: string[],
  owners: string[],
  threshold: number,
  /** The head signers of the first policy, by label. */
  headSigners?: { owners: string[]; threshold: number },
) {
  const people = new Map<string, Who>()
  for (const label of labels) people.set(label, await person(label))
  for (const a of people.values()) for (const b of people.values()) if (a !== b) await contact(a, b)
  const first: OwnerPolicy = makePolicy({
    owners: owners.map((label) => people.get(label)!.id),
    threshold,
    ...(headSigners && {
      headSigners: {
        owners: headSigners.owners.map((label) => people.get(label)!.id),
        threshold: headSigners.threshold,
      },
    }),
  })
  const host = people.get(labels[0]!)!
  const { root, project } = makeScape(host.t, 'aurora', undefined, { policy: first })
  for (const p of people.values()) p.t.env.cwd = root
  return {
    root,
    project,
    first,
    who: (label: string) => people.get(label)!,
    people: [...people.values()],
    cleanup: () => {
      for (const p of people.values()) p.t.cleanup()
    },
  }
}

/** Each file under the folders, but `.git`: the proof that a command wrote nothing. */
export function snapshot(...dirs: string[]): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string) => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names.toSorted()) {
      if (name === '.git') continue
      const path = join(dir, name)
      try {
        out.set(path, readFileSync(path).toString('base64'))
      } catch {
        walk(path)
      }
    }
  }
  for (const dir of dirs) walk(dir)
  return out
}

/** The owners files of the folder, by name. */
export const ownersFiles = (root: string) =>
  existsSync(join(root, 'releases'))
    ? readdirSync(join(root, 'releases'))
        .filter((name) => name.startsWith('owners-'))
        .toSorted()
    : []

/** Reads the record of an owners file. */
export function readOwners(root: string, name: string) {
  const file = ownersFileFromJson(JSON.parse(readFileSync(join(root, 'releases', name), 'utf8')))
  const decoded = decodeOwners(file.record)
  return { ...file, decoded }
}

/**
 * Writes an owners file with a record that a program changed: `edit` gets the change and gives the new one. The
 * file keeps the logs. It gives the name of the new file.
 */
export async function edited(root: string, name: string, edit: (change: PolicyRotation) => PolicyRotation) {
  const file = readOwners(root, name)
  if (file.decoded.kind !== 'change') throw Error('Not a change.')
  const record = encodeRotation(edit(file.decoded.record))
  const out = await ownersFileName(record)
  writeFileSync(join(root, 'releases', out), jsonText(ownersFileToJson({ record, logs: file.logs })))
  return out
}

export type { TestEnv }
