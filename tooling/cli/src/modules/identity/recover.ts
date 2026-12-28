import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  GUARDIAN_CONSENT_WARNING,
  GUARDIAN_RECOVERY_NAMESPACE,
  KEYLOG_NAMESPACE,
  MAX_ENTRY_BYTES,
  compareLogs,
  encodeEntry,
  fingerprint,
  keyLine,
  readPublicKey,
  recordId,
  type GuardianSigner,
  type Signed,
} from '../../deps.ts'
import { readArgs } from '../shared/args.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { plain } from '../shared/_domain/plain.ts'
import { PERSON } from '../shared/_domain/shape.ts'
import { jsonText, privateDir, readJson, writeWhole } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { readKeyFile, type KeyFile } from './_domain/keys.ts'
import {
  RECOVERY_APPROVAL_KIND,
  RECOVERY_REQUEST_KIND,
  decodeRecoveryApproval,
  decodeRecoveryRequest,
  guardianRotationEntry,
  mergeRecoverySignatures,
  selectGuardianSigningKeys,
  type RecoveryApproval,
  type RecoveryRequest,
} from './_domain/recovery.ts'
import { contactRecord, keyLogFile, localLogReader, logField } from './_repo/contacts.ts'
import { hasIdentity, identityFiles, loadIdentity, saveIdentity, saveKeyLog } from './_repo/home.ts'
import { nodeAddress, readConfig, type IdentityConfig } from './_schemas/config.ts'
import { logToJson } from './_schemas/keylog.ts'
import { readDeviceArgs, readRecoveryArgs } from './_services/key-args.ts'
import { signChecked } from './_services/signer.ts'
import { send } from './rotate.ts'

const MAX_FILE = 4 * 1024 * 1024

const USAGE = `xpscapes recover <draft|approve|finish> [options]

Recovers an identity with k-of-n social guardians when a device or recovery key is lost.

  draft     Build a recovery request signed by your new device key(s), pinning each guardian's local key log head.
  approve   As a guardian, verify a recovery request and sign it under ${GUARDIAN_RECOVERY_NAMESPACE}.
  finish    Merge guardian approvals, verify the recovered key log locally, and save or send it.

Run xpscapes recover <subcommand> --help for the options of each step.

Note: ${GUARDIAN_CONSENT_WARNING}`

const DRAFT_USAGE = `xpscapes recover draft --log <keylog.json> --key <new-key> --guardian <person1> --guardian <person2> [options]

  --log <file>         The old key log (keylog.json or a contact/node JSON with a "log" field).
  --key <file>         Your new primary device key.
  --backup <file>      An optional second device key.
  --pq <file>          An optional hybrid post-quantum key file.
  --recovery <file>    Optional new recovery public key(s) for future self-rotations.
  --guardian <id>      A guardian person ID (keylog1:...) from the old key log (repeatable, >= threshold).
  --software           Accept a software key file in place of a hardware key.
  --out <file>         Write the portable recovery request JSON to this file (otherwise prints JSON to stdout).`

const APPROVE_USAGE = `xpscapes recover approve <request.json> [--out <approval.json>]

Verifies a friend's recovery request and signs it with your guardian key(s) under ${GUARDIAN_RECOVERY_NAMESPACE}.

  --out <file>         Write the portable guardian approval JSON to this file (otherwise prints JSON to stdout).`

const FINISH_USAGE = `xpscapes recover finish <request.json> --approval <a1.json> --approval <a2.json> [options]

Merges guardian approvals with the recovery request and verifies the complete key log against local guardian contacts.

  --approval <file>    A guardian approval JSON file (repeatable).
  --out <file>         Write the verified recovered keylog.json to this path.
  --save               Save the recovered key log to $XPSCAPES_HOME/identity/.
  --key <file>         Optional new primary key path to store in identity/config.json with --save.
  --backup <file>      Optional backup key path to store in identity/config.json with --save.
  --pq <file>          Optional PQ key path to store in identity/config.json with --save.
  --label <text>       Optional display label to store in identity/config.json with --save.
  --send               Send the recovered key log to your nodes (and any --node).
  --node <address>     A node to send the recovered key log to (repeatable).`

const printFp = async (line: string) => fingerprint(readPublicKey(line).blob)

function readAnyLogFile(path: string): Signed[] {
  const raw = readJson(path, MAX_FILE, 'key log file')
  try {
    return Array.isArray(raw) ? keyLogFile(raw) : logField(raw)
  } catch (error) {
    throw new Failure(`The key log at ${plain(path)} cannot be read: ${reason(error)}`)
  }
}

async function runDraft(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(argv, env.io, DRAFT_USAGE, {
    log: { type: 'string' },
    key: { type: 'string' },
    backup: { type: 'string' },
    pq: { type: 'string' },
    recovery: { type: 'string', multiple: true },
    guardian: { type: 'string', multiple: true },
    software: { type: 'boolean' },
    out: { type: 'string' },
  })
  if (!args) return 0

  const logPath = args.text('log')
  if (!logPath) throw wrongUse('Give the old key log with --log <keylog.json>.\n\n' + DRAFT_USAGE)
  const oldLog = readAnyLogFile(resolve(env.cwd, logPath))
  const checked = await localLogReader(env.home)(oldLog)
  if (checked.status === 'cannot-verify')
    throw new Failure(`This computer cannot verify the old key log: ${plain(checked.reason)}`, EXIT.unknown)
  if (checked.status !== 'valid')
    throw new Failure(`The old key log is not valid at entry ${checked.at}: ${plain(checked.reason)}`)

  const oldState = checked.state
  const before = oldState.entries.at(-1)!
  if (!before.entry.guardians) {
    throw new Failure('The old key log has no guardians configured. Guardian recovery is not available.')
  }

  const requestedGuardians = args.texts('guardian')
  if (!requestedGuardians.length) {
    throw wrongUse(`Give at least ${before.entry.guardians.threshold} --guardian <keylog1:...> IDs.\n\n` + DRAFT_USAGE)
  }
  for (const id of requestedGuardians) {
    if (!PERSON.test(id)) throw wrongUse(`Invalid guardian ID: ${plain(id, 80)}. Expected keylog1:<64 hex>.`)
    if (!before.entry.guardians.members.includes(id)) {
      throw new Failure(`${id} is not a guardian in the old key log.`)
    }
  }
  if (new Set(requestedGuardians).size !== requestedGuardians.length) {
    throw wrongUse('You named one guardian more than once.')
  }
  if (requestedGuardians.length < before.entry.guardians.threshold) {
    throw new Failure(
      `Guardian recovery requires at least ${before.entry.guardians.threshold} guardians, got ${requestedGuardians.length}.`,
    )
  }

  // Pin each guardian's verified local contact head from env.home/contacts/.
  const pinnedSigners: GuardianSigner[] = []
  for (const gPerson of requestedGuardians) {
    const contact = await contactRecord(env.home, gPerson)
    if (!contact) {
      throw new Failure(
        `Missing local contact for guardian ${gPerson}. Add their verified key log first with xpscapes contact add.`,
        EXIT.unknown,
      )
    }
    pinnedSigners.push({ person: contact.person, keylog: contact.state.head })
  }

  const { devices } = readDeviceArgs(args, env.cwd, DRAFT_USAGE, { requireRecovery: false })
  const nextRecovery = readRecoveryArgs(args, env.cwd, DRAFT_USAGE, { required: false })
  const newLines = devices.map((k) => k.line)
  const added = devices.filter((k) => !before.entry.devices.includes(k.line))

  const devicesEver = new Set(oldState.entries.flatMap((item) => item.entry.devices))
  if (added.some((k) => devicesEver.has(k.line))) {
    throw new Failure('A device key that an earlier entry removed cannot be added again. Use a new device key.')
  }
  if (nextRecovery.keys.some((k) => devicesEver.has(k.line))) {
    throw new Failure('A recovery key cannot be a key that is or was a device key.')
  }
  const revealed = new Set(oldState.entries.flatMap((item) => (item.entry.reveals ?? []).map((r) => keyLine(r))))
  if (newLines.some((line) => revealed.has(line))) {
    throw new Failure('A key that rotated the log before cannot be a device key.')
  }

  for (const k of added) {
    if (!env.signer.holds(k)) {
      throw new Failure(
        `The new device key ${plain(k.path)} is not on this computer: only its public part is here. Nothing was signed.`,
      )
    }
    const refusal = env.signer.refusal?.(k)
    if (refusal !== undefined) throw new Failure(`${plain(k.path)}: ${refusal} Nothing was signed.`)
  }

  const entry = await guardianRotationEntry(
    before,
    newLines,
    nextRecovery.keys.map((k) => k.line),
    pinnedSigners,
  )
  const bytes = encodeEntry(entry)
  if (bytes.byteLength > MAX_ENTRY_BYTES) {
    throw new Failure(`The recovery entry exceeds the ${MAX_ENTRY_BYTES}-byte protocol limit.`)
  }
  const entryId = await recordId('keylog1', bytes)

  env.io.err(`Drafting guardian recovery for ${oldState.person} (entry ${entry.seq}).`)
  for (const k of added) env.io.err(`  New device  ${k.type}  ${await printFp(k.line)}  ${plain(k.path)}`)
  for (const s of entry.guardianSigners!) env.io.err(`  Guardian    ${s.person}  (pinned ${s.keylog})`)
  env.io.err(`  Warning: ${GUARDIAN_CONSENT_WARNING}`)

  const deviceSignatures: string[] = []
  for (const k of added) {
    deviceSignatures.push(await signChecked(env.signer, k, KEYLOG_NAMESPACE, bytes))
  }

  const request: RecoveryRequest = {
    v: 1,
    kind: RECOVERY_REQUEST_KIND,
    person: oldState.person,
    entryId,
    log: logToJson(oldLog),
    entryBytes: toBase64(bytes),
    deviceSignatures,
  }

  const outPath = args.text('out')
  if (outPath) {
    const resolvedOut = resolve(env.cwd, outPath)
    writeWhole(resolvedOut, jsonText(request))
    report(
      env.io,
      args.flag('json'),
      { person: oldState.person, entryId, out: resolvedOut, guardians: entry.guardianSigners },
      [
        `Wrote recovery request for ${oldState.person} to ${plain(resolvedOut)}.`,
        `Entry ID: ${entryId}`,
        'Send this file to each pinned guardian and ask them to run: xpscapes recover approve <request.json> --out <approval.json>',
      ],
    )
  } else {
    env.io.out(JSON.stringify(request, null, 2))
  }
  return 0
}

function localKeysForHead(config: IdentityConfig, headDevices: readonly string[]): KeyFile[] {
  const keys: KeyFile[] = []
  for (const path of [config.primaryKeyPath, config.backupKeyPath, config.pqKeyPath]) {
    if (path === undefined || !existsSync(path + '.pub')) continue
    const k = readKeyFile(path)
    if (headDevices.includes(k.line)) keys.push(k)
  }
  return keys
}

async function runApprove(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(
    argv,
    env.io,
    APPROVE_USAGE,
    {
      out: { type: 'string' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return 0
  const reqPath = args.positionals[0]
  if (!reqPath)
    throw wrongUse('Give the recovery request file: xpscapes recover approve <request.json>.\n\n' + APPROVE_USAGE)

  const self = await loadIdentity(env.home)
  const raw = readJson(resolve(env.cwd, reqPath), MAX_FILE, 'recovery request')
  const { request, log: targetLog, entryBytes, entry } = decodeRecoveryRequest(raw)

  const checkedTarget = await localLogReader(env.home)(targetLog)
  if (checkedTarget.status === 'cannot-verify')
    throw new Failure(`This computer cannot verify the target key log: ${plain(checkedTarget.reason)}`, EXIT.unknown)
  if (checkedTarget.status !== 'valid')
    throw new Failure(`The target key log in the request is not valid: ${plain(checkedTarget.reason)}`)
  if (checkedTarget.state.person !== request.person) {
    throw new Failure('The recovery request person ID does not match the embedded key log.')
  }

  const actualEntryId = await recordId('keylog1', entryBytes)
  if (actualEntryId !== request.entryId) {
    throw new Failure('The recovery request entryId does not match entryBytes.')
  }
  if (entry.previous !== checkedTarget.state.head || entry.seq !== checkedTarget.state.entries.length) {
    throw new Failure('The recovery entry does not continue the head of the embedded key log.')
  }

  const targetHead = checkedTarget.state.entries.at(-1)!.entry
  if (!targetHead.guardians || !targetHead.guardians.members.includes(self.config.person)) {
    throw new Failure(
      `Your identity (${self.config.person}) is not an authorized guardian on the current head of ${request.person}. Nothing was signed.`,
    )
  }

  const myPin = entry.guardianSigners?.find((s) => s.person === self.config.person)
  if (!myPin) {
    throw new Failure(`Your identity (${self.config.person}) is not listed as a guardian signer in this request.`)
  }
  const pinnedSelfEntry = self.state.entries.find((e) => e.id === myPin.keylog)
  if (!pinnedSelfEntry) {
    throw new Failure(
      `The request pins head ${myPin.keylog} of your identity, which is not in your local key log. Nothing was signed.`,
    )
  }

  const candidateKeys = localKeysForHead(self.config, pinnedSelfEntry.entry.devices)
  const signingKeys = selectGuardianSigningKeys(
    pinnedSelfEntry.entry,
    candidateKeys,
    checkedTarget.state,
    entry.devices,
  )

  for (const k of signingKeys) {
    if (!env.signer.holds(k)) {
      throw new Failure(`Your guardian signing key ${plain(k.path)} is not on this computer. Nothing was signed.`)
    }
    const refusal = env.signer.refusal?.(k)
    if (refusal !== undefined) throw new Failure(`${plain(k.path)}: ${refusal} Nothing was signed.`)
  }

  const guardiansChanged =
    entry.guardians === undefined ||
    entry.guardians.threshold !== targetHead.guardians.threshold ||
    entry.guardians.members.length !== targetHead.guardians.members.length ||
    entry.guardians.members.some((m, i) => m !== targetHead.guardians!.members[i])

  env.io.err(`Guardian recovery approval consent summary:`)
  env.io.err(`  Target person : ${request.person}`)
  env.io.err(`  Previous head : ${checkedTarget.state.head}`)
  env.io.err(`  New entry ID  : ${request.entryId}`)
  for (const d of entry.devices) env.io.err(`  New device    : ${d.slice(0, d.indexOf(' '))}  ${await printFp(d)}`)
  env.io.err(`  Next recovery : ${entry.next.length} committed recovery key(s)`)
  if (entry.guardians) {
    env.io.err(
      `  Guardians     : ${entry.guardians.threshold} of ${entry.guardians.members.length}${guardiansChanged ? ' (CHANGED from previous head!)' : ' (unchanged)'}`,
    )
    for (const member of entry.guardians.members) env.io.err(`                  ${member}`)
  } else {
    env.io.err(`  Guardians     : CLEARED (CHANGED from previous head!)`)
  }
  env.io.err(`  Warning       : ${GUARDIAN_CONSENT_WARNING}`)

  const signatures: string[] = []
  for (const k of signingKeys) {
    signatures.push(await signChecked(env.signer, k, GUARDIAN_RECOVERY_NAMESPACE, entryBytes))
  }

  const approval: RecoveryApproval = {
    v: 1,
    kind: RECOVERY_APPROVAL_KIND,
    guardian: self.config.person,
    keylog: pinnedSelfEntry.id,
    entryId: request.entryId,
    signatures,
  }

  const outPath = args.text('out')
  if (outPath) {
    const resolvedOut = resolve(env.cwd, outPath)
    writeWhole(resolvedOut, jsonText(approval))
    report(
      env.io,
      args.flag('json'),
      { guardian: approval.guardian, keylog: approval.keylog, entryId: approval.entryId, out: resolvedOut },
      [
        `Wrote guardian approval for ${request.person} to ${plain(resolvedOut)}.`,
        'Return this approval file to the account owner so they can run xpscapes recover finish.',
      ],
    )
  } else {
    env.io.out(JSON.stringify(approval, null, 2))
  }
  return 0
}

async function runFinish(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(
    argv,
    env.io,
    FINISH_USAGE,
    {
      approval: { type: 'string', multiple: true },
      out: { type: 'string' },
      save: { type: 'boolean' },
      send: { type: 'boolean' },
      node: { type: 'string', multiple: true },
      key: { type: 'string' },
      backup: { type: 'string' },
      pq: { type: 'string' },
      label: { type: 'string' },
    },
    { min: 1, max: 1 },
  )
  if (!args) return 0
  const reqPath = args.positionals[0]
  if (!reqPath)
    throw wrongUse(
      'Give the recovery request file: xpscapes recover finish <request.json> --approval <file>...\n\n' + FINISH_USAGE,
    )

  const approvalPaths = args.texts('approval')
  if (!approvalPaths.length) {
    throw wrongUse('Give at least two --approval <file> arguments.\n\n' + FINISH_USAGE)
  }

  const {
    request,
    log: oldLog,
    entryBytes,
    entry,
  } = decodeRecoveryRequest(readJson(resolve(env.cwd, reqPath), MAX_FILE, 'recovery request'))
  const actualEntryId = await recordId('keylog1', entryBytes)
  if (actualEntryId !== request.entryId) {
    throw new Failure('The recovery request entryId does not match entryBytes.')
  }

  const approvals = approvalPaths.map((p) =>
    decodeRecoveryApproval(readJson(resolve(env.cwd, p), MAX_FILE, 'guardian approval')),
  )
  const signatures = mergeRecoverySignatures(
    request.deviceSignatures,
    approvals,
    request.entryId,
    entry.guardianSigners ?? [],
  )

  const fullLog: Signed[] = [...oldLog, { bytes: entryBytes, signatures }]
  const verified = await localLogReader(env.home)(fullLog)
  if (verified.status === 'cannot-verify') {
    throw new Failure(
      `This computer cannot verify the recovered key log: ${plain(verified.reason)}. Add the guardians as local contacts first.`,
      EXIT.unknown,
    )
  }
  if (verified.status !== 'valid') {
    throw new Failure(`The recovered key log is not valid at entry ${verified.at}: ${plain(verified.reason)}`)
  }
  if (verified.state.person !== request.person) {
    throw new Failure('The recovered key log does not match the person ID of the request.')
  }

  const outPath = args.text('out')
  if (outPath) {
    writeWhole(resolve(env.cwd, outPath), jsonText(logToJson(fullLog)))
  }

  const extraNodes = args.texts('node').map((n) => {
    try {
      return nodeAddress(n)
    } catch (error) {
      throw wrongUse(reason(error))
    }
  })

  let savedIdentity: Awaited<ReturnType<typeof loadIdentity>> | undefined
  if (args.flag('save')) {
    const keyPathArg = args.text('key')
    const backupPathArg = args.text('backup')
    const pqPathArg = args.text('pq')
    if (hasIdentity(env.home)) {
      const existing = await loadIdentity(env.home)
      if (existing.config.person !== verified.state.person) {
        throw new Failure(
          `This computer holds a different identity (${existing.config.person}). Refusing to overwrite with ${verified.state.person}.`,
        )
      }
      const rel = compareLogs(verified.state, existing.state)
      if (rel !== 'same' && rel !== 'ahead') {
        throw new Failure(
          'This recovered key log does not continue the key log saved on this computer (it is older or conflicts with a competing change). Nothing was written.',
        )
      }
      const nextConfig: IdentityConfig = {
        person: existing.config.person,
        label: args.text('label') ?? existing.config.label,
        primaryKeyPath: keyPathArg ? resolve(env.cwd, keyPathArg) : existing.config.primaryKeyPath,
        ...(backupPathArg
          ? { backupKeyPath: resolve(env.cwd, backupPathArg) }
          : existing.config.backupKeyPath
            ? { backupKeyPath: existing.config.backupKeyPath }
            : {}),
        ...(pqPathArg
          ? { pqKeyPath: resolve(env.cwd, pqPathArg) }
          : existing.config.pqKeyPath
            ? { pqKeyPath: existing.config.pqKeyPath }
            : {}),
        nodes: [...new Set([...existing.config.nodes, ...extraNodes])],
      }
      readConfig(nextConfig)
      saveIdentity(env.home, nextConfig, fullLog)
      savedIdentity = { config: nextConfig, log: fullLog, state: verified.state }
    } else if (keyPathArg) {
      const nextConfig: IdentityConfig = {
        person: verified.state.person,
        label: args.text('label') ?? (env.vars.USER || 'me'),
        primaryKeyPath: resolve(env.cwd, keyPathArg),
        ...(backupPathArg ? { backupKeyPath: resolve(env.cwd, backupPathArg) } : {}),
        ...(pqPathArg ? { pqKeyPath: resolve(env.cwd, pqPathArg) } : {}),
        nodes: [...new Set(extraNodes)],
      }
      readConfig(nextConfig)
      saveIdentity(env.home, nextConfig, fullLog)
      savedIdentity = { config: nextConfig, log: fullLog, state: verified.state }
    } else {
      privateDir(env.home)
      privateDir(join(env.home, 'identity'))
      saveKeyLog(env.home, fullLog)
    }
  }

  let sent: Awaited<ReturnType<typeof send>> = []
  if (args.flag('send')) {
    const configForSend: IdentityConfig = savedIdentity?.config ?? {
      person: verified.state.person,
      label: args.text('label') ?? 'me',
      primaryKeyPath: args.text('key') ? resolve(env.cwd, args.text('key')!) : join(env.home, 'identity', 'key'),
      nodes: extraNodes,
    }
    const targetNodes = [...new Set([...configForSend.nodes, ...extraNodes])]
    if (!targetNodes.length) {
      throw wrongUse('Give at least one node with --node <address> to send the recovered key log.')
    }
    sent = await send(env, { config: configForSend, log: fullLog, state: verified.state }, targetNodes)
  }

  report(
    env.io,
    args.flag('json'),
    {
      person: verified.state.person,
      head: verified.state.head,
      entries: verified.state.entries.length,
      ...(outPath ? { out: resolve(env.cwd, outPath) } : {}),
      saved: args.flag('save'),
      ...(args.flag('send') ? { sent } : {}),
    },
    [
      `Recovered identity ${verified.state.person}.`,
      `Key log: ${verified.state.entries.length} entries, head ${verified.state.head}`,
      ...(outPath ? [`Wrote ${plain(resolve(env.cwd, outPath))}`] : []),
      ...(args.flag('save') ? [`Saved to ${identityFiles(env.home).keylog}`] : []),
    ],
  )
  return 0
}

export const run: Command = async (argv, env) => {
  const [sub, ...rest] = argv
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    env.io.out(USAGE)
    return sub ? EXIT.ok : EXIT.usage
  }
  if (sub === 'draft') return runDraft(rest, env)
  if (sub === 'approve') return runApprove(rest, env)
  if (sub === 'finish') return runFinish(rest, env)
  throw wrongUse(`xpscapes recover has no subcommand ${plain(sub, 40)}.\n\n` + USAGE)
}
