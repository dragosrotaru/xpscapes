import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GUARDIAN_CONSENT_WARNING, KEYLOG_NAMESPACE, encodeEntry, encodeRecord, recordId } from '../../deps.ts'
import { start } from '../../main.ts'
import { addContact, makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { identityFiles, loadIdentity } from './_repo/home.ts'
import { logFromJson } from './_schemas/keylog.ts'

const envs: TestEnv[] = []
function freshEnv(): TestEnv {
  const t = testEnv()
  envs.push(t)
  return t
}

afterEach(() => {
  while (envs.length) envs.pop()!.cleanup()
})

describe('CLI guardian enrollment (init & rotate) and full xpscapes recover workflow', () => {
  it('supports --guardian and --guardian-threshold on init without --recovery, enforcing all rules', async () => {
    const g1Env = freshEnv()
    const g2Env = freshEnv()
    const g3Env = freshEnv()
    const g1 = await makeIdentity(g1Env, { hybrid: false })
    const g2 = await makeIdentity(g2Env, { hybrid: false })
    const g3 = await makeIdentity(g3Env, { hybrid: false })

    const owner = freshEnv()
    const dev = owner.hardware('dev')

    // Threshold < 2 refused
    expect(
      await start(
        [
          'init',
          '--key',
          dev.path,
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--guardian-threshold',
          '1',
        ],
        owner.env,
      ),
    ).toBe(1)
    expect(owner.takeErr()).toContain('from 2 to 2')

    // Single guardian refused
    expect(await start(['init', '--key', dev.path, '--guardian', g1.config.person], owner.env)).toBe(1)
    expect(owner.takeErr()).toContain('at least 2 guardians')

    // Duplicate guardian refused
    expect(
      await start(
        ['init', '--key', dev.path, '--guardian', g1.config.person, '--guardian', g1.config.person],
        owner.env,
      ),
    ).toBe(1)
    expect(owner.takeErr()).toContain('more than once')

    // Valid 2-of-3 guardian init with NO --recovery prints GUARDIAN_CONSENT_WARNING and stores empty next[]
    expect(
      await start(
        [
          'init',
          '--key',
          dev.path,
          '--guardian',
          g3.config.person,
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--guardian-threshold',
          '2',
          '--json',
        ],
        owner.env,
      ),
    ).toBe(0)
    const errText = owner.takeErr()
    expect(errText).toContain(GUARDIAN_CONSENT_WARNING)
    const loaded = await loadIdentity(owner.env.home)
    const head = loaded.state.entries[0]!.entry
    expect(head.next).toEqual([])
    expect(head.guardians).toEqual({
      threshold: 2,
      members: [g1.config.person, g2.config.person, g3.config.person].toSorted(),
    })
  })

  it('supports adding, updating, and --clear-guardians on rotate (refusing self-guardian)', async () => {
    const g1 = await makeIdentity(freshEnv(), { hybrid: false })
    const g2 = await makeIdentity(freshEnv(), { hybrid: false })
    const owner = freshEnv()
    const me = await makeIdentity(owner, { hybrid: false })
    const devA = join(owner.dir, 'keys', 'a')
    const paper = join(owner.dir, 'keys', 'paper')
    const spare1 = owner.software('spare1')
    const spare2 = owner.software('spare2')

    // Self-guardian refused
    expect(
      await start(
        [
          'rotate',
          '--with',
          paper,
          '--key',
          devA,
          '--recovery',
          spare1.path + '.pub',
          '--guardian',
          me.config.person,
          '--guardian',
          g1.config.person,
        ],
        owner.env,
      ),
    ).toBe(1)
    expect(owner.takeErr()).toContain('yourself as a guardian')

    // Enroll 2-of-2 guardians via rotate (keeping recovery key so we can test --clear-guardians next)
    expect(
      await start(
        [
          'rotate',
          '--with',
          paper,
          '--key',
          devA,
          '--recovery',
          spare1.path + '.pub',
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--guardian-threshold',
          '2',
          '--offline',
        ],
        owner.env,
      ),
    ).toBe(0)
    expect(owner.takeErr()).toContain(GUARDIAN_CONSENT_WARNING)
    let loaded = await loadIdentity(owner.env.home)
    expect(loaded.state.entries.at(-1)!.entry.guardians).toEqual({
      threshold: 2,
      members: [g1.config.person, g2.config.person].toSorted(),
    })

    // --clear-guardians without --recovery refused (entry would have neither next nor guardians)
    expect(
      await start(['rotate', '--with', spare1.path, '--key', devA, '--clear-guardians', '--offline'], owner.env),
    ).toBe(2)
    expect(owner.takeErr()).toContain('--recovery')

    // --clear-guardians with --recovery succeeds
    expect(
      await start(
        [
          'rotate',
          '--with',
          spare1.path,
          '--key',
          devA,
          '--recovery',
          spare2.path + '.pub',
          '--clear-guardians',
          '--offline',
        ],
        owner.env,
      ),
    ).toBe(0)
    loaded = await loadIdentity(owner.env.home)
    expect(loaded.state.entries.at(-1)!.entry.guardians).toBeUndefined()
  })

  it('completes full 2-of-3 guardian recovery (draft -> approve x2 -> finish) and preserves person ID', async () => {
    const g1Env = freshEnv()
    const g2Env = freshEnv()
    const g3Env = freshEnv()
    const g1 = await makeIdentity(g1Env, { hybrid: false })
    const g2 = await makeIdentity(g2Env, { hybrid: false })
    const g3 = await makeIdentity(g3Env, { hybrid: false })

    // Owner creates identity with 2-of-3 guardians and no paper recovery key
    const owner = freshEnv()
    const oldDev = owner.hardware('old-dev')
    expect(
      await start(
        [
          'init',
          '--key',
          oldDev.path,
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--guardian',
          g3.config.person,
          '--guardian-threshold',
          '2',
        ],
        owner.env,
      ),
    ).toBe(0)
    const original = await loadIdentity(owner.env.home)
    owner.takeErr()
    owner.takeOut()

    // Simulate brand-new laptop after losing oldDev
    const newLaptop = freshEnv()
    const newDev = newLaptop.hardware('new-dev')
    addContact(newLaptop.env.home, g1)
    addContact(newLaptop.env.home, g2)

    const reqFile = join(newLaptop.dir, 'recovery-request.json')
    expect(
      await start(
        [
          'recover',
          'draft',
          '--log',
          identityFiles(owner.env.home).keylog,
          '--key',
          newDev.path,
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--out',
          reqFile,
        ],
        newLaptop.env,
      ),
    ).toBe(0)
    expect(newLaptop.takeErr()).toContain(GUARDIAN_CONSENT_WARNING)
    newLaptop.takeOut()

    // Guardian 1 approves
    const approval1 = join(g1Env.dir, 'approval1.json')
    expect(await start(['recover', 'approve', reqFile, '--out', approval1], g1Env.env)).toBe(0)
    const g1Err = g1Env.takeErr()
    expect(g1Err).toContain(original.config.person)
    expect(g1Err).toContain(GUARDIAN_CONSENT_WARNING)

    // Guardian 2 approves
    const approval2 = join(g2Env.dir, 'approval2.json')
    expect(await start(['recover', 'approve', reqFile, '--out', approval2], g2Env.env)).toBe(0)

    // Finish fails with only 1 approval (insufficient)
    const outLog = join(newLaptop.dir, 'recovered-keylog.json')
    expect(await start(['recover', 'finish', reqFile, '--approval', approval1, '--out', outLog], newLaptop.env)).toBe(1)
    expect(newLaptop.takeErr()).toContain('Missing guardian approval')

    // Finish fails if a guardian contact is missing locally (fail-closed)
    const noContacts = freshEnv()
    expect(
      await start(
        ['recover', 'finish', reqFile, '--approval', approval1, '--approval', approval2, '--out', outLog],
        noContacts.env,
      ),
    ).toBe(3)
    expect(noContacts.takeErr()).toContain('cannot verify')

    // Finish succeeds with 2 valid approvals and saves to newLaptop home
    expect(
      await start(
        [
          'recover',
          'finish',
          reqFile,
          '--approval',
          approval1,
          '--approval',
          approval2,
          '--out',
          outLog,
          '--save',
          '--key',
          newDev.path,
          '--json',
        ],
        newLaptop.env,
      ),
    ).toBe(0)
    const finished = JSON.parse(newLaptop.takeOut())
    expect(finished.person).toBe(original.config.person)
    expect(finished.entries).toBe(2)

    const recovered = await loadIdentity(newLaptop.env.home)
    expect(recovered.config.person).toBe(original.config.person)
    expect(recovered.state.entries[1]!.entry.kind).toBe('guardian-rotation')
    expect(recovered.state.entries[1]!.entry.devices).toEqual([newDev.line])
    expect(logFromJson(JSON.parse(readFileSync(outLog, 'utf8')))).toHaveLength(2)
  })

  it('refuses wrong namespace signature and shared-key attack across two guardians', async () => {
    const g1Env = freshEnv()
    const g2Env = freshEnv()
    const g1 = await makeIdentity(g1Env, { hybrid: false })
    const g2 = await makeIdentity(g2Env, { hybrid: false })

    // Owner with g1 & g2
    const owner = freshEnv()
    const oldDev = owner.hardware('old')
    expect(
      await start(
        ['init', '--key', oldDev.path, '--guardian', g1.config.person, '--guardian', g2.config.person],
        owner.env,
      ),
    ).toBe(0)
    addContact(owner.env.home, g1)
    addContact(owner.env.home, g2)

    const newDev = owner.hardware('new')
    const reqFile = join(owner.dir, 'req.json')
    expect(
      await start(
        [
          'recover',
          'draft',
          '--log',
          identityFiles(owner.env.home).keylog,
          '--key',
          newDev.path,
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--out',
          reqFile,
        ],
        owner.env,
      ),
    ).toBe(0)

    const a1 = join(g1Env.dir, 'a1.json')
    const a2 = join(g2Env.dir, 'a2.json')
    expect(await start(['recover', 'approve', reqFile, '--out', a1], g1Env.env)).toBe(0)
    expect(await start(['recover', 'approve', reqFile, '--out', a2], g2Env.env)).toBe(0)

    // Wrong namespace: re-sign entryBytes under KEYLOG_NAMESPACE instead of GUARDIAN_RECOVERY_NAMESPACE
    const reqObj = JSON.parse(readFileSync(reqFile, 'utf8'))
    const entryBytes = new Uint8Array(Buffer.from(reqObj.entryBytes, 'base64'))
    const g1KeyPath = g1.config.primaryKeyPath
    const wrongNsSig = await g1Env.env.signer.sign(
      {
        path: g1KeyPath,
        line: g1.state.entries[0]!.entry.devices[0]!,
        type: 'sk-ssh-ed25519@openssh.com',
        hardware: true,
      },
      KEYLOG_NAMESPACE,
      entryBytes,
    )
    const badA1 = join(g1Env.dir, 'bad-ns.json')
    const parsedA1 = JSON.parse(readFileSync(a1, 'utf8'))
    writeFileSync(badA1, JSON.stringify({ ...parsedA1, signatures: [wrongNsSig] }))
    expect(await start(['recover', 'finish', reqFile, '--approval', badA1, '--approval', a2], owner.env)).toBe(1)
    expect(owner.takeErr()).toContain('not valid')

    // Shared-key attack: two different guardians sharing the exact same hardware device key
    const sharedEnvA = freshEnv()
    const sharedEnvB = freshEnv()
    const sharedHw = sharedEnvA.hardware('shared')
    const sharedCopy = sharedEnvB.addKey('shared', sharedHw.line, (bytes, ns) =>
      sharedEnvA.env.signer.sign(sharedHw, ns, bytes),
    )
    expect(
      await start(
        ['init', '--key', sharedHw.path, '--recovery', sharedEnvA.software('recA').path + '.pub'],
        sharedEnvA.env,
      ),
    ).toBe(0)
    expect(
      await start(
        ['init', '--key', sharedCopy.path, '--recovery', sharedEnvB.software('recB').path + '.pub'],
        sharedEnvB.env,
      ),
    ).toBe(0)
    const sA = await loadIdentity(sharedEnvA.env.home)
    const sB = await loadIdentity(sharedEnvB.env.home)
    expect(sA.config.person).not.toBe(sB.config.person)

    const victim = freshEnv()
    const vOld = victim.hardware('v-old')
    const vNew = victim.hardware('v-new')
    expect(
      await start(
        ['init', '--key', vOld.path, '--guardian', sA.config.person, '--guardian', sB.config.person],
        victim.env,
      ),
    ).toBe(0)
    addContact(victim.env.home, sA)
    addContact(victim.env.home, sB)
    const vReq = join(victim.dir, 'v-req.json')
    expect(
      await start(
        [
          'recover',
          'draft',
          '--log',
          identityFiles(victim.env.home).keylog,
          '--key',
          vNew.path,
          '--guardian',
          sA.config.person,
          '--guardian',
          sB.config.person,
          '--out',
          vReq,
        ],
        victim.env,
      ),
    ).toBe(0)
    const saApp = join(sharedEnvA.dir, 'sa.json')
    const sbApp = join(sharedEnvB.dir, 'sb.json')
    expect(await start(['recover', 'approve', vReq, '--out', saApp], sharedEnvA.env)).toBe(0)
    expect(await start(['recover', 'approve', vReq, '--out', sbApp], sharedEnvB.env)).toBe(0)
    expect(await start(['recover', 'finish', vReq, '--approval', saApp, '--approval', sbApp], victim.env)).toBe(1)
    expect(victim.takeErr()).toContain('not valid')
    rmSync(vReq, { force: true })
  })

  it('refuses recover finish --save when the recovered log conflicts with or is behind the saved local identity', async () => {
    const g1Env = freshEnv()
    const g2Env = freshEnv()
    const g1 = await makeIdentity(g1Env, { hybrid: false })
    const g2 = await makeIdentity(g2Env, { hybrid: false })

    // Owner has BOTH a paper recovery key AND 2-of-2 guardians
    const owner = freshEnv()
    const oldDev = owner.hardware('old-dev')
    const paper = owner.software('paper')
    const spare = owner.software('spare')
    expect(
      await start(
        [
          'init',
          '--key',
          oldDev.path,
          '--recovery',
          paper.path + '.pub',
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--guardian-threshold',
          '2',
        ],
        owner.env,
      ),
    ).toBe(0)
    addContact(owner.env.home, g1)
    addContact(owner.env.home, g2)
    const initialLogFile = join(owner.dir, 'initial-keylog.json')
    writeFileSync(initialLogFile, readFileSync(identityFiles(owner.env.home).keylog))

    // Draft and approve a guardian recovery at seq 1
    const newDevG = owner.hardware('new-dev-g')
    const reqFile = join(owner.dir, 'req.json')
    expect(
      await start(
        [
          'recover',
          'draft',
          '--log',
          initialLogFile,
          '--key',
          newDevG.path,
          '--guardian',
          g1.config.person,
          '--guardian',
          g2.config.person,
          '--out',
          reqFile,
        ],
        owner.env,
      ),
    ).toBe(0)
    const a1 = join(g1Env.dir, 'a1.json')
    const a2 = join(g2Env.dir, 'a2.json')
    expect(await start(['recover', 'approve', reqFile, '--out', a1], g1Env.env)).toBe(0)
    expect(await start(['recover', 'approve', reqFile, '--out', a2], g2Env.env)).toBe(0)

    // Meanwhile, the owner self-rotates seq 1 with the paper recovery key (creating a competing fork at seq 1!)
    const newDevSelf = owner.hardware('new-dev-self')
    expect(
      await start(
        [
          'rotate',
          '--with',
          paper.path,
          '--key',
          newDevSelf.path,
          '--recovery',
          spare.path + '.pub',
          '--keep-nothing',
          '--offline',
        ],
        owner.env,
      ),
    ).toBe(0)
    const beforeHead = (await loadIdentity(owner.env.home)).state.head
    owner.takeErr()

    // recover finish --save MUST refuse the competing fork and leave the saved identity untouched
    expect(await start(['recover', 'finish', reqFile, '--approval', a1, '--approval', a2, '--save'], owner.env)).toBe(1)
    expect(owner.takeErr()).toContain('does not continue')
    expect((await loadIdentity(owner.env.home)).state.head).toBe(beforeHead)
  })

  it('refuses malformed entryBytes and non-guardian targets in recover approve BEFORE calling signer', async () => {
    const g1Env = freshEnv()
    const g2Env = freshEnv()
    const bystanderEnv = freshEnv()
    const g1 = await makeIdentity(g1Env, { hybrid: false })
    const g2 = await makeIdentity(g2Env, { hybrid: false })
    const bystander = await makeIdentity(bystanderEnv, { hybrid: false })

    // Target has guardians g1 and g2 (NOT bystander!)
    const target = freshEnv()
    const oldDev = target.hardware('old')
    expect(
      await start(
        ['init', '--key', oldDev.path, '--guardian', g1.config.person, '--guardian', g2.config.person],
        target.env,
      ),
    ).toBe(0)
    const targetId = await loadIdentity(target.env.home)
    const targetWireLog = JSON.parse(readFileSync(identityFiles(target.env.home).keylog, 'utf8'))

    let bystanderSigned = 0
    const spyEnv = {
      ...bystanderEnv.env,
      signer: {
        ...bystanderEnv.env.signer,
        sign: (...args: Parameters<typeof bystanderEnv.env.signer.sign>) => {
          bystanderSigned++
          return bystanderEnv.env.signer.sign(...args)
        },
      },
    }

    // 1. Malformed entryBytes (extra unknown field rejected by strict decodeEntry)
    const badEntryBytes = encodeRecord({
      v: 2,
      kind: 'guardian-rotation',
      seq: 1,
      previous: targetId.state.head,
      devices: [target.hardware('new1').line],
      next: [],
      retain: [],
      suites: ['sk-ssh-ed25519@openssh.com'],
      guardianSigners: [
        { person: bystander.config.person, keylog: bystander.state.head },
        { person: g1.config.person, keylog: g1.state.head },
      ].toSorted((a, b) => (a.person < b.person ? -1 : 1)),
      smuggledField: true,
    })
    const badReqPath = join(bystanderEnv.dir, 'malformed-req.json')
    writeFileSync(
      badReqPath,
      JSON.stringify({
        v: 1,
        kind: 'xpscapes-guardian-recovery-request',
        person: targetId.config.person,
        entryId: await recordId('keylog1', badEntryBytes),
        log: targetWireLog,
        entryBytes: Buffer.from(badEntryBytes).toString('base64'),
        deviceSignatures: [],
      }),
    )
    expect(await start(['recover', 'approve', badReqPath], spyEnv)).toBe(1)
    expect(bystanderEnv.takeErr()).toContain('not a valid canonical key log entry')
    expect(bystanderSigned).toBe(0)

    // 2. Well-formed guardian-rotation entry naming bystander in guardianSigners even though bystander is NOT a guardian of target!
    const fakeEntryBytes = encodeEntry({
      v: 2,
      kind: 'guardian-rotation',
      seq: 1,
      previous: targetId.state.head,
      devices: [target.hardware('new2').line],
      next: [],
      retain: [],
      suites: ['sk-ssh-ed25519@openssh.com'],
      guardians: { threshold: 2, members: [g1.config.person, g2.config.person].toSorted() },
      guardianSigners: [
        { person: bystander.config.person, keylog: bystander.state.head },
        { person: g1.config.person, keylog: g1.state.head },
      ].toSorted((a, b) => (a.person < b.person ? -1 : 1)),
    })
    const nonGuardianReqPath = join(bystanderEnv.dir, 'non-guardian-req.json')
    writeFileSync(
      nonGuardianReqPath,
      JSON.stringify({
        v: 1,
        kind: 'xpscapes-guardian-recovery-request',
        person: targetId.config.person,
        entryId: await recordId('keylog1', fakeEntryBytes),
        log: targetWireLog,
        entryBytes: Buffer.from(fakeEntryBytes).toString('base64'),
        deviceSignatures: [],
      }),
    )
    expect(await start(['recover', 'approve', nonGuardianReqPath], spyEnv)).toBe(1)
    expect(bystanderEnv.takeErr()).toContain('not an authorized guardian')
    expect(bystanderSigned).toBe(0)
  })
})
