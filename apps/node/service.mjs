// A Git service that a person can run: real `git push` and `git clone` over HTTP, with no accounts.
//
// A push must carry a push certificate signed with an SSH key (`git push --signed`). The pre-receive hook
// accepts it only when Git says the signature is good, the nonce is from this server, and the signer is an owner
// of each ref that the push changes. Git leaves the signer empty for a key that is not in the allowed-signers
// file but still says the signature is good, so the hook checks the signer by name.
//
// A mirror is a plain folder of files that any static host can serve. A reader clones it with the dumb HTTP
// protocol of Git, also when the primary is gone.
//
// This file runs on 127.0.0.1 in the tests and the drills. To put it on a network needs TLS and a decision of
// the owner.

import { execFileSync, spawn } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, sep, resolve } from 'node:path'

const backend = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend')
const NAME = /^[a-z0-9][a-z0-9._-]*\.git$/

const HOOK = `#!/bin/sh
# Refuse a push that is not signed by an owner of each ref. See apps/node/service.mjs.
case "$GIT_PUSH_CERT_STATUS" in
  G) ;;
  *) echo "The push needs a good signature: git push --signed." >&2; exit 1 ;;
esac
case "$GIT_PUSH_CERT_NONCE_STATUS" in
  OK) ;;
  *) echo "The signature of the push is old or for another server." >&2; exit 1 ;;
esac
if [ -z "$GIT_PUSH_CERT_SIGNER" ]; then
  echo "The push is signed by a key that this server does not know." >&2; exit 1
fi
while read old new ref; do
  if ! grep -qxF "$ref $GIT_PUSH_CERT_SIGNER" "$GIT_DIR/xpscapes-owners"; then
    echo "$GIT_PUSH_CERT_SIGNER is not an owner of $ref." >&2; exit 1
  fi
done
if [ -n "$XPS_MAX_REPO_BYTES" ]; then
  used_kb=$(du -sk "$GIT_DIR" | awk '{print $1}')
  used_bytes=$((used_kb * 1024))
  if [ "$used_bytes" -gt "$XPS_MAX_REPO_BYTES" ]; then
    echo "Push exceeds hosting grant disk quota ($used_bytes > $XPS_MAX_REPO_BYTES bytes)." >&2
    exit 1
  fi
fi
`

/**
 * Makes a bare repository that accepts signed pushes. `owners` maps a ref to the principals that may change it.
 * `signers` is the text of an allowed-signers file: `principal key-type key` on each line.
 */
export function createRepository(root, name, { owners, signers, mirrors = [], objectFormat = 'sha1' }) {
  if (!NAME.test(name)) throw new Error('A repository name is lower case and ends in .git.')
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
    throw new Error('Invalid Git objectFormat: expected "sha1" or "sha256".')
  }
  const dir = join(root, name)
  const initArgs = ['init', '--bare', '--quiet', '--initial-branch=main']
  if (objectFormat === 'sha256') initArgs.push('--object-format=sha256')
  initArgs.push(dir)
  execFileSync('git', initArgs)
  const config = (key, value) => execFileSync('git', ['-C', dir, 'config', key, value])
  config('http.receivepack', 'true')
  // HG-5: Keep incoming Git packs packed instead of exploding thousands of loose objects onto disk.
  config('transfer.unpackLimit', '1')
  config('receive.certNonceSeed', crypto.randomUUID())
  // Git already reports OK inside this window. SLOP is outside it.
  config('receive.certNonceSlop', '30')
  config('gpg.format', 'ssh')
  config('gpg.ssh.allowedSignersFile', join(dir, 'xpscapes-signers'))
  writeFileSync(join(dir, 'xpscapes-signers'), signers)
  writeFileSync(
    join(dir, 'xpscapes-owners'),
    Object.entries(owners)
      .flatMap(([ref, names]) => names.map((n) => `${ref} ${n}\n`))
      .join(''),
  )
  writeFileSync(join(dir, 'hooks', 'pre-receive'), HOOK, { mode: 0o755 })
  if (mirrors.length) {
    const copies = mirrors.map((folder) => resolve(folder, name))
    if (new Set([resolve(dir), ...copies]).size !== copies.length + 1)
      throw Error('Each mirror needs its own directory.')
    // Hooks run in the bare repository. Use paths supplied by the operator at setup time.
    const hook = `#!/usr/bin/env node
import(${JSON.stringify(import.meta.url)}).then(({mirror})=>{
  for(const target of ${JSON.stringify(copies)}){
    try{ mirror(process.cwd(),target) }
    catch{
      process.stderr.write('Push accepted. A mirror needs a retry.\\n')
      process.exitCode=1
    }
  }
})
`
    writeFileSync(join(dir, 'hooks', 'post-receive'), hook, { mode: 0o755 })
  }
  return dir
}

/** Starts the smart HTTP service for the repositories in `root` on 127.0.0.1. Gives its address and a stop function. */
export function serve(root) {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const repo = url.pathname.split('/')[1] ?? ''
    if (!NAME.test(repo) || !existsSync(join(root, repo))) {
      response.writeHead(404).end('not found')
      return
    }
    const child = spawn(backend, [], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        REQUEST_METHOD: request.method ?? 'GET',
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: request.headers['git-protocol'] ?? '',
        REMOTE_ADDR: request.socket.remoteAddress ?? '',
      },
    })
    request.pipe(child.stdin)
    // Read the errors of the backend, or a full pipe stops it.
    child.stderr.on('data', (chunk) => process.stderr.write(chunk))
    let head = Buffer.alloc(0)
    let started = false
    child.stdout.on('data', (chunk) => {
      if (started) return void response.write(chunk)
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      started = true
      let status = 200
      for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
        const at = line.indexOf(':')
        const key = line.slice(0, at).trim()
        const value = line.slice(at + 1).trim()
        if (key.toLowerCase() === 'status') status = Number(value.split(' ')[0])
        else response.setHeader(key, value)
      }
      response.writeHead(status)
      response.write(head.subarray(end + 4))
    })
    child.stdout.on('end', () => (started ? response.end() : response.writeHead(502).end('bad gateway')))
    child.on('error', () => response.writeHead(500).end('the git backend did not start'))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ url: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => server.close(done)) })
    })
  })
}

/** Makes a mirror that a static host can serve: a bare copy with the index files of the dumb protocol. */
export function mirror(source, target) {
  // The receive hook sets GIT_DIR to the primary. Each copy must use its own index and objects.
  const git = (args) =>
    execFileSync('git', args, {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      stdio: 'pipe',
    })
  const origin = realpathSync(source)
  if (existsSync(target)) git(['-C', target, 'fetch', '--quiet', '--prune', origin, '+refs/*:refs/*'])
  else git(['clone', '--quiet', '--mirror', '--no-local', origin, target])
  git(['-C', target, 'update-server-info'])
}

/** Serves the files of `root` read-only, as a static host does. */
export function serveStatic(root) {
  const server = createServer((request, response) => {
    // Serve the Git index and objects only. Keep repository configuration and hooks private.
    const name = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const allowed =
      /^\/[a-z0-9][a-z0-9._-]*\.git\/(?:HEAD|info\/refs|objects\/(?:info\/packs|[0-9a-f]{2}\/[0-9a-f]{38}(?:[0-9a-f]{24})?|pack\/pack-[0-9a-f]{40}(?:[0-9a-f]{24})?\.(?:pack|idx)))$/
    if (!allowed.test(name) || (request.method !== 'GET' && request.method !== 'HEAD')) {
      response.writeHead(404).end('not found')
      return
    }
    try {
      const path = realpathSync(join(root, name))
      if (!path.startsWith(realpathSync(root) + sep) || !statSync(path).isFile()) {
        response.writeHead(404).end('not found')
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      createReadStream(path)
        .on('error', () => response.destroy())
        .pipe(response)
    } catch {
      response.writeHead(404).end('not found')
    }
  })
  mkdirSync(root, { recursive: true })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ url: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => server.close(done)) })
    })
  })
}
