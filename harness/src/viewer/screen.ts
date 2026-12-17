import { reviewedScreenScripts } from './screen-policy.ts'

const MiB = 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
const tags = new Set(
  'main header section footer article div span br i b p h1 h2 h3 h4 h5 h6 button input label form'.split(' '),
)
const safeAttributes = new Set('id class hidden aria-live aria-label for placeholder'.split(' '))

function base64(bytes: Uint8Array): string {
  const chunks = []
  for (let i = 0; i < bytes.length; i += 24_576) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24_576))))
  }
  return chunks.join('')
}

function unsupported(): never {
  throw Error('Unsupported screen. Use simple HTML, relative PNG images, a local stylesheet and one reviewed module.')
}

/** This grammar accepts only quoted attributes. No HTML parser runs in the host. */
function attributes(text: string): Map<string, string> {
  const result = new Map<string, string>()
  const pair = /\s+([a-z-]+)(?:="([^"<>]*)")?/y
  while (pair.lastIndex < text.length) {
    const start = pair.lastIndex
    const match = pair.exec(text)
    if (!match) {
      if (/^\s*\/?$/.test(text.slice(start))) break
      unsupported()
    }
    const key = match[1]!
    if (result.has(key) || (match[2] === undefined && key !== 'hidden')) unsupported()
    result.set(key, match[2] ?? '')
  }
  return result
}

// Inside the module only. No persistent preferences or remote speech services.
// Browsers disable native submit events in frames without allow-forms.
// Deliver local events for the two supported ways of sending a line.
const offline = String.raw`
const localStorage = {
  values: new Map(),
  getItem(key) { return this.values.get(key) ?? null },
  setItem(key, value) { this.values.set(key, String(value)) }
}
const speechSynthesis = {
  getVoices() { return window.speechSynthesis?.getVoices().filter(v => v.localService) ?? [] },
  set onvoiceschanged(listener) { window.speechSynthesis?.addEventListener('voiceschanged', listener) },
  cancel() { window.speechSynthesis?.cancel() },
  resume() { window.speechSynthesis?.resume() },
  speak(utterance) {
    if (utterance.voice?.localService) window.speechSynthesis.speak(utterance)
    else utterance.onerror?.()
  }
}
for (const form of document.forms) {
  const submit = event => {
    event.preventDefault()
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  }
  form.addEventListener('click', event => {
    if (event.target.closest('button')) submit(event)
  })
  form.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.target.matches('input')) submit(event)
  })
}
`

/**
 * Call only after the person chooses this screen. The trusted host supplies
 * reviewed script IDs. Never take that set from a Scape or its manifest.
 * The caller inserts the detached frame. It needs no message channel.
 */
export async function screenFrame(
  path: string,
  files: ReadonlyMap<string, Uint8Array>,
  reviewed: ReadonlySet<string> = reviewedScreenScripts,
): Promise<HTMLIFrameElement> {
  if (!/^public\/screens\/[a-z0-9][a-z0-9_-]*\/index\.html$/.test(path)) throw Error('Invalid screen path.')
  const root = path.slice(0, -'index.html'.length)
  let remaining = 32 * MiB
  function resource(url: string | undefined, extension: string) {
    if (!url || !/^(?:\.\/)?(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.[a-z]+$/.test(url) || !url.endsWith(extension)) unsupported()
    const name = root + url.replace(/^\.\//, '')
    const bytes = files.get(name)
    if (!bytes) throw Error('Missing screen file ' + name)
    remaining -= bytes.byteLength
    if (remaining < 0 || (extension !== '.png' && bytes.byteLength > MiB)) throw Error('Screen is too large.')
    return bytes
  }

  const html = decoder.decode(resource('index.html', '.html')).replace(/^\s*<!doctype html>/i, '')
  const nonce = base64(crypto.getRandomValues(new Uint8Array(24)))
  const policy = [
    "default-src 'none'",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    'img-src data:',
    "script-src 'nonce-" + nonce + "'",
    "style-src 'nonce-" + nonce + "'",
  ].join('; ')
  const parts = [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">',
    '<meta name="referrer" content="no-referrer"></head><body>',
  ]
  let module: Uint8Array<ArrayBuffer> | undefined
  const tag = /<(\/?)([a-z][a-z0-9]*)([^<>]*)>/y
  for (let at = 0; at < html.length;) {
    const start = html.indexOf('<', at)
    if (start < 0) {
      parts.push(html.slice(at))
      break
    }
    parts.push(html.slice(at, start))
    tag.lastIndex = start
    const token = tag.exec(html)
    if (!token) unsupported()
    at = tag.lastIndex
    const name = token[2]!
    const attrs = attributes(token[3]!)
    if (name === 'html' || name === 'head' || name === 'body' || name === 'title') {
      // Skip document wrappers. A title is metadata, not visible page text.
      if (name === 'title' && !token[1]) {
        const end = html.indexOf('</title>', at)
        if (end < 0) unsupported()
        at = end + '</title>'.length
      }
      continue
    }
    if (token[1]) {
      if (!tags.has(name) || attrs.size) unsupported()
      parts.push('</' + name + '>')
    } else if (name === 'meta') {
      if (!attrs.has('charset') && !['viewport', 'theme-color'].includes(attrs.get('name') ?? '')) unsupported()
    } else if (name === 'link') {
      if (attrs.size !== 2 || attrs.get('rel') !== 'stylesheet') unsupported()
      // Skip remote font imports. Only embedded images are available to CSS.
      const css = decoder
        .decode(resource(attrs.get('href'), '.css'))
        .replace(/@import\s+url\((['"])https:\/\/[^'"]+\1\)\s*;/gi, '')
      // Surface unsupported URLs early. CSP enforces the boundary even for obfuscated CSS.
      const external = css.replace(/url\("data:image\/[^"]*"\)/gi, '')
      if (css.includes('<') || /@import|url\s*\(/i.test(external)) unsupported()
      parts.push('<style nonce="' + nonce + '">' + css + '</style>')
    } else if (name === 'script') {
      if (module || attrs.size !== 2 || attrs.get('type') !== 'module' || !html.startsWith('</script>', at))
        unsupported()
      module = Uint8Array.from(resource(attrs.get('src'), '.js'))
      at += '</script>'.length
    } else {
      if (name !== 'img' && !tags.has(name)) unsupported()
      parts.push('<' + name)
      if (name === 'input' || name === 'form') {
        attrs.delete('autocomplete')
        parts.push(' autocomplete="off" spellcheck="false"')
      }
      if (name === 'img') {
        const image = resource(attrs.get('src'), '.png')
        attrs.delete('src')
        parts.push(' src="data:image/png;base64,' + base64(image) + '"')
      }
      for (const [key, value] of attrs) {
        if (!safeAttributes.has(key)) unsupported()
        parts.push(' ' + key + '="' + value + '"')
      }
      parts.push('>')
    }
  }

  if (module) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', module))
    const id = 'sha256:' + Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
    if (!reviewed.has(id)) throw Error('This screen needs a reviewed script before it can play.')
    const js = decoder.decode(module)
    if (/<\/?script/i.test(js)) unsupported()
    parts.push('<script nonce="' + nonce + '" type="module">' + offline + js + '</script>')
  }
  parts.push('</body></html>')
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', module ? 'allow-scripts' : '')
  frame.referrerPolicy = 'no-referrer'
  frame.allow = "camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; usb 'none'; fullscreen 'none'"
  frame.title = 'Offline Scape screen'
  frame.srcdoc = parts.join('')
  return frame
}
