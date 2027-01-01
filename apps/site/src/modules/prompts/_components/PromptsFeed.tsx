'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import Link from 'next/link'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { OFFICIAL_NODES, findOfficialNode } from '@/modules/explore/_domain/official-nodes'
import { sanitizeNodeOrigin, scapeHref } from '@/modules/explore/_domain/scape-route'
import { libraryHref } from '@/modules/library/_domain/library'
import {
  LOCAL_NOTEBOOK_STORAGE_KEY,
  MAX_LOCAL_NOTEBOOK_ITEMS,
  buildTryPromptHref,
  filterPrompts,
  parsePromptsQueryParams,
  parseStoredNotebook,
  validateLocalPromptDraft,
  type SitePromptItem,
} from '../_domain/prompts'
import { readPromptsChannel } from '../_services/prompts-api'
import styles from './PromptsFeed.module.css'

export function PromptsFeed() {
  const customInputId = useId()
  const searchInputId = useId()
  const titleInputId = useId()
  const textInputId = useId()
  const tagsInputId = useId()
  const skillsInputId = useId()
  const activeRef = useRef<AbortController | null>(null)

  const [selectedOrigin, setSelectedOrigin] = useState<string>(OFFICIAL_NODES[0]?.origin ?? '')
  const [connectedOrigin, setConnectedOrigin] = useState<string>('')
  const [customOpen, setCustomOpen] = useState(false)
  const [customAddress, setCustomAddress] = useState('')
  const [customError, setCustomError] = useState('')
  const [pendingConsentOrigin, setPendingConsentOrigin] = useState<string | null>(null)

  const [channelPrompts, setChannelPrompts] = useState<readonly SitePromptItem[]>([])
  const [localNotebook, setLocalNotebook] = useState<SitePromptItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()

  const [query, setQuery] = useState('')
  const [draftTitle, setDraftTitle] = useState('')
  const [draftText, setDraftText] = useState('')
  const [draftTags, setDraftTags] = useState('')
  const [draftSkills, setDraftSkills] = useState('')
  const [draftError, setDraftError] = useState('')

  useEffect(() => {
    try {
      setLocalNotebook(parseStoredNotebook(window.localStorage.getItem(LOCAL_NOTEBOOK_STORAGE_KEY)))
    } catch {
      setLocalNotebook([])
    }
  }, [])

  const saveNotebook = useCallback((next: SitePromptItem[]) => {
    setLocalNotebook(next)
    try {
      window.localStorage.setItem(LOCAL_NOTEBOOK_STORAGE_KEY, JSON.stringify(next.slice(0, MAX_LOCAL_NOTEBOOK_ITEMS)))
    } catch {
      // Ignore storage quota / private mode failures gracefully.
    }
  }, [])

  const connectChannel = useCallback(async (address: string) => {
    activeRef.current?.abort()
    const controller = new AbortController()
    activeRef.current = controller
    const timeout = setTimeout(() => controller.abort(), 15_000)

    setSelectedOrigin(address)
    setPendingConsentOrigin(null)
    setLoading(true)
    setError(undefined)

    try {
      const result = await readPromptsChannel(address, controller.signal)
      if (activeRef.current !== controller) return
      setConnectedOrigin(result.origin)
      setChannelPrompts(result.prompts)
    } catch (cause) {
      if (activeRef.current !== controller) return
      setChannelPrompts([])
      setError(
        controller.signal.aborted
          ? 'The Venue channel node took too long to respond.'
          : cause instanceof Error
            ? cause.message
            : 'Could not reach this Venue channel node.',
      )
    } finally {
      clearTimeout(timeout)
      if (activeRef.current === controller) {
        activeRef.current = null
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    const parsed = parsePromptsQueryParams(typeof window !== 'undefined' ? window.location.search : '')
    if (parsed.query) setQuery(parsed.query)

    if (parsed.node.status === 'invalid') {
      setError(parsed.node.message)
      setLoading(false)
      return
    }
    if (parsed.node.status === 'valid' && !parsed.node.isOfficial) {
      setSelectedOrigin(parsed.node.origin)
      setPendingConsentOrigin(parsed.node.origin)
      setLoading(false)
      return
    }
    if (parsed.node.status === 'valid' && parsed.node.isOfficial) {
      void connectChannel(parsed.node.origin)
      return
    }

    const controller = new AbortController()
    activeRef.current = controller
    let cancelled = false

    void (async () => {
      setLoading(true)
      setError(undefined)
      let lastErr = 'Could not reach the official XP Scapes nodes.'
      for (const node of OFFICIAL_NODES) {
        if (cancelled || activeRef.current !== controller) return
        setSelectedOrigin(node.origin)
        const attempt = new AbortController()
        const onAbort = () => attempt.abort()
        controller.signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => attempt.abort(), 10_000)
        try {
          const result = await readPromptsChannel(node.origin, attempt.signal)
          if (cancelled || activeRef.current !== controller) return
          setConnectedOrigin(result.origin)
          setChannelPrompts(result.prompts)
          setLoading(false)
          activeRef.current = null
          return
        } catch (cause) {
          lastErr = cause instanceof Error ? cause.message : lastErr
        } finally {
          clearTimeout(timer)
          controller.signal.removeEventListener('abort', onAbort)
        }
      }
      if (!cancelled && activeRef.current === controller) {
        activeRef.current = null
        setLoading(false)
        setError(lastErr)
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      if (activeRef.current === controller) activeRef.current = null
    }
  }, [connectChannel])

  function handleCustomSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setCustomError('')
    const parsed = sanitizeNodeOrigin(customAddress)
    if (parsed.status !== 'valid') {
      setCustomError(parsed.status === 'invalid' ? parsed.message : 'Enter a valid https:// node address.')
      return
    }
    setCustomOpen(false)
    void connectChannel(parsed.origin)
  }

  function handleSaveDraft(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setDraftError('')
    const res = validateLocalPromptDraft({
      title: draftTitle,
      text: draftText,
      tags: draftTags,
      skills: draftSkills,
    })
    if (!res.ok) {
      setDraftError(res.error)
      return
    }
    const next = [res.item, ...localNotebook].slice(0, MAX_LOCAL_NOTEBOOK_ITEMS)
    saveNotebook(next)
    setDraftTitle('')
    setDraftText('')
    setDraftTags('')
    setDraftSkills('')
  }

  function handleDeleteLocal(id: string) {
    saveNotebook(localNotebook.filter((item) => item.id !== id))
  }

  const filteredChannel = useMemo(() => filterPrompts(channelPrompts, { query }), [channelPrompts, query])
  const filteredLocal = useMemo(() => filterPrompts(localNotebook, { query }), [localNotebook, query])
  const activeOfficial = findOfficialNode(connectedOrigin || selectedOrigin)

  function renderPromptCard(item: SitePromptItem) {
    const tryHref = buildTryPromptHref({
      prompt: item.text,
      title: item.title,
      skills: [...item.skills, ...item.packages],
    })
    const scapePreviewUrl = item.attachment?.slug
      ? scapeHref({
          slug: item.attachment.slug,
          origin: connectedOrigin || selectedOrigin,
          releaseId: item.attachment.release,
        })
      : undefined

    return (
      <article key={item.id} className={styles.card}>
        <div className={styles.cardTop}>
          <div className={styles.badges}>
            <span className={styles.kindPill}>{item.source === 'local' ? 'Notebook' : 'Prompt'}</span>
            {item.channelTitle && <span className={styles.metaPill}>{item.channelTitle}</span>}
          </div>
          {item.source === 'local' && (
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => handleDeleteLocal(item.id)}
              aria-label={`Delete prompt ${item.title ?? ''}`}
            >
              Remove
            </button>
          )}
        </div>

        {item.title && (
          <h3 className={styles.cardTitle}>
            <bdi>{item.title}</bdi>
          </h3>
        )}

        <p className={styles.promptBody}>
          <bdi>{item.text}</bdi>
        </p>

        {(item.skills.length > 0 || item.packages.length > 0) && (
          <div className={styles.badges}>
            {[...item.skills, ...item.packages].map((ref) => (
              <Link
                key={ref}
                href={libraryHref({ query: ref, origin: connectedOrigin || selectedOrigin })}
                className={styles.skillLink}
              >
                {ref}
              </Link>
            ))}
          </div>
        )}

        {item.tags.length > 0 && (
          <div className={styles.badges}>
            {item.tags.map((tag) => (
              <span key={tag} className={styles.metaPill}>
                #{tag}
              </span>
            ))}
          </div>
        )}

        <div className={styles.cardFooter}>
          <span className={styles.authorMeta}>
            <bdi>{item.authorLabel}</bdi>
          </span>
          <div className={styles.badges}>
            {scapePreviewUrl && (
              <Link href={scapePreviewUrl} className={styles.secondaryBtn}>
                Preview Scape
              </Link>
            )}
            <Link href={tryHref} className={styles.primaryBtn}>
              Try
            </Link>
          </div>
        </div>
      </article>
    )
  }

  return (
    <div className={styles.shell}>
      <section className={styles.topBar} aria-label="Prompt channels and search">
        <div className={styles.pillGroup} role="group" aria-label="Select Venue channel node">
          <span className={styles.barLabel}>Channel</span>
          {OFFICIAL_NODES.map((node) => {
            const isSelected = (connectedOrigin || selectedOrigin) === node.origin
            return (
              <button
                key={node.origin}
                type="button"
                className={`${styles.pill} ${isSelected ? styles.pillActive : ''}`}
                aria-pressed={isSelected}
                onClick={() => {
                  setCustomOpen(false)
                  void connectChannel(node.origin)
                }}
              >
                <span
                  className={`${styles.statusDot} ${isSelected && !error ? styles.dotLive : ''}`}
                  aria-hidden="true"
                />
                <span>{node.name}</span>
              </button>
            )
          })}
          <button
            type="button"
            className={`${styles.pill} ${customOpen || (!activeOfficial && Boolean(connectedOrigin)) ? styles.pillActive : ''}`}
            aria-expanded={customOpen}
            onClick={() => {
              setCustomOpen((open) => !open)
              setCustomError('')
            }}
          >
            Custom channel
          </button>
        </div>

        <label htmlFor={searchInputId} className="sr-only">
          Search prompts
        </label>
        <input
          id={searchInputId}
          type="search"
          className={`${styles.textInput} ${styles.searchInput}`}
          value={query}
          maxLength={120}
          placeholder="Search prompts, tags, skills…"
          onChange={(event) => setQuery(event.target.value)}
        />
      </section>

      {customOpen && (
        <form className={styles.customForm} onSubmit={handleCustomSubmit}>
          <label htmlFor={customInputId} className={styles.barLabel}>
            Read prompts from another Venue channel node
          </label>
          <div className={styles.customRow}>
            <input
              id={customInputId}
              type="text"
              inputMode="url"
              className={styles.textInput}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={2048}
              value={customAddress}
              placeholder="https://venue.example.org or http://127.0.0.1:4192"
              onChange={(event) => {
                setCustomAddress(event.target.value)
                if (customError) setCustomError('')
              }}
            />
            <button type="submit" className={styles.primaryBtn}>
              Connect →
            </button>
            <button type="button" className={styles.secondaryBtn} onClick={() => setCustomOpen(false)}>
              Close
            </button>
          </div>
          {customError && (
            <p className={styles.errorText} role="alert">
              {customError}
            </p>
          )}
        </form>
      )}

      {pendingConsentOrigin && (
        <div className={styles.vaultNote} role="region" aria-label="Confirm custom channel node">
          <span>
            Connect directly to external Venue channel node <code>{pendingConsentOrigin}</code>? Your browser will share
            your IP address with that node.
          </span>
          <div className={styles.badges}>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => void connectChannel(pendingConsentOrigin)}
            >
              Connect to channel →
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => void connectChannel(OFFICIAL_NODES[0]!.origin)}
            >
              Use Official Venue
            </button>
          </div>
        </div>
      )}

      <div className={styles.vaultNote}>
        <span>
          <strong>Private by default:</strong> drafts saved here stay in this browser&rsquo;s local storage so anyone
          can test ideas with zero downloads. In <strong>XP Scapes App</strong>, your private and circle prompts are
          end-to-end encrypted in your Vault.
        </span>
        <Link href="/tools" className={styles.secondaryBtn}>
          Get XP Scapes App
        </Link>
      </div>

      {/* My Prompt Notebook (local browser draft composer) */}
      <section className={styles.composerCard} aria-label="My Prompt Notebook composer">
        <div className={styles.composerHead}>
          <div>
            <p className={styles.eyebrow}>My Prompt Notebook · This Browser</p>
            <h2 className={styles.sectionTitle}>Draft a prompt and try it from scratch.</h2>
          </div>
        </div>

        <form onSubmit={handleSaveDraft} className={styles.section}>
          <div className={styles.field}>
            <label htmlFor={titleInputId} className={styles.fieldLabel}>
              Title (optional)
            </label>
            <input
              id={titleInputId}
              type="text"
              className={styles.textInput}
              maxLength={120}
              value={draftTitle}
              placeholder="e.g. Nocturnal Rain Horizon"
              onChange={(event) => setDraftTitle(event.target.value)}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor={textInputId} className={styles.fieldLabel}>
              Prompt
            </label>
            <textarea
              id={textInputId}
              className={styles.textarea}
              maxLength={4000}
              value={draftText}
              placeholder="Describe the scene, sound, mood, or controls you want to build from scratch…"
              onChange={(event) => {
                setDraftText(event.target.value)
                if (draftError) setDraftError('')
              }}
            />
          </div>

          <div className={styles.fieldGrid}>
            <div className={styles.field}>
              <label htmlFor={tagsInputId} className={styles.fieldLabel}>
                Tags (comma-separated, optional)
              </label>
              <input
                id={tagsInputId}
                type="text"
                className={styles.textInput}
                maxLength={200}
                value={draftTags}
                placeholder="ambient, shader, synth"
                onChange={(event) => setDraftTags(event.target.value)}
              />
            </div>

            <div className={styles.field}>
              <label htmlFor={skillsInputId} className={styles.fieldLabel}>
                Referenced Skills / Packages (optional)
              </label>
              <input
                id={skillsInputId}
                type="text"
                className={styles.textInput}
                maxLength={320}
                value={draftSkills}
                placeholder="@xpscapes/digitakt-midi, acid-bassline"
                onChange={(event) => setDraftSkills(event.target.value)}
              />
            </div>
          </div>

          {draftError && (
            <p className={styles.errorText} role="alert">
              {draftError}
            </p>
          )}

          <div className={styles.composerActions}>
            <div className={styles.badges}>
              <button type="submit" className={styles.secondaryBtn}>
                Save to Notebook
              </button>
              {draftText.trim() && (
                <Link
                  href={buildTryPromptHref({
                    prompt: draftText,
                    title: draftTitle || undefined,
                    skills: draftSkills ? draftSkills.split(',') : undefined,
                  })}
                  className={styles.primaryBtn}
                >
                  Try now →
                </Link>
              )}
            </div>
            <span className={styles.authorMeta}>{localNotebook.length} saved in this browser</span>
          </div>
        </form>
      </section>

      {filteredLocal.length > 0 && (
        <section className={styles.section} aria-label="Saved local prompts">
          <div className={styles.sectionHead}>
            <div>
              <p className={styles.eyebrow}>My Prompt Notebook</p>
              <h2 className={styles.sectionTitle}>Saved in this browser ({filteredLocal.length})</h2>
            </div>
          </div>
          <div className={styles.grid}>{filteredLocal.map(renderPromptCard)}</div>
        </section>
      )}

      <section className={styles.section} aria-label="Venue Channel Prompts">
        <div className={styles.sectionHead}>
          <div>
            <p className={styles.eyebrow}>Venue Channels · Signed Prompts</p>
            <h2 className={styles.sectionTitle}>
              Prompts from {activeOfficial ? activeOfficial.name : connectedOrigin || 'Channel'}
            </h2>
            <p className={styles.sectionLead}>
              Click <strong>Try</strong> on any prompt to open a fresh Sandbox workspace and generate your own original
              Scape from scratch.
            </p>
          </div>
        </div>

        {loading && (
          <div className={styles.calmNote} role="status">
            Loading signed prompts from {activeOfficial ? activeOfficial.name : selectedOrigin || 'channel'}…
          </div>
        )}

        {error && (
          <div className={styles.calmNote} role="alert">
            {error}
          </div>
        )}

        {!loading && !error && !pendingConsentOrigin && filteredChannel.length === 0 && (
          <div className={styles.calmNote}>
            {channelPrompts.length === 0
              ? 'No signed prompts are published in this Venue channel yet. Draft one in your notebook above and click Try to build a fresh Scape in the Sandbox.'
              : 'No channel prompts match your search.'}
          </div>
        )}

        {!loading && filteredChannel.length > 0 && (
          <div className={styles.grid}>{filteredChannel.map(renderPromptCard)}</div>
        )}
      </section>
    </div>
  )
}
