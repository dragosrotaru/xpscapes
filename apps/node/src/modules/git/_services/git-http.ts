import { execFileSync, spawn } from 'node:child_process'
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, sep } from 'node:path'
import { Transform } from 'node:stream'
import { HttpError } from '../../../lib/http.ts'
import type { GrantsService } from '../../grants/_services/grants-service.ts'
import type { ReposRepo } from '../../repos/_repo/repos-repo.ts'

const GIT_BACKEND = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend')
const REPO_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*\.git$/
const DUMB_HTTP_ALLOWED_RE =
  /^\/[a-z0-9][a-z0-9._-]*\.git\/(?:HEAD|info\/refs|objects\/(?:info\/packs|[0-9a-f]{2}\/[0-9a-f]{38}(?:[0-9a-f]{24})?|pack\/pack-[0-9a-f]{40}(?:[0-9a-f]{24})?\.(?:pack|idx)))$/

export class GitHttpService {
  private readonly reposRepo: ReposRepo
  private readonly grants?: GrantsService
  private readonly maxGitPushBytes: number
  private readonly active = new Set<Promise<void>>()

  constructor(options: { reposRepo: ReposRepo; grants?: GrantsService; maxGitPushBytes: number }) {
    this.reposRepo = options.reposRepo
    this.grants = options.grants
    this.maxGitPushBytes = options.maxGitPushBytes
  }

  private track(work: Promise<void>): Promise<void> {
    this.active.add(work)
    void work.finally(() => {
      this.active.delete(work)
    })
    return work
  }

  /** Waits until all in-flight git-http-backend children, hooks, and mirror streams finish cleanly. */
  async drain(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled(this.active)
    }
  }

  /** Smart HTTP Git backend mounted at `/git/<name>.git/*` with serialized per-guest quota caps on pushes (HG-5). */
  handleSmartHttp(req: IncomingMessage, res: ServerResponse, subPath: string, query: string): Promise<void> {
    const repoSegment = subPath.split('/')[1] ?? ''
    if (!REPO_SEGMENT_RE.test(repoSegment) || !existsSync(join(this.reposRepo.gitDir, repoSegment))) {
      res.statusCode = 404
      res.end('not found')
      return Promise.resolve()
    }

    const isReceivePack = subPath.endsWith('/git-receive-pack') || query.includes('service=git-receive-pack')
    if (isReceivePack && this.grants) {
      const repoName = repoSegment.slice(0, -'.git'.length)
      const meta = this.reposRepo.get(repoName)
      if (meta) {
        req.pause()
        return this.track(
          this.grants.withGuestLock(meta.owner, async () => {
            let effectivePushLimit = this.maxGitPushBytes
            let maxRepoBytes: number | undefined
            try {
              const allowance = this.grants!.assertWriteAllowed({ person: meta.owner, surface: 'public' })
              effectivePushLimit = Math.min(
                this.maxGitPushBytes,
                allowance.remainingBytes ?? this.maxGitPushBytes,
                allowance.maxObjectBytes ?? this.maxGitPushBytes,
              )
              if (allowance.enforced && allowance.remainingBytes !== null) {
                // HG-5: Bound expanded physical repo bytes inside pre-receive (allowing 64 KiB filesystem block slack).
                const currentRepoBytes = this.grants!.measureRepoGitBytes(meta.repoFile)
                maxRepoBytes = currentRepoBytes + allowance.remainingBytes + 65_536
              }
            } catch (error) {
              if (error instanceof HttpError) {
                if (!res.headersSent) {
                  res.statusCode = error.status
                  res.end(error.message)
                }
                return
              }
              throw error
            }
            await this.spawnBackend(req, res, subPath, query, effectivePushLimit, maxRepoBytes)
          }),
        )
      }
    }

    return this.track(this.spawnBackend(req, res, subPath, query, this.maxGitPushBytes))
  }

  private spawnBackend(
    req: IncomingMessage,
    res: ServerResponse,
    subPath: string,
    query: string,
    effectivePushLimit: number,
    maxRepoBytes?: number,
  ): Promise<void> {
    return new Promise<void>((resolveDone) => {
      const finish = () => resolveDone()
      const declaredLength = Number(req.headers['content-length'] ?? 0)
      if (Number.isFinite(declaredLength) && declaredLength > effectivePushLimit) {
        res.statusCode = 413
        res.end('git push body too large')
        finish()
        return
      }

      const child = spawn(GIT_BACKEND, [], {
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: this.reposRepo.gitDir,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: subPath,
          REQUEST_METHOD: req.method ?? 'GET',
          QUERY_STRING: query,
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
          GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
          REMOTE_ADDR: req.socket.remoteAddress ?? '',
          ...(maxRepoBytes !== undefined ? { XPS_MAX_REPO_BYTES: String(maxRepoBytes) } : {}),
        },
      })

      let received = 0
      let abortedForSize = false
      const limit = effectivePushLimit
      const limiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          received += chunk.byteLength
          if (received > limit) {
            abortedForSize = true
            child.kill()
            cb(new Error('git push body exceeds limit'))
            return
          }
          cb(null, chunk)
        },
      })

      req.resume()
      req.pipe(limiter).pipe(child.stdin)
      limiter.on('error', () => {
        if (!res.headersSent) {
          res.statusCode = 413
          res.end('git push body too large')
        }
      })
      child.stdin.on('error', () => {
        // Child may close stdin early on refusal or size abort.
      })
      child.stderr.on('data', (chunk: Buffer) => {
        process.stderr.write(chunk)
      })

      let head = Buffer.alloc(0)
      let started = false
      child.stdout.on('data', (chunk: Buffer) => {
        if (abortedForSize) return
        if (started) {
          res.write(chunk)
          return
        }
        head = Buffer.concat([head, chunk])
        const end = head.indexOf('\r\n\r\n')
        if (end < 0) return
        started = true
        let status = 200
        for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
          const at = line.indexOf(':')
          if (at < 0) continue
          const key = line.slice(0, at).trim()
          const value = line.slice(at + 1).trim()
          if (key.toLowerCase() === 'status') status = Number(value.split(' ')[0])
          else res.setHeader(key, value)
        }
        res.writeHead(status)
        res.write(head.subarray(end + 4))
      })

      child.stdout.on('end', () => {
        if (abortedForSize || res.writableEnded) return
        if (started) res.end()
        else {
          res.statusCode = 502
          res.end('bad gateway')
        }
      })
      child.on('error', () => {
        if (!res.headersSent) {
          res.statusCode = 500
          res.end('git backend failed to start')
        }
        finish()
      })
      child.on('close', finish)
    })
  }

  /** Read-only dumb-HTTP static mirror mounted at `/mirrors/<name>.git/*`. Blocks config, hooks, and owners. */
  handleStaticMirror(req: IncomingMessage, res: ServerResponse, subPath: string): Promise<void> {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !DUMB_HTTP_ALLOWED_RE.test(subPath)) {
      res.statusCode = 404
      res.end('not found')
      return Promise.resolve()
    }
    try {
      const rootReal = realpathSync(this.reposRepo.mirrorsDir)
      const target = realpathSync(join(rootReal, subPath))
      if (!target.startsWith(rootReal + sep) || !statSync(target).isFile()) {
        res.statusCode = 404
        res.end('not found')
        return Promise.resolve()
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (req.method === 'HEAD') {
        res.end()
        return Promise.resolve()
      }
      return this.track(
        new Promise<void>((resolveDone) => {
          const stream = createReadStream(target)
          const done = () => resolveDone()
          stream.once('error', () => {
            res.destroy()
            done()
          })
          stream.once('close', done)
          res.once('close', done)
          stream.pipe(res)
        }),
      )
    } catch {
      res.statusCode = 404
      res.end('not found')
      return Promise.resolve()
    }
  }
}
