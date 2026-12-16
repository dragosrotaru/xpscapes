import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'vite'
import { liveServer } from './live-server.ts'

// A network guest can edit tracked content. Share a preview only with an explicit --host.
function previewAddress() {
  if (statSync(join(import.meta.dirname, '..', '.git'), { throwIfNoEntry: false })?.isFile()) {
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

export default defineConfig({
  plugins: [liveServer()],
  // Three pages: index.html is the control window, output.html is the TV window, remote.html is the remote for a phone.
  build: { rolldownOptions: { input: ['index.html', 'output.html', 'remote.html'] } },
  // A change in content/ must not load the page again: the app reads it through the live server.
  server: { ...address, watch: { ignored: ['**/content/**'] } },
  preview: address,
})
