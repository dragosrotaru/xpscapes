import { button, el } from './ui.ts'

export const WORKSPACE_LAYOUT_STORAGE_KEY = 'xpscapes.studio.layout.v1'

export type WorkspacePanelId = 'preview' | 'rig' | 'controls' | 'audio' | 'sequencer' | 'code' | 'lighting'
export type WorkspaceColumn = 'left' | 'right'

export type WorkspacePanelMeta = {
  readonly id: WorkspacePanelId
  readonly title: string
  readonly pillLabel: string
  readonly defaultColumn: WorkspaceColumn
  readonly defaultVisible: boolean
  readonly defaultCollapsed: boolean
}

export const DEFAULT_WORKSPACE_PANELS: readonly WorkspacePanelMeta[] = [
  {
    id: 'preview',
    title: 'Stage Preview',
    pillLabel: 'Preview',
    defaultColumn: 'right',
    defaultVisible: true,
    defaultCollapsed: false,
  },
  {
    id: 'rig',
    title: 'Rig Patchbay',
    pillLabel: 'Rig Patchbay',
    defaultColumn: 'right',
    defaultVisible: true,
    defaultCollapsed: false,
  },
  {
    id: 'controls',
    title: 'Controls',
    pillLabel: 'Controls',
    defaultColumn: 'left',
    defaultVisible: true,
    defaultCollapsed: false,
  },
  {
    id: 'audio',
    title: 'Audio Input',
    pillLabel: 'Audio Input',
    defaultColumn: 'left',
    defaultVisible: true,
    defaultCollapsed: false,
  },
  {
    id: 'sequencer',
    title: 'Sequencer',
    pillLabel: 'Sequencer',
    defaultColumn: 'left',
    defaultVisible: true,
    defaultCollapsed: true,
  },
  {
    id: 'code',
    title: 'Scenes & Code',
    pillLabel: 'Code',
    defaultColumn: 'left',
    defaultVisible: true,
    defaultCollapsed: true,
  },
  {
    id: 'lighting',
    title: 'Lighting',
    pillLabel: 'Lighting',
    defaultColumn: 'right',
    defaultVisible: true,
    defaultCollapsed: true,
  },
] as const

const PANEL_META_BY_ID = new Map<WorkspacePanelId, WorkspacePanelMeta>(
  DEFAULT_WORKSPACE_PANELS.map((meta) => [meta.id, meta]),
)

export type WorkspacePanelState = {
  readonly id: WorkspacePanelId
  readonly column: WorkspaceColumn
  readonly visible: boolean
  readonly collapsed: boolean
}

export type WorkspaceLayoutState = {
  readonly version: 1
  readonly panels: readonly WorkspacePanelState[]
}

export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null
  } catch {
    return null
  }
}

export function createDefaultLayoutState(): WorkspaceLayoutState {
  return {
    version: 1,
    panels: DEFAULT_WORKSPACE_PANELS.map((meta) => ({
      id: meta.id,
      column: meta.defaultColumn,
      visible: meta.defaultVisible,
      collapsed: meta.defaultCollapsed,
    })),
  }
}

function isPanelId(value: unknown): value is WorkspacePanelId {
  return typeof value === 'string' && PANEL_META_BY_ID.has(value as WorkspacePanelId)
}

function isColumn(value: unknown): value is WorkspaceColumn {
  return value === 'left' || value === 'right'
}

export function normalizeLayoutState(raw: unknown): WorkspaceLayoutState {
  const defaults = createDefaultLayoutState()
  if (!raw || typeof raw !== 'object') return defaults
  const candidate = raw as { version?: unknown; panels?: unknown }
  if (candidate.version !== 1 || !Array.isArray(candidate.panels)) return defaults

  const seen = new Set<WorkspacePanelId>()
  const panels: WorkspacePanelState[] = []

  for (const item of candidate.panels) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (!isPanelId(entry.id) || seen.has(entry.id)) continue
    seen.add(entry.id)
    const meta = PANEL_META_BY_ID.get(entry.id)!
    panels.push({
      id: entry.id,
      column: isColumn(entry.column) ? entry.column : meta.defaultColumn,
      visible: typeof entry.visible === 'boolean' ? entry.visible : meta.defaultVisible,
      collapsed: typeof entry.collapsed === 'boolean' ? entry.collapsed : meta.defaultCollapsed,
    })
  }

  for (const meta of DEFAULT_WORKSPACE_PANELS) {
    if (!seen.has(meta.id)) {
      panels.push({
        id: meta.id,
        column: meta.defaultColumn,
        visible: meta.defaultVisible,
        collapsed: meta.defaultCollapsed,
      })
    }
  }

  return { version: 1, panels }
}

export function loadWorkspaceLayout(storage: StorageLike | null = defaultStorage()): WorkspaceLayoutState {
  if (!storage) return createDefaultLayoutState()
  try {
    const raw = storage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY)
    if (!raw) return createDefaultLayoutState()
    return normalizeLayoutState(JSON.parse(raw))
  } catch {
    return createDefaultLayoutState()
  }
}

export function saveWorkspaceLayout(state: WorkspaceLayoutState, storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore quota or storage restriction errors.
  }
}

export function resetWorkspaceLayout(storage: StorageLike | null = defaultStorage()): WorkspaceLayoutState {
  const next = createDefaultLayoutState()
  if (storage) {
    try {
      if (typeof storage.removeItem === 'function') storage.removeItem(WORKSPACE_LAYOUT_STORAGE_KEY)
      else storage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage errors.
    }
  }
  return next
}

export function getPanelState(state: WorkspaceLayoutState, id: WorkspacePanelId): WorkspacePanelState {
  return (
    state.panels.find((p) => p.id === id) ?? {
      id,
      column: PANEL_META_BY_ID.get(id)?.defaultColumn ?? 'left',
      visible: true,
      collapsed: false,
    }
  )
}

export function setPanelVisible(
  state: WorkspaceLayoutState,
  id: WorkspacePanelId,
  visible: boolean,
): WorkspaceLayoutState {
  return {
    version: 1,
    panels: state.panels.map((p) => (p.id === id ? { ...p, visible, collapsed: visible ? false : p.collapsed } : p)),
  }
}

export function togglePanelVisible(state: WorkspaceLayoutState, id: WorkspacePanelId): WorkspaceLayoutState {
  const target = getPanelState(state, id)
  return setPanelVisible(state, id, !target.visible)
}

/** Switcher pill 1-click toggle: opens hidden or collapsed panels; hides open panels. */
export function togglePanelFromSwitcher(state: WorkspaceLayoutState, id: WorkspacePanelId): WorkspaceLayoutState {
  const target = getPanelState(state, id)
  const isOpen = target.visible && !target.collapsed
  return {
    version: 1,
    panels: state.panels.map((p) =>
      p.id === id ? { ...p, visible: !isOpen, collapsed: isOpen ? p.collapsed : false } : p,
    ),
  }
}

export function togglePanelCollapsed(state: WorkspaceLayoutState, id: WorkspacePanelId): WorkspaceLayoutState {
  return {
    version: 1,
    panels: state.panels.map((p) => (p.id === id ? { ...p, visible: true, collapsed: !p.collapsed } : p)),
  }
}

export function openWorkspacePanel(state: WorkspaceLayoutState, id: WorkspacePanelId): WorkspaceLayoutState {
  return {
    version: 1,
    panels: state.panels.map((p) => (p.id === id ? { ...p, visible: true, collapsed: false } : p)),
  }
}

/**
 * Moves a panel up or down relative to sibling panels in the same column.
 * When `eligibleIds` is supplied, swaps directly with the nearest eligible sibling in that column.
 */
export function movePanel(
  state: WorkspaceLayoutState,
  id: WorkspacePanelId,
  direction: 'up' | 'down',
  eligibleIds?: ReadonlySet<WorkspacePanelId>,
): WorkspaceLayoutState {
  const index = state.panels.findIndex((p) => p.id === id)
  if (index < 0) return state
  const target = state.panels[index]!
  const step = direction === 'up' ? -1 : 1
  let neighborIndex = -1
  for (let i = index + step; i >= 0 && i < state.panels.length; i += step) {
    const candidate = state.panels[i]!
    if (candidate.column !== target.column) continue
    if (eligibleIds && !eligibleIds.has(candidate.id)) continue
    neighborIndex = i
    break
  }
  if (neighborIndex < 0) return state

  const next = [...state.panels]
  next[index] = state.panels[neighborIndex]!
  next[neighborIndex] = target
  return { version: 1, panels: next }
}

export function swapPanelColumn(state: WorkspaceLayoutState, id: WorkspacePanelId): WorkspaceLayoutState {
  const index = state.panels.findIndex((p) => p.id === id)
  if (index < 0) return state
  const target = state.panels[index]!
  const nextColumn: WorkspaceColumn = target.column === 'left' ? 'right' : 'left'
  const updated: WorkspacePanelState = { ...target, column: nextColumn }
  const remaining = state.panels.filter((p) => p.id !== id)
  return { version: 1, panels: [...remaining, updated] }
}

export function panelsInColumn(
  state: WorkspaceLayoutState,
  column: WorkspaceColumn,
  eligibleIds?: ReadonlySet<WorkspacePanelId>,
): WorkspacePanelState[] {
  return state.panels.filter((p) => p.column === column && p.visible && (!eligibleIds || eligibleIds.has(p.id)))
}

export type WorkspacePanelMount = {
  readonly id: WorkspacePanelId
  readonly content: HTMLElement
  readonly headerExtra?: HTMLElement
  readonly canHide?: () => boolean
}

export type WorkspaceLayoutOptions = {
  readonly panels: readonly WorkspacePanelMount[]
  readonly storage?: StorageLike | null
}

export type WorkspaceLayoutController = {
  readonly switcherNode: HTMLElement
  readonly gridNode: HTMLElement
  getState: () => WorkspaceLayoutState
  setAvailability: (available: Partial<Record<WorkspacePanelId, boolean>>) => void
  openPanel: (id: WorkspacePanelId) => void
  hidePanel: (id: WorkspacePanelId) => void
  toggleCollapsed: (id: WorkspacePanelId) => void
  reset: () => void
  isPanelOpen: (id: WorkspacePanelId) => boolean
}

type MountedPane = {
  readonly id: WorkspacePanelId
  readonly meta: WorkspacePanelMeta
  readonly pane: HTMLElement
  readonly body: HTMLElement
  readonly collapseBtn: HTMLButtonElement
  readonly moveUpBtn: HTMLButtonElement
  readonly moveDownBtn: HTMLButtonElement
  readonly swapBtn: HTMLButtonElement
  readonly closeBtn: HTMLButtonElement
  readonly pillBtn: HTMLButtonElement
  readonly canHide?: () => boolean
}

function syncChildrenOrder(parent: HTMLElement, desired: readonly HTMLElement[]): void {
  let matches = parent.children.length === desired.length
  if (matches) {
    for (let i = 0; i < desired.length; i++) {
      if (parent.children[i] !== desired[i]) {
        matches = false
        break
      }
    }
  }
  if (matches) return
  // Remove extraneous children first, then insert in desired order without unnecessarily detaching matching nodes.
  const desiredSet = new Set<Element>(desired)
  for (const child of Array.from(parent.children)) {
    if (!desiredSet.has(child)) child.remove()
  }
  desired.forEach((node, index) => {
    const currentAtIndex = parent.children[index]
    if (currentAtIndex !== node) {
      parent.insertBefore(node, currentAtIndex ?? null)
    }
  })
}

export function createWorkspaceLayout(options: WorkspaceLayoutOptions): WorkspaceLayoutController {
  const storage = options.storage === undefined ? defaultStorage() : options.storage
  let state = loadWorkspaceLayout(storage)

  const mounted = new Map<WorkspacePanelId, MountedPane>()
  const availability = new Map<WorkspacePanelId, boolean>()

  const pillsContainer = el('div', 'workspace-pills')
  const resetBtn = button('Reset layout', 'workspace-reset', 'Restore default panel layout and visibility', () => {
    reset()
  })
  const switcherNode = el('nav', 'workspace-bar', el('span', 'workspace-bar-label', 'Panels'), pillsContainer, resetBtn)
  switcherNode.setAttribute('aria-label', 'Workspace panels')

  const leftCol = el('div', 'workspace-col')
  leftCol.dataset.column = 'left'
  const rightCol = el('div', 'workspace-col')
  rightCol.dataset.column = 'right'
  const emptyState = el(
    'div',
    'workspace-empty hidden',
    el('p', 'workspace-empty-text', 'All panels are hidden. Select any panel above to open it.'),
    button('Restore default layout', 'btn-secondary', 'Restore default workspace layout', () => reset()),
  )
  const gridNode = el('main', 'workspace-grid', leftCol, rightCol, emptyState)

  function activeVisibleSet(): Set<WorkspacePanelId> {
    const set = new Set<WorkspacePanelId>()
    for (const p of state.panels) {
      if (p.visible && mounted.has(p.id) && availability.get(p.id) !== false) set.add(p.id)
    }
    return set
  }

  function updateState(next: WorkspaceLayoutState, persist = true): void {
    state = next
    if (persist) saveWorkspaceLayout(state, storage)
    render()
  }

  function render(): void {
    const eligible = activeVisibleSet()
    const leftPanels = panelsInColumn(state, 'left', eligible)
    const rightPanels = panelsInColumn(state, 'right', eligible)

    for (const [id, item] of mounted) {
      const available = availability.get(id) !== false
      const panelState = getPanelState(state, id)
      const isOpen = panelState.visible && !panelState.collapsed
      const isCollapsed = panelState.visible && panelState.collapsed

      item.pillBtn.classList.toggle('hidden', !available)
      item.pillBtn.classList.toggle('is-open', isOpen)
      item.pillBtn.classList.toggle('is-collapsed', isCollapsed)
      item.pillBtn.setAttribute('aria-pressed', String(isOpen))
      item.pillBtn.title = isOpen
        ? `Hide ${item.meta.title}`
        : isCollapsed
          ? `Expand ${item.meta.title}`
          : `Show ${item.meta.title}`

      item.pane.classList.toggle('is-collapsed', panelState.collapsed)
      item.body.classList.toggle('hidden', panelState.collapsed)
      item.collapseBtn.textContent = panelState.collapsed ? '▸' : '▾'
      item.collapseBtn.setAttribute('aria-expanded', String(!panelState.collapsed))
      item.collapseBtn.title = panelState.collapsed ? `Expand ${item.meta.title}` : `Collapse ${item.meta.title}`

      const siblings = panelState.column === 'left' ? leftPanels : rightPanels
      const pos = siblings.findIndex((p) => p.id === id)
      item.moveUpBtn.disabled = pos <= 0
      item.moveDownBtn.disabled = pos < 0 || pos >= siblings.length - 1
      item.swapBtn.title = panelState.column === 'left' ? 'Move to right column' : 'Move to left column'
      item.closeBtn.disabled = item.canHide ? !item.canHide() : false
    }

    const leftNodes = leftPanels.map((p) => mounted.get(p.id)!.pane)
    const rightNodes = rightPanels.map((p) => mounted.get(p.id)!.pane)
    syncChildrenOrder(leftCol, leftNodes)
    syncChildrenOrder(rightCol, rightNodes)

    const hasLeft = leftNodes.length > 0
    const hasRight = rightNodes.length > 0
    leftCol.classList.toggle('hidden', !hasLeft)
    rightCol.classList.toggle('hidden', !hasRight)
    gridNode.classList.toggle('solo', hasLeft !== hasRight)
    emptyState.classList.toggle('hidden', hasLeft || hasRight)
  }

  for (const mount of options.panels) {
    const meta = PANEL_META_BY_ID.get(mount.id)
    if (!meta) continue
    availability.set(mount.id, true)

    const collapseBtn = button('▾', 'workspace-icon-btn workspace-chevron', `Collapse ${meta.title}`, () => {
      updateState(togglePanelCollapsed(state, mount.id))
    })
    collapseBtn.setAttribute('aria-label', `Toggle ${meta.title}`)

    const titleEl = el('h2', 'workspace-pane-title', meta.title)
    const titleTrigger = el('div', 'workspace-pane-lead', collapseBtn, titleEl)
    titleEl.addEventListener('click', () => {
      updateState(togglePanelCollapsed(state, mount.id))
    })

    const moveUpBtn = button('↑', 'workspace-icon-btn', 'Move panel up', () => {
      updateState(movePanel(state, mount.id, 'up', activeVisibleSet()))
    })
    moveUpBtn.setAttribute('aria-label', `Move ${meta.title} up`)

    const moveDownBtn = button('↓', 'workspace-icon-btn', 'Move panel down', () => {
      updateState(movePanel(state, mount.id, 'down', activeVisibleSet()))
    })
    moveDownBtn.setAttribute('aria-label', `Move ${meta.title} down`)

    const swapBtn = button('⇄', 'workspace-icon-btn', 'Move panel to other column', () => {
      updateState(swapPanelColumn(state, mount.id))
    })
    swapBtn.setAttribute('aria-label', `Move ${meta.title} to other column`)

    const closeBtn = button('×', 'workspace-icon-btn workspace-close-btn', `Hide ${meta.title}`, () => {
      if (mount.canHide && !mount.canHide()) return
      updateState(setPanelVisible(state, mount.id, false))
    })
    closeBtn.setAttribute('aria-label', `Hide ${meta.title}`)

    const actions = el('div', 'workspace-pane-actions', moveUpBtn, moveDownBtn, swapBtn, closeBtn)
    const headChildren: Array<Node | string> = [titleTrigger]
    if (mount.headerExtra) headChildren.push(mount.headerExtra)
    headChildren.push(actions)
    const head = el('header', 'workspace-pane-head', ...headChildren)

    const body = el('div', 'workspace-pane-body', mount.content)
    const pane = el('section', 'workspace-pane', head, body)
    pane.dataset.panelId = mount.id

    const pillBtn = button(meta.pillLabel, 'workspace-pill', `Toggle ${meta.title}`, () => {
      const current = getPanelState(state, mount.id)
      const currentlyOpen = current.visible && !current.collapsed
      if (currentlyOpen && mount.canHide && !mount.canHide()) return
      updateState(togglePanelFromSwitcher(state, mount.id))
    })
    pillBtn.dataset.panelPill = mount.id
    pillsContainer.append(pillBtn)

    mounted.set(mount.id, {
      id: mount.id,
      meta,
      pane,
      body,
      collapseBtn,
      moveUpBtn,
      moveDownBtn,
      swapBtn,
      closeBtn,
      pillBtn,
      ...(mount.canHide ? { canHide: mount.canHide } : {}),
    })
  }

  function reset(): void {
    state = resetWorkspaceLayout(storage)
    render()
  }

  render()

  return {
    switcherNode,
    gridNode,
    getState: () => state,
    setAvailability(next) {
      let changed = false
      for (const [key, value] of Object.entries(next) as Array<[WorkspacePanelId, boolean | undefined]>) {
        if (value === undefined) continue
        if (availability.get(key) !== value) {
          availability.set(key, value)
          changed = true
        }
      }
      if (changed) render()
    },
    openPanel(id) {
      updateState(openWorkspacePanel(state, id))
    },
    hidePanel(id) {
      const item = mounted.get(id)
      if (item?.canHide && !item.canHide()) return
      updateState(setPanelVisible(state, id, false))
    },
    toggleCollapsed(id) {
      updateState(togglePanelCollapsed(state, id))
    },
    reset,
    isPanelOpen(id) {
      const p = getPanelState(state, id)
      return p.visible && !p.collapsed && availability.get(id) !== false
    },
  }
}
