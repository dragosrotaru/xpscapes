import { GEMINI_HELIUM_MODEL } from '@xpscapes/scape-core/ai/helium'
import { THINKING_LEVELS, recommendedThinkingLevel, type ThinkingLevel } from '@xpscapes/scape-core/ai/prompt'
import {
  DIRECTOR_QUICK_PROMPTS,
  DirectorSession,
  formatQaSuccessBadge,
  summarizeAppliedEdits,
  type DirectorBackend,
  type DirectorMode,
  type DirectorTurnResult,
} from '../../director/index.ts'
import type { LiveEnv } from '../live/env.ts'
import { button, el } from './ui.ts'

export type DirectorDialogOptions = {
  env: LiveEnv
}

export type DirectorDialogHandle = {
  readonly node: HTMLDialogElement
  open(): void
  close(): void
  isOpen(): boolean
  dispose(): void
}

type BadgeTone = 'idle' | 'busy' | 'ok' | 'blocked' | 'warn'

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function shortId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 12)}…` : id
}

export function createDirectorDialog(options: DirectorDialogOptions): DirectorDialogHandle {
  const { env } = options
  const session = new DirectorSession(env)

  let mode: DirectorMode = env.viewer ? 'manual' : 'gemini-helium'
  // Strictly in-memory only — NEVER persisted to localStorage, sessionStorage, or disk.
  let apiKey = ''
  let thinkingLevel: ThinkingLevel = recommendedThinkingLevel('live-direct')
  let localPort = '11434'
  let localModel = 'qwen2.5-coder:14b'
  let controller: AbortController | null = null

  const dialog = el('dialog', 'export-dialog director-dialog')
  dialog.setAttribute('aria-label', 'Live AI Scape Director')

  const closeIcon = button('✕', 'export-close', 'Close Live AI Director', () => {
    if (controller) controller.abort()
    else closeDialog()
  })
  closeIcon.setAttribute('aria-label', 'Close Live AI Director')

  const heading = el('div', 'export-head', el('h2', 'export-title', 'Live AI Director'), closeIcon)
  const viewerNote = el('p', 'export-note hidden')

  // Backend selector pills
  const heliumButton = button(
    `Gemini Helium (${GEMINI_HELIUM_MODEL})`,
    'export-option',
    'Direct live with Google Gemini Helium Interactions API (BYOK, sub-second minimal thinking)',
    () => {
      if (controller) return
      mode = 'gemini-helium'
      paint()
    },
  )
  const localButton = button(
    'Local AI (127.0.0.1)',
    'export-option',
    'Direct live with a local OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp)',
    () => {
      if (controller) return
      mode = 'local-openai'
      paint()
    },
  )
  const manualButton = button(
    'Copy / Paste JSON',
    'export-option',
    'Copy nonce-fenced prompt to any AI tool and paste the JSON edit batch back offline',
    () => {
      if (controller) return
      mode = 'manual'
      paint()
    },
  )
  const backendRow = el(
    'div',
    'export-row',
    el('span', 'export-label', 'Backend'),
    el('div', 'export-pills', heliumButton, localButton, manualButton),
  )

  // Gemini Helium BYOK settings
  const apiKeyInput = el('input', 'director-input')
  apiKeyInput.type = 'password'
  apiKeyInput.autocomplete = 'off'
  apiKeyInput.spellcheck = false
  apiKeyInput.placeholder = 'Gemini API key (AIza…)'
  apiKeyInput.setAttribute('aria-label', 'Gemini API key')
  apiKeyInput.addEventListener('input', () => {
    apiKey = apiKeyInput.value
  })
  const keyNote = el('div', 'director-hint', 'Kept in memory only — never saved to disk or sent to XP Scapes.')

  const thinkingSelect = el('select', 'director-select')
  thinkingSelect.setAttribute('aria-label', 'Gemini Helium thinking level')
  for (const level of THINKING_LEVELS) {
    const opt = el('option', '', level === 'minimal' ? 'minimal (sub-second live)' : level)
    opt.value = level
    thinkingSelect.append(opt)
  }
  thinkingSelect.value = thinkingLevel
  thinkingSelect.addEventListener('change', () => {
    thinkingLevel = thinkingSelect.value as ThinkingLevel
  })

  const sessionMeta = el('span', 'director-session-meta', 'Session: fresh')
  const resetSessionButton = button(
    'Reset session',
    'director-small-btn',
    'Clear previous_interaction_id to start a fresh multi-turn session',
    () => {
      if (controller) return
      session.resetSession()
      setBadge('idle', 'Session reset')
      setStatus('Cleared chained interaction ID. Next turn starts a fresh session.')
      paint()
    },
  )
  const sessionBar = el('div', 'director-session-bar', sessionMeta, resetSessionButton)

  const heliumSection = el(
    'div',
    'director-section',
    el('div', 'export-row', el('span', 'export-label', 'API key'), el('div', 'director-field', apiKeyInput, keyNote)),
    el('div', 'export-row', el('span', 'export-label', 'Thinking'), thinkingSelect),
    el('div', 'export-row', el('span', 'export-label', 'Session'), sessionBar),
  )

  // Local OpenAI loopback settings
  const localPortInput = el('input', 'director-input director-port')
  localPortInput.type = 'number'
  localPortInput.min = '1'
  localPortInput.max = '65535'
  localPortInput.value = localPort
  localPortInput.setAttribute('aria-label', 'Local AI port')
  localPortInput.addEventListener('input', () => {
    localPort = localPortInput.value
  })
  const localModelInput = el('input', 'director-input')
  localModelInput.type = 'text'
  localModelInput.value = localModel
  localModelInput.placeholder = 'Model name (e.g. qwen2.5-coder:14b)'
  localModelInput.setAttribute('aria-label', 'Local AI model name')
  localModelInput.addEventListener('input', () => {
    localModel = localModelInput.value
  })
  const localSection = el(
    'div',
    'director-section hidden',
    el(
      'div',
      'export-row',
      el('span', 'export-label', 'Loopback'),
      el('div', 'director-local-grid', el('span', 'director-prefix', '127.0.0.1:'), localPortInput, localModelInput),
    ),
  )

  // Direction input + quick suggestion chips
  const promptInput = el('textarea', 'director-textarea')
  promptInput.rows = 3
  promptInput.spellcheck = false
  promptInput.placeholder = 'Steer the live Scape while music plays (e.g. "Darker neon palette + faster hats")'
  promptInput.setAttribute('aria-label', 'Live direction prompt')
  promptInput.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !controller && mode !== 'manual') {
      event.preventDefault()
      void runTurn()
    }
  })

  const chipButtons = DIRECTOR_QUICK_PROMPTS.map((text) =>
    button(text, 'director-chip', 'Use this live direction suggestion', () => {
      if (controller) return
      promptInput.value = text
      promptInput.focus()
    }),
  )
  const chipsRow = el('div', 'director-chips', ...chipButtons)
  const promptSection = el('div', 'director-section', el('div', 'export-label', 'Direction'), promptInput, chipsRow)

  // Manual Copy / Paste JSON section
  const manualPromptPreview = el('textarea', 'director-textarea director-manual-preview')
  manualPromptPreview.rows = 4
  manualPromptPreview.readOnly = true
  manualPromptPreview.spellcheck = false
  manualPromptPreview.setAttribute('aria-label', 'Generated nonce-fenced prompt preview')
  const manualPromptDetails = el(
    'details',
    'director-thought hidden',
    el('summary', '', 'Generated prompt (cached prefix + nonce-fenced snapshot)'),
    manualPromptPreview,
  )

  const copyPromptButton = button(
    'Copy Prompt',
    'director-small-btn',
    'Build and copy the cached Pal v2 system prefix + nonce-fenced Scape state',
    () => {
      void copyManualPrompt()
    },
  )
  const manualJsonInput = el('textarea', 'director-textarea director-json-input')
  manualJsonInput.rows = 5
  manualJsonInput.spellcheck = false
  manualJsonInput.placeholder = 'Paste {"summary": "...", "edits": [...]} JSON response from any AI tool…'
  manualJsonInput.setAttribute('aria-label', 'Pasted JSON edit batch')

  const manualSection = el(
    'div',
    'director-section hidden',
    el('div', 'director-manual-bar', el('span', 'export-label', 'Manual / MCP'), copyPromptButton),
    manualPromptDetails,
    manualJsonInput,
  )

  // Safety badge + status + optional thinking summary
  const badge = el('div', 'director-badge idle', 'Monitor + QA Ready')
  const statusText = el('div', 'export-status')
  statusText.setAttribute('role', 'status')
  statusText.setAttribute('aria-live', 'polite')

  const thoughtText = el('pre', 'director-thought-body')
  const thoughtBox = el('details', 'director-thought hidden', el('summary', '', 'Thinking summary'), thoughtText)
  const statusBox = el('div', 'director-status-box', badge, statusText, thoughtBox)

  // Turn log
  const turnLogList = el('div', 'director-log-list')
  const turnLogBox = el('div', 'director-log hidden', el('div', 'export-label', 'Turn log'), turnLogList)

  // Actions
  const undoButton = button(
    'Undo Last Turn',
    'director-undo',
    'Restore exact prior .pal entries and session words from the previous Director turn',
    () => {
      if (controller || !session.canUndo) return
      const restored = session.undoLastTurn()
      if (!restored) return
      setBadge('ok', `Undid turn #${restored.turnNumber}`)
      setStatus(`Restored ${Object.keys(restored.previousTexts).length} entry state(s) and session overrides.`)
      paint()
    },
  )
  const cancelButton = button('Close', 'export-cancel', 'Cancel active request or close dialog', () => {
    if (controller) controller.abort()
    else closeDialog()
  })
  const runButton = button('Direct Live', 'export-run on', 'Stream vetted live edits into the playing Scape', () => {
    void runTurn()
  })
  const actions = el(
    'div',
    'export-actions director-actions',
    undoButton,
    el('div', 'director-actions-right', cancelButton, runButton),
  )

  dialog.append(
    heading,
    viewerNote,
    backendRow,
    heliumSection,
    localSection,
    promptSection,
    manualSection,
    statusBox,
    turnLogBox,
    actions,
  )

  function setBadge(tone: BadgeTone, label: string): void {
    badge.className = `director-badge ${tone}`
    badge.textContent = label
  }

  function setStatus(message: string, warn = false): void {
    statusText.textContent = message
    statusText.classList.toggle('warn', warn)
  }

  function setThinkingSummary(summary?: string): void {
    if (summary && summary.trim().length > 0) {
      thoughtText.textContent = summary.trim()
      thoughtBox.classList.remove('hidden')
    } else {
      thoughtText.textContent = ''
      thoughtBox.classList.add('hidden')
    }
  }

  function paintTurnLog(): void {
    const entries = session.turns
    turnLogBox.classList.toggle('hidden', entries.length === 0)
    if (entries.length === 0) {
      turnLogList.replaceChildren()
      return
    }
    turnLogList.replaceChildren(
      ...entries.slice(0, 6).map((item) => {
        const tag = el('span', `director-log-tag ${item.status}`, item.status === 'qa-failed' ? 'QA' : item.status)
        const files = item.edits.length > 0 ? summarizeAppliedEdits(item.edits).join(', ') : ''
        const detail = item.summary ?? item.error ?? item.direction
        const line = el(
          'div',
          'director-log-item',
          el('span', 'director-log-head', `#${item.turnNumber}`, tag, el('span', 'director-log-text', detail)),
          ...(files ? [el('div', 'director-log-files', files)] : []),
        )
        return line
      }),
    )
  }

  function paint(): void {
    const running = controller !== null
    heliumButton.disabled = running
    localButton.disabled = running
    manualButton.disabled = running
    heliumButton.classList.toggle('on', mode === 'gemini-helium')
    localButton.classList.toggle('on', mode === 'local-openai')
    manualButton.classList.toggle('on', mode === 'manual')

    heliumSection.classList.toggle('hidden', mode !== 'gemini-helium')
    localSection.classList.toggle('hidden', mode !== 'local-openai')
    manualSection.classList.toggle('hidden', mode !== 'manual')

    if (env.viewer && mode !== 'manual') {
      viewerNote.textContent =
        'Standalone offline Viewer enforces strict CSP (no outbound network). Copy / Paste JSON works 100% offline.'
      viewerNote.classList.remove('hidden')
    } else {
      viewerNote.textContent = ''
      viewerNote.classList.add('hidden')
    }

    apiKeyInput.disabled = running
    thinkingSelect.disabled = running
    localPortInput.disabled = running
    localModelInput.disabled = running
    promptInput.disabled = running
    copyPromptButton.disabled = running
    manualJsonInput.disabled = running
    for (const chip of chipButtons) chip.disabled = running

    const activeId = session.interactionId
    sessionMeta.textContent = activeId ? `Session: active (${shortId(activeId)}) · cached prefix` : 'Session: fresh'
    resetSessionButton.disabled = running || !activeId

    undoButton.disabled = running || !session.canUndo
    undoButton.textContent = session.undoDepth > 1 ? `Undo Last Turn (${session.undoDepth})` : 'Undo Last Turn'

    runButton.disabled = running
    runButton.textContent = running ? 'Directing…' : mode === 'manual' ? 'Apply JSON' : 'Direct Live'
    cancelButton.textContent = running ? 'Cancel' : 'Close'

    paintTurnLog()
  }

  async function copyManualPrompt(): Promise<void> {
    const direction = promptInput.value.trim() || 'Refine the live Scape visuals and rhythm'
    try {
      const bundle = session.buildManualPrompt(direction)
      manualPromptPreview.value = bundle.combinedPrompt
      manualPromptDetails.classList.remove('hidden')
      let copied = false
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(bundle.combinedPrompt)
          copied = true
        } catch {
          copied = false
        }
      }
      if (copied) {
        setBadge('ok', `Prompt copied · nonce ${bundle.nonce.slice(0, 8)}`)
        setStatus('Copied cached Pal v2 prefix + nonce-fenced Scape state. Paste the AI JSON response below.')
      } else {
        manualPromptDetails.open = true
        manualPromptPreview.select()
        setBadge('idle', `Prompt ready · nonce ${bundle.nonce.slice(0, 8)}`)
        setStatus('Clipboard access unavailable — copy the generated prompt from the box above.')
      }
    } catch (error) {
      setBadge('warn', 'Prompt error')
      setStatus(error instanceof Error ? error.message : String(error), true)
    }
  }

  function buildBackend(): DirectorBackend | null {
    if (mode === 'gemini-helium') {
      const trimmedKey = apiKey.trim()
      if (!trimmedKey) {
        setBadge('warn', 'API key required')
        setStatus('Paste a Gemini API key (kept in memory only) or switch to Local AI / Copy-Paste mode.', true)
        apiKeyInput.focus()
        return null
      }
      return {
        kind: 'gemini-helium',
        apiKey: trimmedKey,
        model: GEMINI_HELIUM_MODEL,
        thinkingLevel,
        thinkingSummaries: 'auto',
      }
    }

    if (mode === 'local-openai') {
      const port = localPort.trim()
      const model = localModel.trim()
      if (!port || !model) {
        setBadge('warn', 'Local config incomplete')
        setStatus('Enter both the loopback port (e.g. 11434) and local model name.', true)
        return null
      }
      return {
        kind: 'local-openai',
        port,
        model,
      }
    }

    const rawJson = manualJsonInput.value.trim()
    if (!rawJson) {
      setBadge('warn', 'JSON required')
      setStatus('Paste a JSON edit batch ({"edits": [...]}) from your AI tool first.', true)
      manualJsonInput.focus()
      return null
    }
    return {
      kind: 'manual',
      rawJson,
    }
  }

  function presentResult(result: DirectorTurnResult): void {
    setThinkingSummary(result.thinkingSummary)

    if (result.applied) {
      const badgeLabel = result.qa ? formatQaSuccessBadge(result.qa) : 'Allowed · Applied'
      setBadge('ok', badgeLabel)
      const appliedNames = summarizeAppliedEdits(result.edits ?? []).join(', ')
      const headline = result.summary ? `${result.summary} — ` : ''
      setStatus(`${headline}Applied: ${appliedNames}`)
      if (mode === 'manual') manualJsonInput.value = ''
      return
    }

    if (result.blocked) {
      setBadge('blocked', 'Blocked by Action Monitor (halted)')
      setStatus(result.error ?? 'Blocked by Action Monitor (stop: true). Zero files written.', true)
      return
    }

    if (result.qaFailed) {
      setBadge('warn', 'Rejected by QA Sweep')
      setStatus(result.error ?? 'Preflight QA Sweep found errors. Zero files written.', true)
      return
    }

    if (result.parseFailed) {
      setBadge('warn', 'Invalid JSON')
      setStatus(result.error ?? 'Could not parse JSON edit batch.', true)
      return
    }

    setBadge('warn', 'Director Error')
    setStatus(result.error ?? 'Director turn did not apply.', true)
  }

  async function runTurn(): Promise<void> {
    if (controller) return
    const backend = buildBackend()
    if (!backend) return

    const direction = promptInput.value.trim()
    if (mode !== 'manual' && direction.length === 0) {
      setBadge('warn', 'Direction required')
      setStatus('Describe how you want to steer the live Scape, or click a quick suggestion chip.', true)
      promptInput.focus()
      return
    }

    const abort = new AbortController()
    controller = abort
    setBadge('busy', mode === 'manual' ? 'Verifying Monitor + QA…' : 'Directing live…')
    setStatus(
      mode === 'gemini-helium'
        ? `Calling ${GEMINI_HELIUM_MODEL} (thinking: ${thinkingLevel}) with cached Pal prefix…`
        : mode === 'local-openai'
          ? `Calling 127.0.0.1:${localPort} (${localModel})…`
          : 'Running Action Monitor and dual-target WGSL+GLSL QA Sweep…',
    )
    paint()

    try {
      const result = await session.direct(direction || 'Manual JSON edit', backend, {
        signal: abort.signal,
      })
      presentResult(result)
    } catch (error) {
      if (isAbortError(error)) {
        setBadge('idle', 'Cancelled')
        setStatus('Director turn cancelled.')
      } else {
        setBadge('warn', 'Director Error')
        setStatus(error instanceof Error ? error.message : String(error), true)
      }
    } finally {
      if (controller === abort) controller = null
      paint()
    }
  }

  function openDialog(): void {
    if (dialog.open) return
    paint()
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
    promptInput.focus()
  }

  function closeDialog(): void {
    if (!dialog.open) return
    if (typeof dialog.close === 'function') dialog.close()
    else dialog.removeAttribute('open')
  }

  dialog.addEventListener('cancel', (event) => {
    if (controller) {
      event.preventDefault()
      controller.abort()
    }
  })

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && !controller) closeDialog()
  })

  return {
    node: dialog,
    open: openDialog,
    close: closeDialog,
    isOpen: () => dialog.open,
    dispose() {
      controller?.abort()
      controller = null
      apiKey = ''
      apiKeyInput.value = ''
      closeDialog()
    },
  }
}
