import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'vite'
import { liveServer } from './live-server.ts'

// A network guest can edit tracked content. Share a preview only with an explicit --host.
function previewAddress() {
  if (statSync(join(import.meta.dirname, '..', '..', '.git'), { throwIfNoEntry: false })?.isFile()) {
    const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
    }).trimEnd()
    const file = join(gitDir, 'xpscapes.json')
    if (existsSync(file)) {
      const { port } = JSON.parse(readFileSync(file, 'utf8')) as { port: number }
      return { host: 'localhost', port, strictPort: true }
    }
  }
  return { host: 'localhost', port: 5181, strictPort: true }
}
const address = previewAddress()

// The development server reads only the player, the shared packages and the installed modules. It does not serve
// any other file of the checkout. A page or a program reads and changes the Scape through the live server (/live),
// which is open to each program on this computer.
const checkout = join(import.meta.dirname, '..', '..')
const readable = [import.meta.dirname, join(checkout, 'packages'), join(checkout, 'node_modules')]

export default defineConfig({
  plugins: [liveServer()],
  // Keep executable pages separate from private author files in content/. A screen of a Scape is in public/screens/.
  publicDir: '../../public',
  build: { rolldownOptions: { input: ['index.html', 'output.html', 'remote.html'] } },
  // A change in content/ must not load the page again: the app reads it through the live server.
  server: {
    ...address,
    cors: false,
    fs: { strict: true, allow: readable },
    watch: { ignored: ['**/content/**', '**/.scape-live/**', '**/scape.pal', '**/rig.pal'] },
  },
  preview: { ...address, cors: false },
})
