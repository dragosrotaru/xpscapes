/**
 * A small stand-in node for the tests of `xpscapes borrow <closure ID>`. It runs on 127.0.0.1 on a port that
 * the system chooses, serves the answers that a test sets for each path, and records each request. Only tests
 * import this file.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { borrow } from '../../deps.ts'
import type { packFolder } from '../package/pack.ts'

/**
 * An answer. `body` is JSON, `raw` is bytes as they are. `hold` sends the status and the headers, then no body:
 * the connection stays open until the client closes it.
 */
export type Reply = { status: number; body?: unknown; raw?: Uint8Array; headers?: Record<string, string>; hold?: true }

export type StandIn = {
  url: string
  /** Each request as `<method> <path>`, with the path decoded. */
  requests: string[]
  /** Sets the answer for a decoded path. A path with no answer gives 404 with an error text. */
  set(path: string, reply: Reply): void
  stop(): Promise<void>
}

export async function standIn(): Promise<StandIn> {
  const replies = new Map<string, Reply>()
  const requests: string[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
    requests.push(`${req.method} ${path}`)
    const reply = replies.get(path) ?? { status: 404, body: { error: 'Not found.' } }
    if (reply.hold) {
      res.writeHead(reply.status, reply.headers)
      res.flushHeaders()
      return
    }
    const bytes = reply.raw ?? Buffer.from(JSON.stringify(reply.body ?? null))
    res.writeHead(reply.status, {
      'content-type': reply.raw ? 'application/octet-stream' : 'application/json',
      'content-length': String(bytes.byteLength),
      ...reply.headers,
    })
    res.end(bytes)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    set: (path, reply) => void replies.set(path, reply),
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

type Packed = Awaited<ReturnType<typeof packFolder>>

/** A source of an expression: a release that published the part. */
export type Source = {
  repo: string
  release: string
  sequence: number
  manifest: string
  project: string
  branch: string
  entry: string
  indexedAt: string
}

/**
 * The summary of an expression (`GET /api/v1/expressions/<id>?summary=1`) in the form that apps/node sends:
 * the record with no files. The part comes from the shared reader, as the node makes it. The node also sends
 * the fields of the first source at the top level. The tool reads only `sources`.
 */
export async function expressionRecord(
  packed: Packed,
  entry: string,
  fields: { repo: string; release: string; sequence: number; project: string; branch: string },
): Promise<Record<string, unknown>> {
  const part = await borrow(packed.data, entry, { pin: packed.id })
  const source: Source = { ...fields, manifest: packed.id, entry, indexedAt: '2026-12-17T00:00:00.000Z' }
  return {
    id: part.id,
    closureVersion: 2,
    ids: { 2: part.id },
    kind: 'expression',
    entry,
    language: part.language,
    manifest: packed.id,
    release: fields.release,
    sequence: fields.sequence,
    repo: fields.repo,
    project: fields.project,
    branch: fields.branch,
    context: [...part.context],
    signals: [...part.signals],
    indexedAt: source.indexedAt,
    sources: [source],
  }
}

/** The first source of a summary. */
export function sourceOf(record: Record<string, unknown>): Source {
  return (record.sources as Source[])[0]!
}

/** A summary whose first source has other fields. The fields at the top level stay as they are. */
export function withSource(record: Record<string, unknown>, fields: Record<string, unknown>): Record<string, unknown> {
  return { ...record, sources: [{ ...sourceOf(record), ...fields }] }
}
