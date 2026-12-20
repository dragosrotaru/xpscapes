import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { armorSignature, type Mldsa44Check, type Policy } from './sshsig.ts'
import { hybridKey, testKey } from './testing.ts'

// Each test imports a fresh copy of the reader: the provided check and the probe of native support are module
// state. A runtime with no native ML-DSA-44 is made in the test only: the probe (`generateKey`) is refused, as an
// older browser refuses it. The native `importKey` and `verify` stay, so a test can check with them.

type Vector = { name: string; publicKey: string; namespace: string; message: string; signature: string }
const file = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../test-vectors/sshsig-v1.json'), 'utf8')) as {
  vectors: Vector[]
}
const v = file.vectors.find((x) => x.name === 'mldsa44-ed25519: good')!
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
const armor = armorSignature
const blob = bytes(v.signature.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
/** The signature with one byte changed `at` bytes before its end: 1 is in the Ed25519 half, 164 in the ML-DSA half. */
const damaged = (at: number) => {
  const copy = blob.slice()
  copy[copy.length - at] = copy[copy.length - at]! ^ 1
  return armor(copy)
}
const ED_HALF = 1
/** Any armored signature with one byte changed `from` bytes before its end. */
const flip = (armored: string, from: number) => {
  const raw = bytes(armored.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
  raw[raw.length - from] = raw[raw.length - from]! ^ 1
  return armor(raw)
}
const ML_HALF = 64 + 100

const UNSUPPORTED = { status: 'unsupported', reason: 'This reader cannot check the post-quantum half yet.' }
const BAD_ML = { status: 'invalid', reason: 'The post-quantum half of the signature does not match the message.' }
const BAD_ED = { status: 'invalid', reason: 'The classical half of the signature does not match the message.' }
const VALID = { status: 'valid', type: 'ssh-mldsa44-ed25519' }

async function reader(native: boolean) {
  if (!native) {
    const generateKey = crypto.subtle.generateKey.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'generateKey').mockImplementation(((algorithm: AlgorithmIdentifier, ...rest: unknown[]) =>
      (algorithm as { name?: string }).name === 'ML-DSA-44'
        ? Promise.reject(new DOMException('Unrecognized name.', 'NotSupportedError'))
        : (generateKey as (...a: unknown[]) => Promise<unknown>)(
            algorithm,
            ...rest,
          )) as typeof crypto.subtle.generateKey)
  }
  const module = await import('./sshsig.ts')
  const policy: Policy = {
    namespace: v.namespace,
    key: module.readPublicKey(v.publicKey).blob,
    application: module.XPSCAPES_APPLICATION,
  }
  const verify = (armored = v.signature, message = bytes(v.message)) => module.verifySignature(armored, message, policy)
  return { ...module, verify }
}

/** A "provided" check that is the native WebCrypto check of Node. */
const native = async (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
  context: Uint8Array,
): Promise<boolean> => {
  const key = await crypto.subtle.importKey(
    'raw-public' as 'raw',
    publicKey as Uint8Array<ArrayBuffer>,
    { name: 'ML-DSA-44' } as unknown as AlgorithmIdentifier,
    false,
    ['verify'],
  )
  return crypto.subtle.verify(
    { name: 'ML-DSA-44', context } as unknown as AlgorithmIdentifier,
    key,
    signature as Uint8Array<ArrayBuffer>,
    message as Uint8Array<ArrayBuffer>,
  )
}

beforeEach(() => {
  vi.resetModules()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('a provided check of ML-DSA-44', () => {
  it('runs where Node has a native check', async () => {
    const r = await reader(true)
    expect(await r.hasMlDsa()).toBe(true)
  })

  it('is never called where the runtime has a native check, and a native failure is final', async () => {
    const r = await reader(true)
    const spy = vi.fn<Mldsa44Check>(() => true)
    r.provideMldsa44(spy)
    expect(await r.verify()).toEqual(VALID)
    expect(await r.verify(damaged(ML_HALF))).toEqual(BAD_ML)
    expect(await r.verify(damaged(ED_HALF))).toEqual(BAD_ED)
    expect(spy).not.toHaveBeenCalled()
  })

  it('gives unsupported where there is no native check and no provided check', async () => {
    const r = await reader(false)
    expect(await r.hasMlDsa()).toBe(false)
    expect(await r.verify()).toEqual(UNSUPPORTED)
    expect(await r.verify(damaged(ML_HALF))).toEqual(UNSUPPORTED)
    expect(await r.verify(damaged(ED_HALF))).toEqual(BAD_ED)
  })

  it('makes the half good only for true, and bad only for false', async () => {
    let r = await reader(false)
    r.provideMldsa44(() => true)
    expect(await r.verify()).toEqual(VALID)
    vi.resetModules()
    r = await reader(false)
    r.provideMldsa44(async () => true)
    expect(await r.verify()).toEqual(VALID)
    vi.resetModules()
    r = await reader(false)
    r.provideMldsa44(() => false)
    expect(await r.verify()).toEqual(BAD_ML)
    vi.resetModules()
    r = await reader(false)
    r.provideMldsa44(async () => false)
    expect(await r.verify()).toEqual(BAD_ML)
  })

  const others: [string, () => unknown][] = [
    ['1', () => 1],
    ["'true'", () => 'true'],
    ['undefined', () => undefined],
    ['null', () => null],
    ['an object', () => ({ valid: true })],
    ['a promise of 1', async () => 1],
    [
      'a throw',
      () => {
        throw new Error('no')
      },
    ],
    ['a rejected promise', () => Promise.reject(new Error('no'))],
  ]
  for (const [name, result] of others) {
    it(`gives unsupported for ${name}`, async () => {
      const r = await reader(false)
      r.provideMldsa44(result as Mldsa44Check)
      expect(await r.verify()).toEqual(UNSUPPORTED)
    })
  }

  it('is not called when the Ed25519 half is bad', async () => {
    const r = await reader(false)
    const spy = vi.fn<Mldsa44Check>(() => true)
    r.provideMldsa44(spy)
    expect(await r.verify(damaged(ED_HALF))).toEqual(BAD_ED)
    const changed = bytes(v.message)
    changed[0] = changed[0]! ^ 1
    expect(await r.verify(v.signature, changed)).toEqual(BAD_ED)
    expect(spy).not.toHaveBeenCalled()
  })

  it('gets the inputs that the native check verifies', async () => {
    const r = await reader(false)
    const calls: Parameters<Mldsa44Check>[] = []
    r.provideMldsa44((...input) => {
      calls.push(input.map((x) => x.slice()) as Parameters<Mldsa44Check>)
      return native(...input)
    })
    // The real OpenSSH 10.6 vector, then the ML-DSA half changed by one byte.
    expect(await r.verify()).toEqual(VALID)
    expect(await r.verify(damaged(ML_HALF))).toEqual(BAD_ML)
    // The Ed25519 half and the message changed by one byte fail before the provided check.
    expect(await r.verify(damaged(ED_HALF))).toEqual(BAD_ED)
    const changed = bytes(v.message)
    changed[changed.length - 2] = changed[changed.length - 2]! ^ 1
    expect(await r.verify(v.signature, changed)).toEqual(BAD_ED)
    expect(calls.length).toBe(2)

    const [publicKey, message, signature, context] = calls[0]!
    expect([publicKey.length, signature.length]).toEqual([1312, 2420])
    expect(new TextDecoder().decode(context)).toBe('COMPSIG-MLDSA44-Ed25519-SHA512')
    expect(await native(publicKey, message, signature, context)).toBe(true)
    // Each input changed by one byte makes the native check fail, so each one is the input that it checks.
    for (const index of [0, 1, 2, 3] as const) {
      const input = calls[0]!.map((x) => x.slice()) as Parameters<Mldsa44Check>
      input[index][input[index].length - 1] = input[index][input[index].length - 1]! ^ 1
      expect([index, await native(...input).catch(() => false)]).toEqual([index, false])
    }
  })
})

const yes: Mldsa44Check = () => true

describe('the time to provide a check of ML-DSA-44', () => {
  it('is one time, also with the same function', async () => {
    const r = await reader(false)
    r.provideMldsa44(yes)
    expect(() => r.provideMldsa44(yes)).toThrow('A check of ML-DSA-44 was provided already.')
    expect(() => r.provideMldsa44(() => false)).toThrow('A check of ML-DSA-44 was provided already.')
    expect(await r.verify()).toEqual(VALID)
  })

  it('is before the first check of a hybrid signature, with any answer', async () => {
    for (const [hasNative, armored] of [
      [false, v.signature],
      [true, v.signature],
      [false, damaged(ED_HALF)],
    ] as const) {
      vi.resetModules()
      vi.restoreAllMocks()
      const r = await reader(hasNative)
      await r.verify(armored)
      expect(() => r.provideMldsa44(() => true)).toThrow(
        'A check of ML-DSA-44 must be provided before the first check.',
      )
    }
    // So the answer of unsupported stays.
    vi.resetModules()
    vi.restoreAllMocks()
    const r = await reader(false)
    expect(await r.verify()).toEqual(UNSUPPORTED)
    expect(() => r.provideMldsa44(() => true)).toThrow()
    expect(await r.verify()).toEqual(UNSUPPORTED)
  })

  it('stays open after the check of a signature of another key type', async () => {
    const r = await reader(false)
    const ed = file.vectors.find((x) => x.name === 'ed25519: good')!
    const result = await r.verifySignature(ed.signature, bytes(ed.message), {
      namespace: ed.namespace,
      key: r.readPublicKey(ed.publicKey).blob,
      application: r.XPSCAPES_APPLICATION,
    })
    expect(result.status).toBe('valid')
    r.provideMldsa44(() => true)
    expect(await r.verify()).toEqual(VALID)
  })

  it('refuses a value that is not a function', async () => {
    const r = await reader(false)
    for (const value of [undefined, null, true, 'verify', {}, Promise.resolve(true)])
      expect(() => r.provideMldsa44(value as unknown as Mldsa44Check)).toThrow(TypeError)
    r.provideMldsa44(() => true)
    expect(await r.verify()).toEqual(VALID)
  })
})

describe('attacks on the provided check of ML-DSA-44', () => {
  it('refuses a check that is provided after a hybrid check started, and that check stays unsupported', async () => {
    // Right after the call, before its first await.
    let r = await reader(false)
    let started = r.verify()
    expect(() => r.provideMldsa44(yes)).toThrow('A check of ML-DSA-44 must be provided before the first check.')
    expect(await started).toEqual(UNSUPPORTED)
    // After a turn of the queue of the runtime: the answer must not depend on the time of the hash.
    vi.resetModules()
    vi.restoreAllMocks()
    r = await reader(false)
    started = r.verify()
    await Promise.resolve()
    expect(() => r.provideMldsa44(yes)).toThrow('A check of ML-DSA-44 must be provided before the first check.')
    expect(await started).toEqual(UNSUPPORTED)
  })

  it('gives one answer for 200 parallel checks while the probe is pending', async () => {
    let r = await reader(false)
    r.provideMldsa44(native)
    let all = await Promise.all(Array.from({ length: 200 }, (_, i) => r.verify(i % 2 ? damaged(ML_HALF) : undefined)))
    all.forEach((result, i) => expect([i, result]).toEqual([i, i % 2 ? BAD_ML : VALID]))
    vi.resetModules()
    vi.restoreAllMocks()
    r = await reader(false)
    all = await Promise.all(Array.from({ length: 200 }, () => r.verify()))
    expect(new Set(all.map((x) => JSON.stringify(x)))).toEqual(new Set([JSON.stringify(UNSUPPORTED)]))
    expect(() => r.provideMldsa44(yes)).toThrow('A check of ML-DSA-44 must be provided before the first check.')
  })

  // A thenable that is not a promise: `await` calls its `then`, as it calls the `then` of a promise.
  // The test needs a thenable: the rule against one is for product code.
  // eslint-disable-next-line unicorn/no-thenable
  const THEN = 'then'
  const thenable = (call: (ok: (x: unknown) => void, no: (x: unknown) => void) => void) => ({ [THEN]: call })
  const strange: [string, () => unknown, unknown][] = [
    ['a thenable of true', () => thenable((ok) => ok(true)), VALID],
    ['a thenable of false', () => thenable((ok) => ok(false)), BAD_ML],
    ['a thenable of 1', () => thenable((ok) => ok(1)), UNSUPPORTED],
    ['a thenable that rejects', () => thenable((_, no) => no(true)), UNSUPPORTED],
    [
      'a result whose then getter throws',
      () =>
        Object.defineProperty({}, THEN, {
          get() {
            throw new Error('no')
          },
        }),
      UNSUPPORTED,
    ],
    ['a promise of a truthy object', async () => ({ valid: true }), UNSUPPORTED],
    ["a promise of 'yes'", async () => 'yes', UNSUPPORTED],
    ['a Boolean object of true', () => new Boolean(true), UNSUPPORTED],
    ['an object whose valueOf is true', () => ({ valueOf: () => true }), UNSUPPORTED],
    ['a promise of a promise of 1', async () => Promise.resolve(1), UNSUPPORTED],
  ]
  for (const [name, result, answer] of strange) {
    it(`gives ${(answer as { status: string }).status} for ${name}, also when the ML-DSA half is bad`, async () => {
      const r = await reader(false)
      r.provideMldsa44(result as Mldsa44Check)
      expect(await r.verify()).toEqual(answer)
      // The provided check decides alone where there is no native check: a bad half with this check gives the same.
      expect(await r.verify(damaged(ML_HALF))).toEqual(answer)
    })
  }

  it('keeps the function that it got: a change of its properties or of a proxy target has no effect', async () => {
    const r = await reader(false)
    const check = vi.fn<Mldsa44Check>(() => false)
    r.provideMldsa44(check)
    Object.assign(check, { call: () => true, apply: () => true, bind: () => () => true })
    expect(await r.verify()).toEqual(BAD_ML)
    // A proxy whose call trap throws gives unsupported.
    vi.resetModules()
    vi.restoreAllMocks()
    const p = await reader(false)
    p.provideMldsa44(
      new Proxy(() => true, {
        apply() {
          throw new Error('no')
        },
      }),
    )
    expect(await p.verify()).toEqual(UNSUPPORTED)
  })

  it('has no export that holds the check, the lock or the probe, and its exports cannot be changed', async () => {
    const module = await import('./sshsig.ts')
    const names = Object.keys(module).toSorted()
    expect(names.filter((n) => /mldsa|slhdsa|provid|check/i.test(n))).toEqual([
      'MLDSA44_ED25519',
      'XPS_MLDSA65_ED25519',
      'XPS_SLHDSA_SHAKE_192S',
      'hasMlDsa',
      'hasMlDsa65',
      'hasSlhDsa192',
      'provideMldsa44',
      'providePqVerifiers',
    ])
    expect(() => {
      ;(module as Record<string, unknown>).provideMldsa44 = () => undefined
    }).toThrow(TypeError)
    expect(() => {
      ;(module as Record<string, unknown>).providePqVerifiers = () => undefined
    }).toThrow(TypeError)
    expect(() => {
      ;(module as Record<string, unknown>).hasMlDsa = async () => false
    }).toThrow(TypeError)
    expect(() => {
      ;(module as Record<string, unknown>).hasMlDsa65 = async () => false
    }).toThrow(TypeError)
    expect(() => {
      ;(module as Record<string, unknown>).hasSlhDsa192 = async () => false
    }).toThrow(TypeError)
  })

  it('locks after a hybrid signature that a key log entry carries', async () => {
    // Node 24 signs ML-DSA-44, so the test keys exist here.
    const hybrid = (await hybridKey())!
    expect(hybrid).toBeDefined()
    const r = await reader(false)
    const keylog = await import('./keylog.ts')
    const entry = {
      v: 1,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [hybrid.publicKey],
      next: [await keylog.commitment(testKey().publicKey)],
      reveal: null,
      retain: [],
      suites: ['ssh-mldsa44-ed25519'],
    } as const
    const entryBytes = keylog.encodeEntry(entry as unknown as Parameters<typeof keylog.encodeEntry>[0])
    const signatures = [await hybrid.sign(entryBytes, keylog.KEYLOG_NAMESPACE)]
    const before = await keylog.verifyLog([{ bytes: entryBytes, signatures }])
    expect(before).toEqual({ status: 'cannot-verify', at: 0, reason: UNSUPPORTED.reason })
    expect(() => r.provideMldsa44(yes)).toThrow('A check of ML-DSA-44 must be provided before the first check.')
    expect(await keylog.verifyLog([{ bytes: entryBytes, signatures }])).toEqual(before)
  })

  it('passes the inputs of the native check for 50 signatures of the test keys', async () => {
    const keys = await Promise.all([hybridKey(), hybridKey()])
    expect(keys.every(Boolean)).toBe(true)
    const signed: { armored: string; message: Uint8Array; key: string }[] = []
    for (let i = 0; i < 50; i++) {
      const key = keys[i % 2]!
      const message = new TextEncoder().encode(`message ${i} `.repeat(i + 1))
      signed.push({ armored: await key.sign(message, 'file'), message, key: key.publicKey })
    }
    const nativeReader = await reader(true)
    expect(await nativeReader.hasMlDsa()).toBe(true)
    vi.resetModules()
    const r = await reader(false)
    let calls = 0
    r.provideMldsa44(async (...input) => {
      calls++
      return native(...input)
    })
    for (const [i, s] of signed.entries()) {
      const policy = { namespace: 'file', key: r.readPublicKey(s.key).blob, application: r.XPSCAPES_APPLICATION }
      const nativePolicy = {
        namespace: 'file',
        key: nativeReader.readPublicKey(s.key).blob,
        application: nativeReader.XPSCAPES_APPLICATION,
      }
      for (const armored of [s.armored, flip(s.armored, ML_HALF), flip(s.armored, 64 + 2420 - 1)]) {
        const provided = await r.verifySignature(armored, s.message, policy)
        const answer = await nativeReader.verifySignature(armored, s.message, nativePolicy)
        expect([i, provided]).toEqual([i, answer])
      }
      expect([i, await r.verifySignature(s.armored, s.message, policy)]).toEqual([
        i,
        { status: 'valid', type: 'ssh-mldsa44-ed25519' },
      ])
    }
    expect(calls).toBe(50 * 4)
  })
})
