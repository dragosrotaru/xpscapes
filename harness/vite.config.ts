import { defineConfig } from 'vite'
import { liveServer } from './live-server.ts'

export default defineConfig({
  plugins: [liveServer()],
  // Three pages: index.html is the control window, output.html is the TV window, remote.html is the remote for a phone.
  build: { rolldownOptions: { input: ['index.html', 'output.html', 'remote.html'] } },
  // A change in the show folder must not load the page again: the app reads it through the live server.
  // `host: true`: the other devices of the network can open the remote page. The server has no sign-in.
  server: { host: true, port: 5181, strictPort: true, watch: { ignored: ['**/live/**', '**/shows/**'] } },
  preview: { host: true, port: 5181, strictPort: true },
})
