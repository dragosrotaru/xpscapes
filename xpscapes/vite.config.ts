import { defineConfig } from 'vite'
import { liveServer } from './live-server.ts'

export default defineConfig({
  plugins: [liveServer()],
  // Two pages: index.html is the control window, output.html is the TV window.
  build: { rolldownOptions: { input: ['index.html', 'output.html'] } },
  // A change in the show folder must not load the page again: the app reads it through the live server.
  server: { port: 5181, strictPort: true, watch: { ignored: ['**/live/**', '**/shows/**'] } },
  preview: { port: 5181, strictPort: true },
})
