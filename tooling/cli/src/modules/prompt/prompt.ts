import { join, resolve } from 'node:path'
import {
  PKG_TAG_RE,
  PROMPT_NAMESPACE,
  derivePromptId,
  encodePromptBody,
  recordId,
  type PromptRecord,
  type SignedPromptStatement,
} from '../../deps.ts'
import { loadIdentity } from '../identity/_repo/home.ts'
import { humanKey } from '../identity/_services/human-key.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { resolveNodeOrigin } from '../pkg/_services/node-api.ts'
import { readArgs, wholeNumber } from '../shared/args.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../shared/_domain/failure.ts'
import { jsonText, privateDir, writeNew, writeWhole } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { formatPromptCreatedLines, formatPromptListLines, parseVisibilityArg } from './_domain/prompt.ts'
import { listNodePrompts, publishSignedPrompt } from './_services/node-api.ts'

const PERSON_ID_RE = /^keylog1:[0-9a-f]{64}$/

const USAGE = `xpscapes prompt <subcommand> [options]

Create signed creative prompts (xpscapes-prompt@1) and list public venue prompts on a node.

Subcommands:
  create  Build and sign a prompt locally (private/circle) or publish a venue prompt to a node
  list    List verified public venue prompts on a node

Run xpscapes prompt <subcommand> --help for details.`

const CREATE_USAGE = `xpscapes prompt create --text <text> [--title <t>] [--tag <tag>...] [--skill <ref>...] [--package <ref>...] [--visibility private|circle|venue] [--out <file>] [--node <url>] [--json]

Builds and signs a canonical xpscapes-prompt@1 record with your hardware key.
Private and circle prompts stay local (never sent to a public node). Pass --visibility venue --node <url>
to publish a public prompt to a node.`

const LIST_USAGE = `xpscapes prompt list [--node <url>] [--tag <tag>] [--author <person-id>] [--q <query>] [--limit <n>] [--json]

Lists verified public venue prompts stored on a node.`

async function runCreate(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(argv, env.io, CREATE_USAGE, {
    text: { type: 'string' },
    title: { type: 'string' },
    tag: { type: 'string', multiple: true },
    skill: { type: 'string', multiple: true },
    package: { type: 'string', multiple: true },
    visibility: { type: 'string' },
    out: { type: 'string' },
    node: { type: 'string' },
  })
  if (!args) return EXIT.ok

  const text = args.text('text')
  if (!text || !text.trim()) {
    throw wrongUse(`Give --text <text> with your prompt.\n${CREATE_USAGE}`)
  }
  const visibility = parseVisibilityArg(args.text('visibility'))
  const nodeArg = args.text('node')
  const outArg = args.text('out')

  if (visibility !== 'venue' && nodeArg !== undefined) {
    throw new Failure(
      `Prompts with visibility "${visibility}" cannot be published to a public node. Save locally with --out or encrypt inside your Vault.`,
    )
  }

  const identity = await loadIdentity(env.home)
  const key = humanKey(identity)
  if (!env.signer.holds(key)) {
    throw new Failure(`This computer does not hold the signing key ${key.path}.`)
  }
  const refusal = env.signer.refusal?.(key)
  if (refusal) throw new Failure(refusal)

  const title = args.text('title')
  const tags = args.texts('tag')
  const skills = args.texts('skill')
  const packages = args.texts('package')

  const record: PromptRecord = {
    v: 1,
    kind: 'prompt',
    author: identity.config.person,
    ...(title !== undefined ? { title } : {}),
    text,
    ...(tags.length > 0 ? { tags } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(packages.length > 0 ? { packages } : {}),
    visibility,
    issued: env.now().toISOString(),
  }

  let recordBytes: Uint8Array
  try {
    recordBytes = encodePromptBody(record)
  } catch (error) {
    throw wrongUse(reason(error))
  }

  const [promptId, stmtId] = await Promise.all([derivePromptId(recordBytes), recordId('stmt1', recordBytes)])
  const signature = await signChecked(env.signer, key, PROMPT_NAMESPACE, recordBytes)
  const statement: SignedPromptStatement = {
    recordBytesBase64: toBase64(recordBytes),
    signer: {
      key: key.line,
      keylog: identity.state.head,
      signature,
    },
  }

  let outPath: string | undefined
  if (outArg !== undefined) {
    outPath = resolve(env.cwd, outArg)
    // P1-8: Use writeNew (O_CREAT | O_EXCL) so --out never silently overwrites or follows symlinks!
    writeNew(outPath, jsonText({ id: stmtId, prompt: promptId, record, statement }), 0o600)
  } else if (visibility !== 'venue') {
    const promptsDir = join(env.home, 'prompts')
    privateDir(promptsDir)
    outPath = join(promptsDir, `${promptId.slice('prompt1:'.length)}.json`)
    writeWhole(outPath, jsonText({ id: stmtId, prompt: promptId, record, statement }), 0o600)
  }

  let publishedNode: string | undefined
  if (visibility === 'venue' && nodeArg !== undefined) {
    publishedNode = await resolveNodeOrigin(nodeArg, env)
    await publishSignedPrompt(publishedNode, identity, statement, env)
  } else if (visibility === 'venue' && outPath === undefined) {
    const promptsDir = join(env.home, 'prompts')
    privateDir(promptsDir)
    outPath = join(promptsDir, `${promptId.slice('prompt1:'.length)}.json`)
    writeWhole(outPath, jsonText({ id: stmtId, prompt: promptId, record, statement }), 0o600)
  }

  report(
    env.io,
    args.flag('json'),
    {
      id: stmtId,
      prompt: promptId,
      record,
      statement,
      ...(outPath ? { outPath } : {}),
      ...(publishedNode ? { node: publishedNode } : {}),
    },
    formatPromptCreatedLines({ id: stmtId, prompt: promptId, record, outPath, nodeOrigin: publishedNode }),
  )
  return EXIT.ok
}

async function runList(argv: readonly string[], env: Env): Promise<number> {
  const args = readArgs(argv, env.io, LIST_USAGE, {
    node: { type: 'string' },
    tag: { type: 'string' },
    author: { type: 'string' },
    q: { type: 'string' },
    limit: { type: 'string' },
  })
  if (!args) return EXIT.ok

  const tag = args.text('tag')
  if (tag !== undefined && !PKG_TAG_RE.test(tag)) {
    throw wrongUse(`Invalid --tag value "${tag}".`)
  }
  const author = args.text('author')
  if (author !== undefined && !PERSON_ID_RE.test(author)) {
    throw wrongUse(`Invalid --author value "${author}". Expected keylog1:<64 hex>.`)
  }
  const q = args.text('q')
  if (q !== undefined && q.length > 120) {
    throw wrongUse('Query --q must be at most 120 characters.')
  }
  const limit = wholeNumber(args.text('limit'), 'limit', 1, 100)
  const origin = await resolveNodeOrigin(args.text('node'), env)
  const prompts = await listNodePrompts(origin, env, {
    tag,
    author,
    q,
    limit,
  })

  report(
    env.io,
    args.flag('json'),
    { node: origin, total: prompts.length, prompts },
    formatPromptListLines(origin, prompts),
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
    case 'create':
      return runCreate(rest, env)
    case 'list':
      return runList(rest, env)
    default:
      throw wrongUse(`xpscapes prompt has no subcommand ${sub}.\n${USAGE}`)
  }
}
