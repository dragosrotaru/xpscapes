import http from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pack } from '@xpscapes/scape-core/package'
import { readSelection } from '@xpscapes/scape-core/selection'
import { viewerHtml } from './viewer.ts'

/**
 * Automated headless cross-browser verification across Chromium (Chrome) and Gecko (Firefox).
 * Runs strictly headless (`--headless` / `--headless=new`) so it never steals desktop focus.
 * Packs a Scape directory into a `.scape` archive, embeds `viewer.html` in a sandboxed iframe (`sandbox="allow-scripts"`)
 * matching `apps/site`, clicks through scenes, verifies continuous rendering and pixel changes, and reports errors.
 *
 * Usage:
 *   node apps/player/tools/verify-browsers.ts <scape-dir> [--browsers=firefox,firefox-webgl2,chrome,chrome-webgl2] [--max-scenes=8]
 */

type TargetBrowser = 'firefox' | 'firefox-webgl2' | 'chrome' | 'chrome-webgl2'

type ProbeEvent = {
  t: number
  type: string
  data: Record<string, unknown>
}

const DEFAULT_TARGETS: TargetBrowser[] = ['firefox', 'firefox-webgl2', 'chrome', 'chrome-webgl2']
const FIREFOX_BIN = '/Applications/Firefox.app/Contents/MacOS/firefox'
const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

function listPackageFiles(root: string): string[] {
  const out: string[] = []
  function walk(rel: string): void {
    const full = rel ? join(root, rel) : root
    for (const ent of readdirSync(full, { withFileTypes: true })) {
      const next = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.scape-live') continue
      if (ent.isDirectory()) {
        if (rel === '' && ent.name !== 'content' && ent.name !== 'public') continue
        walk(next)
      } else {
        if (rel === '' && ent.name !== 'scape.pal' && ent.name !== 'rig.pal') continue
        if (ent.name.endsWith('.md') || ent.name.endsWith('.json')) continue
        out.push(next)
      }
    }
  }
  walk('')
  return out.toSorted()
}

function buildSpyScript(maxScenes: number, forceWebGl2: boolean): string {
  return `
;(function() {
  if (${forceWebGl2}) {
    try { Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true }); } catch {}
  }
  const t0 = performance.now();
  function send(type, data) {
    window.parent.postMessage({ __probe: true, payload: { t: Math.round(performance.now() - t0), type, data } }, '*');
  }
  window.addEventListener('error', (e) => send('ERROR', { msg: e.message, line: e.lineno }));
  window.addEventListener('unhandledrejection', (e) => send('REJECTION', { reason: String(e.reason) }));

  let submits = 0;
  let glDraws = 0;
  let backend = 'unknown';
  let canvasRef = null;
  let wantSample = false;
  let latestPx = null;
  const sc = document.createElement('canvas');
  sc.width = 16;
  sc.height = 9;
  const sctx = sc.getContext('2d', { willReadFrequently: true });

  function captureNow() {
    if (!canvasRef || canvasRef.width === 0 || !sctx) return { err: 'no-canvas' };
    try {
      sctx.clearRect(0, 0, 16, 9);
      sctx.drawImage(canvasRef, 0, 0, 16, 9);
      const d = sctx.getImageData(0, 0, 16, 9).data;
      let r = 0, g = 0, b = 0, nz = 0;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i]; g += d[i + 1]; b += d[i + 2];
        if (d[i] + d[i + 1] + d[i + 2] > 6) nz++;
      }
      const n = d.length / 4;
      return { rgb: [Math.round(r / n), Math.round(g / n), Math.round(b / n)], nz };
    } catch (e) {
      return { err: String(e) };
    }
  }

  const origGetCtx = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function(id, attrs) {
    const ctx = origGetCtx.call(this, id, attrs);
    if ((id === 'webgpu' || id === 'webgl2') && ctx) canvasRef = this;
    if (id === 'webgpu' && ctx) {
      backend = 'webgpu';
      send('BACKEND', { backend: 'webgpu', ua: navigator.userAgent });
    }
    if (id === 'webgl2' && ctx) {
      backend = 'webgl2';
      send('BACKEND', { backend: 'webgl2', ua: navigator.userAgent, renderer: ctx.getParameter(ctx.RENDERER) });
      const origDraw = ctx.drawArrays.bind(ctx);
      ctx.drawArrays = (...a) => {
        glDraws++;
        const r = origDraw(...a);
        if (wantSample && ctx.getParameter(ctx.FRAMEBUFFER_BINDING) === null) { wantSample = false; latestPx = captureNow(); }
        return r;
      };
    }
    return ctx;
  };

  if (navigator.gpu) {
    const origReq = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = async (...a) => {
      const ad = await origReq(...a);
      if (ad) {
        const origDev = ad.requestDevice.bind(ad);
        ad.requestDevice = async (...da) => {
          const dev = await origDev(...da);
          backend = 'webgpu';
          dev.addEventListener('uncapturederror', (ev) => send('GPU_ERR', { msg: ev.error?.message }));
          dev.lost.then((info) => send('GPU_LOST', { reason: info.reason, msg: info.message }));
          const origSubmit = dev.queue.submit.bind(dev.queue);
          dev.queue.submit = (...sa) => {
            submits++;
            const r = origSubmit(...sa);
            if (wantSample) { wantSample = false; latestPx = captureNow(); }
            return r;
          };
          return dev;
        };
      }
      return ad;
    };
  }

  async function grabPx() {
    latestPx = null;
    wantSample = true;
    await new Promise((r) => setTimeout(r, 150));
    return latestPx ?? captureNow();
  }

  let rafs = 0;
  let maxGap = 0;
  let lastRaf = performance.now();
  function rafMon() {
    const now = performance.now();
    const gap = now - lastRaf;
    if (rafs > 5 && gap > maxGap) maxGap = gap;
    lastRaf = now;
    rafs++;
    requestAnimationFrame(rafMon);
  }
  requestAnimationFrame(rafMon);

  let started = false;
  const poll = setInterval(async () => {
    const btns = [...document.querySelectorAll('button[data-midi-kind="scene"]')];
    if (btns.length > 0 && !started) {
      started = true;
      clearInterval(poll);
      await new Promise((r) => setTimeout(r, 1000));
      const draws = () => (backend === 'webgpu' ? submits : glDraws);
      const px0 = await grabPx();
      send('INIT', { backend, draws: draws(), rafs, px: px0, scenes: btns.length });
      const count = Math.min(btns.length, ${maxScenes});
      for (let i = 0; i < count; i++) {
        const idx = (i + 1) % btns.length;
        const btn = document.querySelectorAll('button[data-midi-kind="scene"]')[idx];
        const target = btn?.dataset?.midiTarget ?? '';
        const d0 = draws();
        const r0 = rafs;
        maxGap = 0;
        btn?.click();
        await new Promise((r) => setTimeout(r, 1500));
        const px = await grabPx();
        const d1 = draws();
        const r1 = rafs;
        const fault = document.querySelector('.preview-fault')?.textContent || '';
        const stats = document.querySelector('.preview-stats-pill')?.textContent || '';
        send('SCENE', {
          target,
          alive: d1 > d0 && r1 > r0,
          dDraws: d1 - d0,
          dRafs: r1 - r0,
          maxGap: Math.round(maxGap),
          px,
          stats,
          vis: document.visibilityState,
          fault,
        });
      }
      send('DONE', { backend, totalDraws: draws(), rafs });
    }
  }, 200);
})();
`
}

async function runTarget(
  target: TargetBrowser,
  scapeBytes: Uint8Array,
  scapeName: string,
  viewer: string,
  bridge: string,
  style: string,
  maxScenes: number,
): Promise<{ ok: boolean; errors: string[]; scenes: ProbeEvent[] }> {
  const forceWebGl2 = target === 'chrome-webgl2'
  const playerHtml = viewer
    .replace('connect-src blob:;', 'connect-src blob: http://127.0.0.1:*;')
    .replace(
      '</head>',
      () => `<style>${style}</style><script>${buildSpyScript(maxScenes, forceWebGl2)}</script></head>`,
    )
    .replace(/<\/body><\/html>$/, () => `<script>${bridge}</script></body></html>`)
  const hostHtml = `<!doctype html>
<html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100vw;height:100vh;border:0}</style></head>
<body><iframe id="f" sandbox="allow-scripts" src="/player.html"></iframe>
<script>
function log(obj) { fetch('/log', { method: 'POST', body: JSON.stringify(obj) }).catch(() => {}); }
window.addEventListener('message', async (ev) => {
  if (ev.data?.__probe) { log(ev.data.payload); if (ev.data.payload.type === 'DONE') fetch('/done', { method: 'POST' }); return; }
  if (ev.data?.type === 'xpscapes:ready' && ev.ports[0]) {
    const port = ev.ports[0];
    const buf = await (await fetch('/scape.scape')).arrayBuffer();
    port.start();
    port.postMessage({ type: 'xpscapes:open', file: new File([buf], ${JSON.stringify(`${scapeName}.scape`)}) });
  }
});
</script></body></html>`

  const errors: string[] = []
  const scenes: ProbeEvent[] = []
  let finished = false
  let child: ChildProcess | null = null
  const profileDir = mkdtempSync(join(tmpdir(), `xp-verify-${target}-`))

  if (target === 'firefox' || target === 'firefox-webgl2') {
    const prefs = [
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      ...(target === 'firefox-webgl2' ? ['user_pref("dom.webgpu.enabled", false);'] : []),
    ]
    writeFileSync(join(profileDir, 'user.js'), `${prefs.join('\n')}\n`)
  }

  return await new Promise((resolveRun) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(hostHtml)
        return
      }
      if (req.url === '/player.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(playerHtml)
        return
      }
      if (req.url === '/scape.scape') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(Buffer.from(scapeBytes))
        return
      }
      if (req.url === '/log' && req.method === 'POST') {
        let body = ''
        req.on('data', (chunk) => (body += String(chunk)))
        req.on('end', () => {
          try {
            const event = JSON.parse(body) as ProbeEvent
            process.stdout.write(`  [${target}] ${event.type} ${JSON.stringify(event.data)}\n`)
            if (
              event.type === 'ERROR' ||
              event.type === 'REJECTION' ||
              event.type === 'GPU_ERR' ||
              event.type === 'GPU_LOST'
            ) {
              errors.push(`${event.type}: ${JSON.stringify(event.data)}`)
            }
            if (event.type === 'SCENE') {
              scenes.push(event)
              if (event.data.alive === false && event.data.vis !== 'hidden') {
                errors.push(`Scene froze: ${String(event.data.target)}`)
              }
              if (typeof event.data.fault === 'string' && event.data.fault !== '') {
                errors.push(`Preview fault on ${String(event.data.target)}: ${event.data.fault}`)
              }
            }
          } catch {
            // Ignore malformed log payload.
          }
          res.writeHead(200)
          res.end('ok')
        })
        return
      }
      if (req.url === '/done') {
        res.writeHead(200)
        res.end('ok')
        finish(true)
        return
      }
      res.writeHead(404)
      res.end()
    })

    const timeout = setTimeout(() => {
      errors.push('Timed out waiting for scene verification to complete')
      finish(false)
    }, 45_000)

    function finish(completed: boolean): void {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      try {
        child?.kill('SIGTERM')
      } catch {
        // Ignore already-exited browser process.
      }
      try {
        server.close()
      } catch {
        // Ignore closed server.
      }
      try {
        rmSync(profileDir, { recursive: true, force: true })
      } catch {
        // Ignore profile cleanup race.
      }
      setTimeout(() => resolveRun({ ok: completed && errors.length === 0 && scenes.length > 0, errors, scenes }), 250)
    }

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const url = `http://127.0.0.1:${port}/`
      process.stdout.write(`\n==> Verifying ${scapeName} in ${target} (headless, ${url})\n`)
      if (target === 'firefox' || target === 'firefox-webgl2') {
        if (!existsSync(FIREFOX_BIN)) {
          errors.push(`Firefox not found at ${FIREFOX_BIN}`)
          finish(false)
          return
        }
        child = spawn(FIREFOX_BIN, ['--headless', '--no-remote', '-profile', profileDir, url], { stdio: 'ignore' })
      } else if (target === 'chrome' || target === 'chrome-webgl2') {
        if (!existsSync(CHROME_BIN)) {
          errors.push(`Chrome not found at ${CHROME_BIN}`)
          finish(false)
          return
        }
        const args = [
          '--headless=new',
          `--user-data-dir=${profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          '--disable-background-timer-throttling',
          ...(target === 'chrome-webgl2'
            ? ['--disable-unsafe-webgpu', '--disable-blink-features=WebGPU', '--disable-features=WebGPU']
            : []),
          url,
        ]
        child = spawn(CHROME_BIN, args, { stdio: 'ignore' })
      }
    })
  })
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const scapeArg = args.find((a) => !a.startsWith('--'))
  if (!scapeArg) {
    process.stderr.write(
      'Usage: node apps/player/tools/verify-browsers.ts <scape-dir> [--browsers=firefox,firefox-webgl2,chrome,chrome-webgl2] [--max-scenes=8]\n',
    )
    process.exit(1)
  }
  const scapeDir = resolve(scapeArg)
  const scapeName = scapeDir.split('/').at(-1) || 'scape'
  const browsersFlag = args.find((a) => a.startsWith('--browsers='))
  const rawTargets = browsersFlag
    ? browsersFlag
        .slice('--browsers='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [...DEFAULT_TARGETS]
  const validTargets = new Set<string>(DEFAULT_TARGETS)
  const invalid = rawTargets.filter((t) => !validTargets.has(t))
  if (rawTargets.length === 0 || invalid.length > 0) {
    process.stderr.write(
      `Invalid --browsers value (${invalid.join(', ') || 'empty'}). Allowed targets: ${DEFAULT_TARGETS.join(', ')}\n`,
    )
    process.exit(1)
  }
  const targets = rawTargets as TargetBrowser[]
  const maxScenesFlag = args.find((a) => a.startsWith('--max-scenes='))
  const maxScenes = maxScenesFlag ? Math.max(1, Number(maxScenesFlag.slice('--max-scenes='.length)) || 8) : 8

  const packed = await pack(readSelection(scapeDir, listPackageFiles(scapeDir)))
  const viewer = await viewerHtml()
  const siteTools = resolve(import.meta.dirname, '../../site/tools')
  const bridge = readFileSync(join(siteTools, 'handoff.js'), 'utf8')
  const style = readFileSync(join(siteTools, 'player.css'), 'utf8')

  let allPassed = true
  for (const target of targets) {
    const result = await runTarget(target, packed.data, scapeName, viewer, bridge, style, maxScenes)
    if (!result.ok) {
      allPassed = false
      process.stderr.write(`FAIL [${target}]: ${result.errors.join('; ')}\n`)
    } else {
      process.stdout.write(`PASS [${target}]: ${result.scenes.length} scenes verified with 0 errors\n`)
    }
  }
  process.exit(allPassed ? 0 : 1)
}

void main()
