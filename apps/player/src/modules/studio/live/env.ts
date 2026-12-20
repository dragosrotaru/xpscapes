import { contract, type Contract } from '@xpscapes/scape-core/scape/header'
import { compatibility, playerProfile, type Profile } from '@xpscapes/scape-core/scape/capabilities'
import { readDefinition } from '@xpscapes/scape-core/scape/forms'
import { MissingCapabilityError, type CapabilityDomain, type FallbackPolicy } from '@xpscapes/scape-core/scape/plugins'
import type { CompileOptions, FallbackLookup } from '@xpscapes/scape-core/lisp/compile'
import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import { isList, isText, LispError, parse, type Ast } from '@xpscapes/scape-core/lisp/parse'

import type { ContentSource, Snapshot } from '@xpscapes/scape-core/scape/source'
import { mediaKind, type Media, type MediaKind } from '@xpscapes/scape-core/scape/media'

export { MissingCapabilityError }

const WRITE_AFTER_MS = 60

export class LiveEnv {
  private readonly texts = new Map<string, string>()
  private readonly playback = new Map<string, string>()
  private readonly forms = new Map<string, Ast>()
  /** The file entries: the address of each image, 3D model and sound file of the Scape, by name. */
  private readonly files = new Map<string, Media>()
  /** The faults of the entries, by name: a form that does not read, or a value that does not compute. */
  readonly faults = new Map<string, string>()
  /** The entries whose text does not read. */
  private readonly broken = new Set<string>()
  private readonly listeners = new Set<(name: string) => void>()
  private readonly fastListeners = new Set<(name: string, text: string) => void>()
  private readonly writes = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly lastSavedAt = new Map<string, number>()
  private readonly linkListeners = new Set<(up: boolean) => void>()
  private unsubscribe?: () => void

  revision = 0
  private trial?: { name: string; form: Ast }
  readonly title: string
  private readonly source: ContentSource
  readonly addresses: string[]
  readonly version: Contract
  readonly unsupported: readonly string[]
  readonly optionalUnsupported: ReadonlySet<string>
  readonly profile?: Profile

  private constructor(
    title: string,
    source: ContentSource,
    addresses: string[],
    version: Contract,
    unsupported: readonly string[],
    profile?: Profile,
  ) {
    this.title = title
    this.source = source
    this.addresses = addresses
    this.version = version
    this.unsupported = unsupported
    this.optionalUnsupported = new Set(unsupported)
    if (profile !== undefined) this.profile = profile
  }

  /** Returns the matching optional unsupported capability ID for `domain`/`name`, if any. */
  unsupportedFor(domain: CapabilityDomain, name: string): string | undefined {
    const v1 = `${domain}/${name}@1`
    if (this.optionalUnsupported.has(v1)) return v1
    const prefix = `${domain}/${name}@`
    return this.unsupported.find((cap) => cap.startsWith(prefix))
  }

  /** Builds `CompileOptions` wired with this environment's optional unsupported capabilities. */
  compileOptions(
    options: {
      missing?: CompileOptions['missing']
      fallbacks?: FallbackLookup | ReadonlyMap<string, FallbackPolicy>
    } = {},
  ): CompileOptions {
    return {
      ...options,
      optionalUnsupported: this.optionalUnsupported,
    }
  }
  get viewer(): boolean {
    return this.source.mode === 'viewer'
  }

  /** Only playback sees an audition. Editors keep their source while the player compares the two versions. */
  audition(edit?: { name: string; after: string }): void {
    if (!edit && !this.trial) return
    this.revision++
    const previous = this.trial?.name
    this.trial = edit ? { name: edit.name, form: parse(edit.after) } : undefined
    if (previous && previous !== edit?.name) for (const listener of this.listeners) listener(previous)
    if (edit) for (const listener of this.listeners) listener(edit.name)
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.texts)
  }

  async keep(change: { name: string; before: string; after: string }, expected: Record<string, string>): Promise<void> {
    const { name, before, after } = change
    if (this.texts.get(name) !== before || this.writes.has(name))
      throw new Error('The source changed or is still saving. Try again.')
    await this.source.keep(change, expected)
    if (this.texts.get(name) === before) this.apply(name, after)
  }

  static async connect(source: ContentSource, provided?: ReadonlySet<string>, profile?: Profile): Promise<LiveEnv> {
    const effectiveProfile = provided === undefined ? (profile ?? 'full') : profile
    const capabilities = provided ?? playerProfile(effectiveProfile ?? 'full')
    const snapshot = await source.all()
    const version = contract(snapshot)
    const { missing, optional } = compatibility(version, capabilities)
    if (missing.length) throw new MissingCapabilityError(missing, effectiveProfile)
    const env = new LiveEnv(snapshot.title, source, snapshot.addresses ?? [], version, optional, effectiveProfile)
    if (typeof document !== 'undefined') document.title = snapshot.title + ' · ' + document.title
    env.sync(snapshot)
    env.unsubscribe = source.events({
      snapshot: (all) => env.sync(all),
      change: (change) => {
        if (change.session !== undefined) env.applySession(change.name, change.session)
        else if (change.media !== undefined) env.applyMedia(change.name, change.media)
        else if (!env.writes.has(change.name)) env.apply(change.name, change.text ?? null)
      },
      link: (up) => env.tellLink(up),
    })
    return env
  }

  close(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    for (const [name, timer] of this.writes) {
      clearTimeout(timer)
      this.save(name)
    }
  }

  private sync(all: Snapshot): void {
    if (all.title !== this.title || JSON.stringify(contract(all)) !== JSON.stringify(this.version)) {
      this.fault('scape.pal', 'The Scape header changed. Open the player again.')
      return
    }
    for (const name of new Set([...this.texts.keys(), ...Object.keys(all.texts)])) {
      if (!this.writes.has(name)) this.apply(name, Object.hasOwn(all.texts, name) ? all.texts[name]! : null)
    }
    for (const name of new Set([...this.playback.keys(), ...Object.keys(all.session ?? {})]))
      this.applySession(name, all.session?.[name] ?? null)
    for (const name of new Set([...this.files.keys(), ...Object.keys(all.media)]))
      this.applyMedia(name, Object.hasOwn(all.media, name) ? all.media[name]! : null)
  }

  private tellLink(up: boolean): void {
    for (const listener of this.linkListeners) listener(up)
  }

  /** `listener` gets `false` when the link to the server drops, and `true` when it is back. */
  onLink(listener: (up: boolean) => void): void {
    this.linkListeners.add(listener)
  }

  private applySession(name: string, value: string | null): void {
    if ((this.playback.get(name) ?? null) === value) return
    if (value === null) this.playback.delete(name)
    else this.playback.set(name, value)
    this.revision++
    for (const listener of this.listeners) listener(name)
  }

  /** Playback can change three words. The editor always reads and saves the authored text. */
  playWord(name: 'scene' | 'look/change' | 'look/palette', value: string): void {
    // Flush an earlier slider edit before sharing the next playback value.
    if (this.writes.has(name)) {
      clearTimeout(this.writes.get(name))
      this.save(name)
    }
    this.applySession(name, value)
    void this.source.set(name, value, 'session').catch((error) => this.fault(name, error))
  }

  endJourney(): void {
    for (const name of this.playback.keys()) {
      this.applySession(name, null)
      void this.source.set(name, '', 'session').catch((error) => this.fault(name, error))
    }
  }

  private apply(name: string, text: string | null): void {
    this.applySession(name, null)
    if (text === null) {
      if (!this.texts.delete(name)) return
      this.forms.delete(name)
      this.faults.delete(name)
      this.broken.delete(name)
    } else {
      if (this.texts.get(name) === text) return
      this.texts.set(name, text)
      try {
        const form = parse(text)
        if (name.startsWith('words/')) readDefinition(name, form)
        this.forms.set(name, form)
        this.faults.delete(name)
        this.broken.delete(name)
      } catch (error) {
        // The last good form stays in use while the text has a fault.
        this.faults.set(name, error instanceof Error ? error.message : String(error))
        this.broken.add(name)
      }
    }
    this.revision++
    for (const listener of this.listeners) listener(name)
  }

  private applyMedia(name: string, file: Media | null): void {
    const old = this.files.get(name)
    if (!file) {
      if (!this.files.delete(name)) return
    } else {
      if (file.kind !== mediaKind(file.mime)) throw new Error('Wrong media type for ' + name)
      if (old?.url === file.url && old.mime === file.mime) return
      this.files.set(name, file)
    }
    this.revision++
    for (const listener of this.listeners) listener(name)
  }

  media(name: string, kind: MediaKind): Media | undefined {
    const file = this.files.get(name)
    return file?.kind === kind ? file : undefined
  }

  readonly image = (name: string) => this.media(name, 'image')?.url
  readonly model = (name: string) => this.media(name, 'model')?.url
  readonly video = (name: string) => this.media(name, 'video')?.url
  readonly sound = (name: string) => this.media(name, 'sound')?.url

  soundNames(): string[] {
    return this.fileNames().filter((name) => this.sound(name) !== undefined)
  }

  /** The names of the image, model and sound entries. */
  fileNames(): string[] {
    return [...this.files.keys()].toSorted()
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

  readonly form = (name: string): Ast | undefined =>
    this.trial?.name === name ? this.trial.form : (this.playback.get(name) ?? this.forms.get(name))

  /** A definition imported from another Scape must never replace an existing file. */
  async create(name: string, text: string) {
    if (this.texts.has(name) || this.writes.has(name)) throw new Error(name + ' already exists. Choose another name.')
    await this.source.create(name, text)
    if (!this.texts.has(name)) this.apply(name, text.trim())
  }

  /** `listener` gets fast transient entry writes (e.g. rapid MIDI CC sweeps) for `<1 ms` BroadcastChannel broadcast. */
  onFast(listener: (name: string, text: string) => void): () => void {
    this.fastListeners.add(listener)
    return () => this.fastListeners.delete(listener)
  }

  private save(name: string): void {
    this.writes.delete(name)
    this.lastSavedAt.set(name, Date.now())
    void this.source.set(name, this.texts.get(name) ?? '').catch((error) => this.fault(name, error))
  }

  /** The editor groups slider changes. A viewer only changes its memory session. */
  set(name: string, text: string): void {
    if (this.files.has(name)) return this.fault(name, 'A media file uses this name.')
    this.apply(name, text.trim())
    clearTimeout(this.writes.get(name))
    if (this.viewer) this.save(name)
    else
      this.writes.set(
        name,
        setTimeout(() => this.save(name), WRITE_AFTER_MS),
      )
  }

  /**
   * Low-latency write for rapid MIDI CC sweeps and live performance triggers:
   * updates local state and notifies `onFast` listeners immediately (`<1 ms` over BroadcastChannel),
   * while leading+trailing throttling disk `PUT /live/entry/<name>` so continuous sweeps never starve saves.
   */
  setFast(name: string, text: string, throttleMs = 180): void {
    if (this.files.has(name)) return this.fault(name, 'A media file uses this name.')
    const trimmed = text.trim()
    this.apply(name, trimmed)
    for (const listener of this.fastListeners) listener(name, trimmed)
    if (this.viewer) {
      this.save(name)
      return
    }
    if (this.writes.has(name)) return
    const waitMs = Math.max(0, throttleMs)
    const elapsed = Date.now() - (this.lastSavedAt.get(name) ?? 0)
    if (waitMs === 0 || elapsed >= waitMs) {
      this.save(name)
    } else {
      this.writes.set(
        name,
        setTimeout(() => this.save(name), waitMs - elapsed),
      )
    }
  }

  /**
   * Applies an incoming fast-path `{ type: 'entry' }` update in-memory only (zero disk or network writes).
   * Used by output windows receiving `<1 ms` BroadcastChannel updates from the control window.
   */
  applyTransient(name: string, text: string): void {
    if (this.files.has(name)) return
    this.apply(name, text.trim())
  }

  remove(name: string): void {
    clearTimeout(this.writes.get(name))
    this.writes.delete(name)
    this.apply(name, null)
    void this.source.remove(name).catch((error) => this.fault(name, error))
  }

  /** True when the entry is one number, and not a form that computes one. A slider can then own it. */
  isPlain(name: string): boolean {
    return typeof this.forms.get(name) === 'number'
  }

  /** The value of a number entry now. A fault gives `fallback` and goes in `faults`. */
  number(name: string, signals: Scope['signals'], fallback = 0): number {
    const form = this.form(name)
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
    const form = this.form(name)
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
