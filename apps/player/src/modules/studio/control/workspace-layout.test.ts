import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WORKSPACE_PANELS,
  WORKSPACE_LAYOUT_STORAGE_KEY,
  createDefaultLayoutState,
  getPanelState,
  loadWorkspaceLayout,
  movePanel,
  normalizeLayoutState,
  openWorkspacePanel,
  panelsInColumn,
  resetWorkspaceLayout,
  saveWorkspaceLayout,
  setPanelVisible,
  swapPanelColumn,
  togglePanelCollapsed,
  togglePanelFromSwitcher,
  togglePanelVisible,
  type StorageLike,
  type WorkspacePanelId,
} from './workspace-layout.ts'

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
    removeItem: (key) => {
      data.delete(key)
    },
  }
}

describe('workspace-layout', () => {
  it('starts with Stage Preview, Rig Patchbay, Controls, and Audio Input open, and Sequencer, Code, Lighting collapsed', () => {
    const state = createDefaultLayoutState()
    expect(state.version).toBe(1)
    expect(state.panels).toHaveLength(DEFAULT_WORKSPACE_PANELS.length)

    for (const id of ['preview', 'rig', 'controls', 'audio'] as const) {
      expect(getPanelState(state, id)).toMatchObject({ visible: true, collapsed: false })
    }
    for (const id of ['sequencer', 'code', 'lighting'] as const) {
      expect(getPanelState(state, id)).toMatchObject({ visible: true, collapsed: true })
    }
  })

  it('shows, hides, collapses, and expands panels cleanly', () => {
    let state = createDefaultLayoutState()

    state = setPanelVisible(state, 'audio', false)
    expect(getPanelState(state, 'audio').visible).toBe(false)

    state = togglePanelVisible(state, 'audio')
    expect(getPanelState(state, 'audio')).toMatchObject({ visible: true, collapsed: false })

    state = togglePanelCollapsed(state, 'controls')
    expect(getPanelState(state, 'controls')).toMatchObject({ visible: true, collapsed: true })

    state = togglePanelCollapsed(state, 'controls')
    expect(getPanelState(state, 'controls')).toMatchObject({ visible: true, collapsed: false })

    // Switcher 1-click toggle: collapsed panel expands first, open panel hides, hidden panel opens.
    state = togglePanelFromSwitcher(state, 'code')
    expect(getPanelState(state, 'code')).toMatchObject({ visible: true, collapsed: false })

    state = togglePanelFromSwitcher(state, 'code')
    expect(getPanelState(state, 'code').visible).toBe(false)

    state = togglePanelFromSwitcher(state, 'code')
    expect(getPanelState(state, 'code')).toMatchObject({ visible: true, collapsed: false })

    state = setPanelVisible(state, 'lighting', false)
    state = openWorkspacePanel(state, 'lighting')
    expect(getPanelState(state, 'lighting')).toMatchObject({ visible: true, collapsed: false })
  })

  it('reorders panels within a column and swaps columns without losing panels', () => {
    let state = createDefaultLayoutState()
    expect(panelsInColumn(state, 'left').map((p) => p.id)).toEqual(['controls', 'audio', 'sequencer', 'code'])

    state = movePanel(state, 'audio', 'up')
    expect(panelsInColumn(state, 'left').map((p) => p.id)).toEqual(['audio', 'controls', 'sequencer', 'code'])

    // Moving the top panel up is a no-op.
    state = movePanel(state, 'audio', 'up')
    expect(panelsInColumn(state, 'left').map((p) => p.id)).toEqual(['audio', 'controls', 'sequencer', 'code'])

    state = movePanel(state, 'audio', 'down')
    expect(panelsInColumn(state, 'left').map((p) => p.id)).toEqual(['controls', 'audio', 'sequencer', 'code'])

    // Respects eligibleIds so hidden/unavailable siblings are skipped cleanly.
    const eligible = new Set<WorkspacePanelId>(['controls', 'code'])
    state = movePanel(state, 'code', 'up', eligible)
    expect(panelsInColumn(state, 'left', eligible).map((p) => p.id)).toEqual(['code', 'controls'])

    // Swapping column moves panel to the opposite column.
    state = swapPanelColumn(state, 'rig')
    expect(getPanelState(state, 'rig').column).toBe('left')
    expect(panelsInColumn(state, 'right').map((p) => p.id)).toEqual(['preview', 'lighting'])
    expect(panelsInColumn(state, 'left').map((p) => p.id)).toContain('rig')
  })

  it('persists layout state to storage, recovers from corrupted or partial payloads, and resets cleanly', () => {
    const store = memoryStorage()
    let state = createDefaultLayoutState()
    state = setPanelVisible(state, 'audio', false)
    state = togglePanelCollapsed(state, 'preview')
    state = swapPanelColumn(state, 'code')
    saveWorkspaceLayout(state, store)

    expect(store.data.has(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(true)
    const reloaded = loadWorkspaceLayout(store)
    expect(reloaded).toEqual(state)

    // Corrupted JSON falls back to defaults.
    const broken = memoryStorage({ [WORKSPACE_LAYOUT_STORAGE_KEY]: '{not-valid-json' })
    expect(loadWorkspaceLayout(broken)).toEqual(createDefaultLayoutState())

    // Partial/outdated saved state preserves valid entries and appends missing default panels.
    const partial = normalizeLayoutState({
      version: 1,
      panels: [
        { id: 'lighting', column: 'left', visible: true, collapsed: false },
        { id: 'unknown-id', column: 'left', visible: true, collapsed: false },
      ],
    })
    expect(partial.panels[0]).toEqual({ id: 'lighting', column: 'left', visible: true, collapsed: false })
    expect(partial.panels).toHaveLength(DEFAULT_WORKSPACE_PANELS.length)

    // Reset clears persisted key and returns default layout.
    const resetState = resetWorkspaceLayout(store)
    expect(resetState).toEqual(createDefaultLayoutState())
    expect(store.data.has(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(false)
  })
})
