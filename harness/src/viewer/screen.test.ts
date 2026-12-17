import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { screenFrame } from './screen.ts'

const base = 'public/screens/demo/'
const entry = base + 'index.html'
const app = 'document.body.textContent = "ready"'
const id = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex')
const reviewed = new Set([id(app)])
const script = '<script type="module" src="./app.js"></script>'
const encode = (text: string) => new TextEncoder().encode(text)
function files(html: string) {
  return new Map([
    [entry, encode(html)],
    [base + 'app.js', encode(app)],
    [base + 'style.css', encode("@import url('https://example.invalid/fonts;a');\nmain {color: blue}")],
    [base + 'art/pic.png', new Uint8Array([1, 2, 3])],
    [base + 'not-used.js', encode('never include this resource')],
  ])
}

const makeFrame = vi.fn((tag: string) => {
  expect(tag).toBe('iframe')
  return {
    setAttribute(name: string, value: string) {
      Object.assign(this, { [name]: value })
    },
  }
})

describe('an offline program screen', () => {
  beforeEach(() => {
    makeFrame.mockClear()
    vi.stubGlobal('document', { createElement: makeFrame })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('returns one detached opaque frame with policy before all bundled content', async () => {
    const html =
      '<!doctype html><html lang="en"><head><link rel="stylesheet" href="./style.css" /></head>' +
      '<body><main class="room"><img\n src="./art/pic.png" /></main>' +
      script +
      '</body></html>'
    const frame = await screenFrame(entry, files(html), reviewed)
    expect(frame.sandbox).toBe('allow-scripts')
    expect(frame.referrerPolicy).toBe('no-referrer')
    expect(frame.src).toBeUndefined()
    expect(makeFrame).toHaveBeenCalledTimes(1)
    const doc = frame.srcdoc
    expect(doc.indexOf('Content-Security-Policy')).toBeGreaterThan(0)
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('color: blue'))
    for (const directive of ['default-src', 'connect-src', 'base-uri', 'form-action', 'frame-src', 'worker-src'])
      expect(doc).toContain(directive + " 'none'")
    expect(doc).not.toMatch(/unsafe-inline|unsafe-eval|example\.invalid|\.\/app\.js|\.\/style\.css|never include/)
    expect(doc).toContain('data:image/png;base64,AQID')
    expect(doc).toContain(app)
    const nonce = doc.match(/script-src 'nonce-([^']+)'/)?.[1]
    expect(nonce).toBeTruthy()
    expect(doc).toContain('<script nonce="' + nonce + '" type="module">')
    expect(doc).toContain('<style nonce="' + nonce + '">')
  })

  it('keeps static content script-free and disables form autofill', async () => {
    const frame = await screenFrame(entry, files('<form><input autocomplete="email"></form>'))
    expect(frame.sandbox).toBe('')
    expect(frame.srcdoc).not.toContain('<script')
    expect(frame.srcdoc).toContain('<input autocomplete="off" spellcheck="false">')
  })

  it('protects the verified script from later changes to its input bytes', async () => {
    const data = files(script)
    const pending = screenFrame(entry, data, reviewed)
    data.get(base + 'app.js')!.fill(0)
    expect((await pending).srcdoc).toContain(app)
  })

  it('rejects styles that depend on network resources', async () => {
    const data = files('<link rel="stylesheet" href="./style.css">')
    data.set(base + 'style.css', encode('main {background: url("/live/all")}'))
    await expect(screenFrame(entry, data)).rejects.toThrow()
  })

  it('refuses an unreviewed or changed script even if the package claims approval', async () => {
    const data = files(script)
    data.set(base + 'approved.json', encode(JSON.stringify([...reviewed])))
    await expect(screenFrame(entry, data)).rejects.toThrow(/review/i)
    await expect(screenFrame(entry, data, new Set())).rejects.toThrow(/review/i)
    data.set(base + 'app.js', encode(app + '\n'))
    await expect(screenFrame(entry, data, reviewed)).rejects.toThrow(/review/i)
    expect(makeFrame).not.toHaveBeenCalled()
  })

  it('never embeds an inline script terminator from a script or stylesheet', async () => {
    const data = files(script)
    const bad = 'const x = "</ScRiPt><p>"'
    data.set(base + 'app.js', encode(bad))
    await expect(screenFrame(entry, data, new Set([id(bad)]))).rejects.toThrow()
    const styles = files('<link rel="stylesheet" href="./style.css">')
    styles.set(base + 'style.css', encode('/* </style><img src="/live"> */'))
    await expect(screenFrame(entry, styles, reviewed)).rejects.toThrow()
    expect(makeFrame).not.toHaveBeenCalled()
  })

  it.each([
    '<script>go()</script>',
    '<script src="./app.js"></script>',
    '<button onclick="go()">',
    '<iframe srcdoc="test">',
    '<base href="https://example.invalid/">',
    '<meta http-equiv="refresh" content="0">',
    '<link rel="preconnect" href="https://example.invalid/">',
    '<a href="/live">',
    '<form action="/live">',
    '<img src="//example.invalid/pic.png">',
    '<img src="./../demo/art/pic.png">',
    '<img src="./%2e%2e/secret.png">',
    '<img src="./art/missing.png">',
    '<img src="./app.js">',
    '<img src="./art/pic.png" srcset="/live">',
    '<img src="./art/pic.png" src="./art/pic.png">',
    '<img src="./art/pic.png" /><',
  ])('rejects missing resources and unsupported markup before creating a frame for %s', async (html) => {
    await expect(screenFrame(entry, files(html), reviewed)).rejects.toThrow()
    expect(makeFrame).not.toHaveBeenCalled()
  })

  it('limits screen paths, bytes and encoding', async () => {
    for (const path of ['index.html', 'public/screens/../index.html', base + 'more/index.html', base + 'app.js']) {
      await expect(screenFrame(path, files(script), reviewed)).rejects.toThrow()
    }
    await expect(screenFrame(entry, new Map(), reviewed)).rejects.toThrow()
    await expect(screenFrame(entry, new Map([[entry, new Uint8Array([0xff])]]), reviewed)).rejects.toThrow()
    await expect(screenFrame(entry, new Map([[entry, new Uint8Array(2 * 1024 * 1024)]]), reviewed)).rejects.toThrow()
    expect(makeFrame).not.toHaveBeenCalled()
  })
})
