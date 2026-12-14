import { evalNumber, type Scope } from '../lisp/eval'
import { isList, isText, LispError, parse, type Ast } from '../lisp/parse'

/**
 * The show, as this window sees it: each entry of the folder `live/`, by its name.
 * It stays the same as the folder in the two directions, through [[../../live-server.ts]]:
 * `set` writes the file, and a file that changes on disk changes the entry here.
 */

const WRITE_AFTER_MS = 60
/** The address of a 3D model file, and of a sound file. Each other file entry is an image. */
const MODEL_FILE = /\.(glb|obj|stl)\?/
const SOUND_FILE = /\.(wav|mp3|ogg|flac|m4a)\?/
const VIDEO_FILE = /\.(mp4|webm)\?/

type Change = { name: string; text?: string | null; image?: string | null; from: string | null }

export class LiveEnv {
  private readonly texts = new Map<string, string>()
  private readonly forms = new Map<string, Ast>()
  /** The file entries: the address of each image, 3D model and sound file of the show, by name. */
  private readonly images = new Map<string, string>()
  /** The faults of the entries, by name: a form that does not read, or a value that does not compute. */
  readonly faults = new Map<string, string>()
  /** The entries whose text does not read. */
  private readonly broken = new Set<string>()
  private readonly listeners = new Set<(name: string) => void>()
  private readonly writes = new Map<string, number>()
  private readonly linkListeners = new Set<(up: boolean) => void>()
  /** Marks the writes of this window, so their echo from the server is not applied a second time. */
  private readonly id = Math.random().toString(36).slice(2)

  private constructor() {}

  /** Reads the show from the server and follows its changes. */
  static async connect(): Promise<LiveEnv> {
    const env = new LiveEnv()
    const response = await fetch('/live/all')
    if (!response.ok)
      throw new Error(`The show folder did not load (${response.status}). Start the app with "pnpm dev".`)
    const all = (await response.json()) as { texts: Record<string, string>; images: Record<string, string> }
    for (const [name, text] of Object.entries(all.texts)) env.apply(name, text)
    for (const [name, address] of Object.entries(all.images)) env.images.set(name, address)
    const events = new EventSource('/live/events')
    events.addEventListener('message', (event: MessageEvent<string>) => {
      const change = JSON.parse(event.data) as Change
      if (change.image !== undefined) env.applyImage(change.name, change.image)
      else if (change.from !== env.id) env.apply(change.name, change.text ?? null)
    })
    events.addEventListener('open', () => env.tellLink(true))
    events.addEventListener('error', () => env.tellLink(false))
    return env
  }

  private tellLink(up: boolean): void {
    for (const listener of this.linkListeners) listener(up)
  }

  /** `listener` gets `false` when the link to the server drops, and `true` when it is back. */
  onLink(listener: (up: boolean) => void): void {
    this.linkListeners.add(listener)
  }

  private apply(name: string, text: string | null): void {
    if (text === null) {
      if (!this.texts.delete(name)) return
      this.forms.delete(name)
      this.faults.delete(name)
      this.broken.delete(name)
    } else {
      if (this.texts.get(name) === text) return
      this.texts.set(name, text)
      try {
        this.forms.set(name, parse(text))
        this.faults.delete(name)
        this.broken.delete(name)
      } catch (error) {
        // The last good form stays in use while the text has a fault.
        this.faults.set(name, error instanceof Error ? error.message : String(error))
        this.broken.add(name)
      }
    }
    for (const listener of this.listeners) listener(name)
  }

  private applyImage(name: string, address: string | null): void {
    if (address === null) this.images.delete(name)
    else this.images.set(name, address)
    for (const listener of this.listeners) listener(name)
  }

  /** The address of an image entry. It changes when the file changes. */
  readonly image = (name: string): string | undefined => {
    const address = this.images.get(name)
    const other =
      address === undefined || MODEL_FILE.test(address) || SOUND_FILE.test(address) || VIDEO_FILE.test(address)
    return other ? undefined : address
  }

  /** The address of a 3D model entry. It changes when the file changes. */
  readonly model = (name: string): string | undefined => {
    const address = this.images.get(name)
    return address !== undefined && MODEL_FILE.test(address) ? address : undefined
  }

  /** The address of a video entry. It changes when the file changes. */
  readonly video = (name: string): string | undefined => {
    const address = this.images.get(name)
    return address !== undefined && VIDEO_FILE.test(address) ? address : undefined
  }

  /** The address of a sound entry. It changes when the file changes. */
  readonly sound = (name: string): string | undefined => {
    const address = this.images.get(name)
    return address !== undefined && SOUND_FILE.test(address) ? address : undefined
  }

  soundNames(): string[] {
    return this.fileNames().filter((name) => this.sound(name) !== undefined)
  }

  /** The names of the image, model and sound entries. */
  fileNames(): string[] {
    return [...this.images.keys()].toSorted()
  }

  /** `listener` gets the name of each entry that changes, from this window or from the disk. */
  onChange(listener: (name: string) => void): void {
    this.listeners.add(listener)
  }

  /** The names under a folder, in order. `names('scene')` gives `scene/mosaic`, not `scene`. */
  names(folder = ''): string[] {
    const prefix = folder ? `${folder}/` : ''
    return [...this.texts.keys()].filter((name) => name.startsWith(prefix)).toSorted()
  }

  text(name: string): string | undefined {
    return this.texts.get(name)
  }

  readonly form = (name: string): Ast | undefined => this.forms.get(name)

  /** Changes an entry here at once, and writes its file a moment later (a slider sends many values). */
  set(name: string, text: string): void {
    this.apply(name, text.trim())
    clearTimeout(this.writes.get(name))
    this.writes.set(
      name,
      window.setTimeout(() => {
        this.writes.delete(name)
        void fetch(`/live/entry/${name}?from=${this.id}`, { method: 'PUT', body: this.texts.get(name) ?? '' })
      }, WRITE_AFTER_MS),
    )
  }

  remove(name: string): void {
    clearTimeout(this.writes.get(name))
    this.apply(name, null)
    void fetch(`/live/entry/${name}?from=${this.id}`, { method: 'DELETE' })
  }

  /** Puts the starter show back. The server sends each entry again. */
  async reset(): Promise<void> {
    await fetch('/live/reset', { method: 'POST' })
  }

  /** True when the entry is one number, and not a form that computes one. A slider can then own it. */
  isPlain(name: string): boolean {
    return typeof this.forms.get(name) === 'number'
  }

  /** The value of a number entry now. A fault gives `fallback` and goes in `faults`. */
  number(name: string, signals: Scope['signals'], fallback = 0): number {
    const form = this.forms.get(name)
    if (form === undefined) return fallback
    // A sample player is a number that the caller has under its name: 1 when its sound starts, then it falls.
    if (isList(form) && form[0] === 'sample') return signals[name] ?? 0
    try {
      const value = evalNumber(form, { signals, lookup: this.form })
      if (!Number.isFinite(value)) throw new LispError('The value is not a finite number.')
      this.clear(name)
      return value
    } catch (error) {
      this.fault(name, error)
      return fallback
    }
  }

  /** An entry that holds one word, as `key` holds `a`. */
  word(name: string, fallback: string): string {
    const form = this.forms.get(name)
    return typeof form === 'string' ? form : fallback
  }

  /** An entry that holds a list of texts, as a palette holds four colours. */
  texts4(name: string): string[] | undefined {
    const form = this.forms.get(name)
    if (form === undefined || !isList(form)) return undefined
    const list = form.filter(isText).map((item) => item.text)
    return list.length === 4 ? list : undefined
  }

  /** Records a fault of an entry and tells the listeners one time. */
  fault(name: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    if (this.faults.get(name) === message) return
    this.faults.set(name, message)
    for (const listener of this.listeners) listener(name)
  }

  /** Removes a fault that `fault` recorded, when the entry computes again. A text that does not read keeps its fault. */
  clear(name: string): void {
    if (this.broken.has(name)) return
    if (this.faults.delete(name)) for (const listener of this.listeners) listener(name)
  }
}
