/**
 * TouchDesigner-inspired Visual SVG Signal Patchbay UI (`_components/rig-patchbay.ts`).
 *
 * Strictly calm Apple / Wealthsimple Dark Obsidian aesthetic:
 * - Canvas `#0c0c10`, card `#14141a`, elevated `#1a1a22`, 1px hairlines `rgba(255,255,255,0.08)`
 * - Text `#f5f5f7` / `#9a9aa6`
 * - Zero off-brand blue buttons: off-white primary pills (`#f5f5f7` / `#0c0c10`), hairline glass secondary pills
 * - Acid green (`#c1ff00`) used strictly for real live `SignalBus` level meters and active cable stroke luminance
 */

import type { SignalOpId } from '@xpscapes/plugins/signals'
import {
  RIG_CHOP_PRESETS,
  RIG_SOURCE_GROUPS,
  describeSource,
  describeTarget,
  getChopPreset,
  type RigChopParamMeta,
  type RigOpParamValue,
  type RigOpSpec,
  type RigPatch,
  type RigSourceDescriptor,
} from '../_domain/rig-pal.ts'
import type { RigEnv, RigRuntime } from '../_services/rig-runtime.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'
const STYLE_TAG_ID = 'xpscapes-rig-patchbay-styles'

export type MountRigPatchbayOptions = {
  readonly container: HTMLElement
  readonly env: RigEnv
  readonly runtime: RigRuntime
}

export type RigPatchbayHandle = {
  readonly node: HTMLElement
  destroy(): void
  refreshTargets(): void
  updateMeters(): void
}

type SourcePortRefs = {
  readonly id: string
  readonly row: HTMLElement
  readonly meterFill: HTMLElement
  readonly jack: HTMLButtonElement
}

type TargetPortRefs = {
  readonly id: string
  readonly row: HTMLElement
  readonly jack: HTMLButtonElement
  readonly valueNode: HTMLElement
  readonly badgeNode: HTMLElement
}

type CableSvgRefs = {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly enabled: boolean
  readonly haloPath: SVGPathElement
  readonly strokePath: SVGPathElement
  readonly hitPath: SVGPathElement
}

const PATCHBAY_CSS = `
.rig-patchbay {
  --rig-bg: #0c0c10;
  --rig-card: #14141a;
  --rig-elevated: #1a1a22;
  --rig-hairline: rgba(255, 255, 255, 0.08);
  --rig-hairline-strong: rgba(255, 255, 255, 0.16);
  --rig-text: #f5f5f7;
  --rig-muted: #9a9aa6;
  --rig-acid: #c1ff00;

  position: relative;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  background: var(--rig-bg);
  color: var(--rig-text);
  border: 1px solid var(--rig-hairline);
  border-radius: 16px;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
  font-size: 13px;
  line-height: 1.35;
  box-sizing: border-box;
  user-select: none;
}

.rig-patchbay *,
.rig-patchbay *::before,
.rig-patchbay *::after {
  box-sizing: border-box;
}

.rig-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.rig-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}

.rig-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--rig-text);
}

.rig-count-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid var(--rig-hairline);
  color: var(--rig-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.rig-hint {
  color: var(--rig-muted);
  font-size: 12px;
}

.rig-hint.armed {
  color: var(--rig-text);
}

.rig-error {
  padding: 8px 12px;
  border-radius: 10px;
  background: rgba(255, 107, 107, 0.08);
  border: 1px solid rgba(255, 107, 107, 0.25);
  color: #ff9c9c;
  font-size: 12px;
}

.rig-error.hidden {
  display: none;
}

.rig-bay {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(44px, 0.55fr) minmax(0, 1.1fr);
  gap: 0;
  align-items: start;
  min-height: 220px;
}

@media (max-width: 720px) {
  .rig-bay {
    grid-template-columns: minmax(0, 1fr) minmax(36px, 0.45fr) minmax(0, 1fr);
  }
}

.rig-col {
  position: relative;
  z-index: 2;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  background: var(--rig-card);
  border: 1px solid var(--rig-hairline);
  border-radius: 12px;
}

.rig-col-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--rig-hairline);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--rig-muted);
}

.rig-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rig-group-title {
  margin: 4px 0 2px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--rig-muted);
  opacity: 0.85;
}

.rig-port-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 4px 6px;
  border-radius: 8px;
  border: 1px solid transparent;
  transition: background 120ms ease, border-color 120ms ease;
}

.rig-port-row:hover {
  background: rgba(255, 255, 255, 0.03);
}

.rig-port-row.armed {
  background: rgba(255, 255, 255, 0.06);
  border-color: var(--rig-hairline-strong);
}

.rig-port-row.target-ready:hover {
  background: rgba(255, 255, 255, 0.06);
  border-color: rgba(255, 255, 255, 0.2);
}

.rig-source-info {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.rig-port-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--rig-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rig-meter-track {
  position: relative;
  width: 100%;
  height: 3px;
  border-radius: 999px;
  background: var(--rig-bg);
  overflow: hidden;
}

.rig-meter-fill {
  position: absolute;
  inset: 0;
  transform-origin: left center;
  transform: scaleX(0);
  background: var(--rig-acid);
  border-radius: 999px;
  will-change: transform, opacity;
}

.rig-target-info {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.rig-target-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.rig-target-sub {
  font-size: 10px;
  color: var(--rig-muted);
}

.rig-target-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.rig-target-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--rig-muted);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.rig-target-badge.hidden {
  display: none;
}

.rig-target-value {
  min-width: 38px;
  text-align: right;
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--rig-muted);
}

.rig-target-value.driven {
  color: var(--rig-text);
}

.rig-jack {
  position: relative;
  flex: 0 0 18px;
  width: 18px;
  height: 18px;
  padding: 0;
  border-radius: 999px;
  border: 1.5px solid rgba(255, 255, 255, 0.28);
  background: var(--rig-bg);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: border-color 120ms ease, transform 120ms ease, background 120ms ease;
}

.rig-jack::after {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: transparent;
  transition: background 120ms ease;
}

.rig-jack:hover {
  border-color: var(--rig-text);
  transform: scale(1.1);
}

.rig-jack.connected {
  border-color: rgba(255, 255, 255, 0.55);
}

.rig-jack.connected::after {
  background: rgba(255, 255, 255, 0.55);
}

.rig-jack.active::after {
  background: var(--rig-acid);
}

.rig-jack.armed {
  border-color: var(--rig-text);
  background: rgba(245, 245, 247, 0.16);
  transform: scale(1.14);
}

.rig-jack.armed::after {
  background: var(--rig-text);
}

.rig-canvas-spacer {
  min-height: 100%;
}

.rig-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 3;
  pointer-events: none;
  overflow: visible;
}

.rig-cable-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 14;
  pointer-events: stroke;
  cursor: pointer;
}

.rig-cable-halo {
  fill: none;
  stroke: transparent;
  stroke-width: 5.5;
  stroke-linecap: round;
  pointer-events: none;
}

.rig-cable-stroke {
  fill: none;
  stroke-linecap: round;
  pointer-events: none;
}

.rig-preview-cable {
  fill: none;
  stroke: rgba(245, 245, 247, 0.55);
  stroke-width: 1.75;
  stroke-dasharray: 5 4;
  stroke-linecap: round;
  pointer-events: none;
}

.rig-empty-targets {
  padding: 16px 8px;
  color: var(--rig-muted);
  font-size: 12px;
  text-align: center;
}

/* Inline Cable Inspector */
.rig-inspector {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  background: var(--rig-card);
  border: 1px solid var(--rig-hairline);
  border-radius: 12px;
}

.rig-inspector.hidden {
  display: none;
}

.rig-inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.rig-inspector-route {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--rig-text);
}

.rig-inspector-arrow {
  color: var(--rig-muted);
  font-weight: 400;
}

.rig-inspector-readout {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--rig-bg);
  border: 1px solid var(--rig-hairline);
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--rig-muted);
}

.rig-inspector-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.rig-btn-primary {
  appearance: none;
  padding: 5px 13px;
  border-radius: 999px;
  border: 1px solid var(--rig-text);
  background: var(--rig-text);
  color: var(--rig-bg);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 120ms ease;
}

.rig-btn-primary:hover {
  opacity: 0.9;
}

.rig-btn-glass {
  appearance: none;
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05);
  color: var(--rig-text);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}

.rig-btn-glass:hover {
  background: rgba(255, 255, 255, 0.1);
  border-color: rgba(255, 255, 255, 0.22);
}

.rig-btn-glass.active {
  background: var(--rig-text);
  color: var(--rig-bg);
  border-color: var(--rig-text);
  font-weight: 600;
}

.rig-btn-glass.danger:hover {
  border-color: rgba(255, 107, 107, 0.5);
  color: #ff8e8e;
  background: rgba(255, 107, 107, 0.08);
}

.rig-weight-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--rig-elevated);
  border: 1px solid var(--rig-hairline);
}

.rig-ops-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}

.rig-op-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--rig-elevated);
  border: 1px solid var(--rig-hairline);
}

.rig-op-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.rig-op-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--rig-text);
}

.rig-op-remove {
  appearance: none;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--rig-hairline);
  background: transparent;
  color: var(--rig-muted);
  font-size: 12px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.rig-op-remove:hover {
  color: var(--rig-text);
  border-color: var(--rig-hairline-strong);
  background: rgba(255, 255, 255, 0.06);
}

.rig-param-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rig-param-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--rig-muted);
}

.rig-param-val {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--rig-text);
}

.rig-range {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  outline: none;
  accent-color: var(--rig-text);
  cursor: pointer;
}

.rig-range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 12px;
  height: 12px;
  border-radius: 999px;
  background: var(--rig-text);
  border: 1px solid var(--rig-bg);
  cursor: pointer;
}

.rig-range::-moz-range-thumb {
  width: 12px;
  height: 12px;
  border-radius: 999px;
  background: var(--rig-text);
  border: 1px solid var(--rig-bg);
  cursor: pointer;
}

.rig-enum-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.rig-enum-pill {
  appearance: none;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--rig-hairline);
  background: rgba(255, 255, 255, 0.04);
  color: var(--rig-muted);
  font-size: 11px;
  cursor: pointer;
}

.rig-enum-pill.active {
  background: var(--rig-text);
  color: var(--rig-bg);
  border-color: var(--rig-text);
  font-weight: 600;
}

.rig-add-ops {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 6px;
  border-top: 1px solid var(--rig-hairline);
}

.rig-add-ops-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--rig-muted);
  margin-right: 4px;
}
`

function ensureStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById(STYLE_TAG_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_TAG_ID
  style.textContent = PATCHBAY_CSS
  document.head.append(style)
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children)
  return node
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, className = ''): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag)
  if (className) node.setAttribute('class', className)
  return node
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0.00'
  if (Math.abs(value) >= 100) return value.toFixed(0)
  if (Math.abs(value) >= 10) return value.toFixed(1)
  return value.toFixed(2)
}

function cableColorForActivity(activity: number, selected: boolean): string {
  const a = clamp01(activity)
  if (a <= 0.01) {
    return selected ? 'rgba(245, 245, 247, 0.72)' : 'rgba(255, 255, 255, 0.15)'
  }
  // Smoothly interpolate from neutral hairline gray (190,190,200) toward acid green (#c1ff00 = 193,255,0).
  const r = Math.round(180 + (193 - 180) * a)
  const g = Math.round(184 + (255 - 184) * a)
  const b = Math.round(194 * (1 - a))
  const alpha = (0.25 + 0.75 * a).toFixed(3)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.45)
  const cx1 = x1 + dx
  const cx2 = x2 - dx
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${y1.toFixed(1)}, ${cx2.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`
}

function normalizeSourceMeter(id: string, value: number, peak: number): number {
  if (id === 'clock/bpm') {
    return value > 0 ? clamp01((value - 40) / 180) : 0
  }
  return clamp01(Math.max(Math.abs(value), peak))
}

/**
 * Mounts the TouchDesigner-inspired Visual SVG Signal Patchbay inside `container`.
 *
 * Returns `{ node, destroy(), refreshTargets(), updateMeters() }` so `studio/control/main.ts`
 * can mount and update meters at 60 Hz in a few lines with zero DOM rebuilds.
 */
export function mountRigPatchbay(options: MountRigPatchbayOptions): RigPatchbayHandle {
  const { container, runtime } = options
  ensureStyles()

  let armedSource: string | null = null
  let armedTarget: string | null = null
  let selectedCableId: string | null = null
  let suppressInspectorRebuild = false
  let sourceKey = ''
  let targetKey = ''

  const sourceRefs = new Map<string, SourcePortRefs>()
  const targetRefs = new Map<string, TargetPortRefs>()
  const cableRefs = new Map<string, CableSvgRefs>()
  let inspectorReadoutNode: HTMLElement | null = null

  // Header
  const countPill = el('span', 'rig-count-pill', '0 cables')
  const hintNode = el('span', 'rig-hint', 'Click any source jack, then a control jack to patch')
  const header = el(
    'div',
    'rig-header',
    el('div', 'rig-title-wrap', el('h3', 'rig-title', 'Signal Patchbay'), countPill),
    hintNode,
  )

  const errorBanner = el('div', 'rig-error hidden')

  // 3-column bay + interactive SVG overlay
  const sourcesCol = el('div', 'rig-col rig-sources-col')
  const spacerCol = el('div', 'rig-canvas-spacer')
  const targetsCol = el('div', 'rig-col rig-targets-col')

  const svg = svgEl('svg', 'rig-svg')
  svg.setAttribute('aria-label', 'Active signal patch cables')
  const cablesLayer = svgEl('g')
  const previewPath = svgEl('path', 'rig-preview-cable')
  previewPath.style.display = 'none'
  svg.append(cablesLayer, previewPath)

  const bay = el('div', 'rig-bay', sourcesCol, spacerCol, targetsCol, svg)

  // Inline Cable Inspector
  const inspector = el('div', 'rig-inspector hidden')

  const node = el('section', 'rig-patchbay', header, errorBanner, bay, inspector)
  container.append(node)

  function clearArm(): void {
    armedSource = null
    armedTarget = null
    previewPath.style.display = 'none'
    syncArmClasses()
    updateHint()
  }

  function updateHint(): void {
    if (armedSource) {
      hintNode.textContent = `Patching ${describeSource(armedSource)} — click any control jack on the right (Esc to cancel)`
      hintNode.classList.add('armed')
    } else if (armedTarget) {
      hintNode.textContent = `Patching ${describeTarget(armedTarget).label} — click any source jack on the left (Esc to cancel)`
      hintNode.classList.add('armed')
    } else {
      hintNode.textContent = 'Click any source jack, then a control jack to patch · Click a cable to shape'
      hintNode.classList.remove('armed')
    }
  }

  function syncArmClasses(): void {
    for (const [id, ref] of sourceRefs) {
      const isArmed = armedSource === id
      ref.row.classList.toggle('armed', isArmed)
      ref.row.classList.toggle('target-ready', armedTarget !== null)
      ref.jack.classList.toggle('armed', isArmed)
    }
    for (const [id, ref] of targetRefs) {
      const isArmed = armedTarget === id
      ref.row.classList.toggle('armed', isArmed)
      ref.row.classList.toggle('target-ready', armedSource !== null)
      ref.jack.classList.toggle('armed', isArmed)
    }
  }

  function connectPorts(from: string, to: string): void {
    const created = runtime.addPatch({ from, to })
    selectedCableId = created.id
    clearArm()
    renderCables()
    renderInspector()
    updateMeters()
  }

  function onSourceJackClick(sourceId: string): void {
    if (armedTarget) {
      connectPorts(sourceId, armedTarget)
      return
    }
    if (armedSource === sourceId) {
      clearArm()
      return
    }
    armedSource = sourceId
    armedTarget = null
    syncArmClasses()
    updateHint()
  }

  function onTargetJackClick(targetId: string): void {
    if (armedSource) {
      connectPorts(armedSource, targetId)
      return
    }
    if (armedTarget === targetId) {
      clearArm()
      return
    }
    armedTarget = targetId
    armedSource = null
    syncArmClasses()
    updateHint()
  }

  function buildSourcesList(sources: readonly RigSourceDescriptor[]): void {
    sourceRefs.clear()
    const colHead = el('div', 'rig-col-head', el('span', '', 'Sources'), el('span', '', 'Out'))
    const children: HTMLElement[] = [colHead]

    for (const group of RIG_SOURCE_GROUPS) {
      const items = sources.filter((s) => s.group === group.id)
      if (items.length === 0) continue

      const groupEl = el('div', 'rig-group', el('div', 'rig-group-title', group.label))
      for (const source of items) {
        const meterFill = el('span', 'rig-meter-fill')
        const meterTrack = el('div', 'rig-meter-track', meterFill)
        const label = el('span', 'rig-port-label', source.label)
        label.title = source.id

        const jack = el('button', 'rig-jack')
        jack.type = 'button'
        jack.dataset.rigSourceJack = source.id
        jack.title = `Patch from ${source.label} (${source.id})`
        jack.setAttribute('aria-label', `Patch from ${source.label}`)
        jack.addEventListener('click', (event) => {
          event.stopPropagation()
          onSourceJackClick(source.id)
        })

        const row = el('div', 'rig-port-row', el('div', 'rig-source-info', label, meterTrack), jack)
        row.dataset.rigSource = source.id
        groupEl.append(row)
        sourceRefs.set(source.id, { id: source.id, row, meterFill, jack })
      }
      children.push(groupEl)
    }

    sourcesCol.replaceChildren(...children)
    syncArmClasses()
  }

  function buildTargetsList(targets: readonly string[]): void {
    targetRefs.clear()
    const colHead = el('div', 'rig-col-head', el('span', '', 'In'), el('span', '', 'Scape Controls'))
    const children: HTMLElement[] = [colHead]

    if (targets.length === 0) {
      children.push(
        el('div', 'rig-empty-targets', 'No routable controls found in this Scape yet (control/*, look/*, sound/*).'),
      )
    } else {
      for (const targetId of targets) {
        const info = describeTarget(targetId)
        const jack = el('button', 'rig-jack')
        jack.type = 'button'
        jack.dataset.rigTargetJack = targetId
        jack.title = `Patch into ${info.label} (${targetId})`
        jack.setAttribute('aria-label', `Patch into ${info.label}`)
        jack.addEventListener('click', (event) => {
          event.stopPropagation()
          onTargetJackClick(targetId)
        })

        const label = el('span', 'rig-port-label', info.label)
        label.title = targetId
        const sub = el('span', 'rig-target-sub', info.group)
        const badgeNode = el('span', 'rig-target-badge hidden', '')
        const valueNode = el('span', 'rig-target-value', '0.00')

        const row = el(
          'div',
          'rig-port-row',
          jack,
          el(
            'div',
            'rig-target-info',
            el('div', 'rig-target-meta', label, sub),
            el('div', 'rig-target-right', badgeNode, valueNode),
          ),
        )
        row.dataset.rigTarget = targetId
        children.push(row)
        targetRefs.set(targetId, { id: targetId, row, jack, valueNode, badgeNode })
      }
    }

    targetsCol.replaceChildren(...children)
    syncArmClasses()
  }

  function getJackCenter(jack: HTMLElement): { x: number; y: number } | null {
    const bayRect = bay.getBoundingClientRect()
    const jackRect = jack.getBoundingClientRect()
    if (bayRect.width === 0 && bayRect.height === 0) return null
    return {
      x: jackRect.left - bayRect.left + jackRect.width * 0.5,
      y: jackRect.top - bayRect.top + jackRect.height * 0.5,
    }
  }

  function positionCables(): void {
    for (const cable of cableRefs.values()) {
      const src = sourceRefs.get(cable.from)
      const dst = targetRefs.get(cable.to)
      if (!src || !dst) continue
      const p1 = getJackCenter(src.jack)
      const p2 = getJackCenter(dst.jack)
      if (!p1 || !p2) continue
      const d = bezierPath(p1.x, p1.y, p2.x, p2.y)
      cable.haloPath.setAttribute('d', d)
      cable.strokePath.setAttribute('d', d)
      cable.hitPath.setAttribute('d', d)
    }
  }

  function renderCables(): void {
    const rig = runtime.getRig()
    const errors = runtime.getErrors()
    if (errors.length > 0) {
      errorBanner.textContent = errors.join(' ')
      errorBanner.classList.remove('hidden')
    } else {
      errorBanner.textContent = ''
      errorBanner.classList.add('hidden')
    }

    const total = rig.patches.length
    const activeCount = rig.patches.filter((p) => p.enabled).length
    countPill.textContent =
      total === 0
        ? '0 cables'
        : activeCount === total
          ? `${total} ${total === 1 ? 'cable' : 'cables'}`
          : `${activeCount}/${total} active`

    if (selectedCableId && !rig.patches.some((p) => p.id === selectedCableId)) {
      selectedCableId = null
    }

    // Track connection counts per port for visual connected dots & many-to-1 badges.
    const sourceCounts = new Map<string, number>()
    const targetCounts = new Map<string, number>()
    for (const patch of rig.patches) {
      if (!patch.enabled) continue
      sourceCounts.set(patch.from, (sourceCounts.get(patch.from) ?? 0) + 1)
      targetCounts.set(patch.to, (targetCounts.get(patch.to) ?? 0) + 1)
    }

    for (const [id, ref] of sourceRefs) {
      ref.jack.classList.toggle('connected', (sourceCounts.get(id) ?? 0) > 0)
    }
    for (const [id, ref] of targetRefs) {
      const count = targetCounts.get(id) ?? 0
      ref.jack.classList.toggle('connected', count > 0)
      ref.valueNode.classList.toggle('driven', count > 0)
      ref.badgeNode.textContent = count > 1 ? `${count}×` : ''
      ref.badgeNode.classList.toggle('hidden', count <= 1)
    }

    cableRefs.clear()
    cablesLayer.replaceChildren()

    for (const patch of rig.patches) {
      const group = svgEl('g')
      group.dataset.rigCableId = patch.id

      const haloPath = svgEl('path', 'rig-cable-halo')
      const strokePath = svgEl('path', 'rig-cable-stroke')
      const hitPath = svgEl('path', 'rig-cable-hit')

      if (!patch.enabled) {
        strokePath.setAttribute('stroke', 'rgba(255, 255, 255, 0.12)')
        strokePath.setAttribute('stroke-width', '1.5')
        strokePath.setAttribute('stroke-dasharray', '4 4')
      } else {
        strokePath.setAttribute('stroke', cableColorForActivity(0, selectedCableId === patch.id))
        strokePath.setAttribute('stroke-width', selectedCableId === patch.id ? '2.2' : '1.5')
      }

      if (selectedCableId === patch.id) {
        haloPath.setAttribute('stroke', 'rgba(245, 245, 247, 0.28)')
      }

      hitPath.addEventListener('click', (event) => {
        event.stopPropagation()
        selectedCableId = selectedCableId === patch.id ? null : patch.id
        renderCables()
        renderInspector()
        updateMeters()
      })

      group.append(haloPath, strokePath, hitPath)
      cablesLayer.append(group)

      cableRefs.set(patch.id, {
        id: patch.id,
        from: patch.from,
        to: patch.to,
        enabled: patch.enabled,
        haloPath,
        strokePath,
        hitPath,
      })
    }

    positionCables()
  }

  function updateOpParam(
    patchId: string,
    opIndex: number,
    key: string,
    value: RigOpParamValue,
    keepInspector = false,
  ): void {
    const current = runtime.getRig().patches.find((p) => p.id === patchId)
    if (!current) return
    const nextOps: RigOpSpec[] = current.ops.map((op, i) =>
      i === opIndex ? { op: op.op, params: { ...op.params, [key]: value } } : op,
    )
    if (keepInspector) suppressInspectorRebuild = true
    try {
      runtime.updatePatch(patchId, { ops: nextOps })
    } finally {
      suppressInspectorRebuild = false
    }
  }

  function renderParamControl(patch: RigPatch, opIndex: number, op: RigOpSpec, meta: RigChopParamMeta): HTMLElement {
    const current = op.params[meta.key] ?? meta.default

    if (meta.kind === 'boolean') {
      const active = Boolean(current)
      const toggle = el('button', active ? 'rig-enum-pill active' : 'rig-enum-pill', active ? 'On' : 'Off')
      toggle.type = 'button'
      toggle.addEventListener('click', () => {
        updateOpParam(patch.id, opIndex, meta.key, !active)
      })
      return el('div', 'rig-param-top', el('span', '', meta.label), toggle)
    }

    if (meta.kind === 'enum' && meta.options) {
      const pills = meta.options.map((choice) => {
        const isCurrent = String(current) === choice
        const pill = el(
          'button',
          isCurrent ? 'rig-enum-pill active' : 'rig-enum-pill',
          choice.charAt(0).toUpperCase() + choice.slice(1),
        )
        pill.type = 'button'
        pill.addEventListener('click', () => {
          updateOpParam(patch.id, opIndex, meta.key, choice)
        })
        return pill
      })
      return el(
        'div',
        'rig-param-row',
        el('div', 'rig-param-top', el('span', '', meta.label)),
        el('div', 'rig-enum-row', ...pills),
      )
    }

    const numeric = typeof current === 'number' && Number.isFinite(current) ? current : Number(meta.default)
    const unit = meta.unit ? ` ${meta.unit}` : ''
    const valNode = el('span', 'rig-param-val', `${formatNumber(numeric)}${unit}`)
    const slider = el('input', 'rig-range')
    slider.type = 'range'
    slider.min = String(meta.min ?? 0)
    slider.max = String(meta.max ?? 1)
    slider.step = String(meta.step ?? 0.01)
    slider.value = String(numeric)
    slider.setAttribute('aria-label', `${meta.label} for ${op.op}`)
    slider.addEventListener('input', () => {
      const nextVal = Number(slider.value)
      valNode.textContent = `${formatNumber(nextVal)}${unit}`
      updateOpParam(patch.id, opIndex, meta.key, nextVal, true)
    })

    return el('div', 'rig-param-row', el('div', 'rig-param-top', el('span', '', meta.label), valNode), slider)
  }

  function renderInspector(): void {
    inspectorReadoutNode = null
    const patch = selectedCableId ? runtime.getRig().patches.find((p) => p.id === selectedCableId) : undefined
    if (!patch) {
      inspector.classList.add('hidden')
      inspector.replaceChildren()
      return
    }

    inspector.classList.remove('hidden')

    const readout = el('span', 'rig-inspector-readout', '0.00')
    inspectorReadoutNode = readout

    const bypassBtn = el(
      'button',
      patch.enabled ? 'rig-btn-glass' : 'rig-btn-glass active',
      patch.enabled ? 'Bypass' : 'Bypassed',
    )
    bypassBtn.type = 'button'
    bypassBtn.addEventListener('click', () => {
      runtime.updatePatch(patch.id, { enabled: !patch.enabled })
    })

    const disconnectBtn = el('button', 'rig-btn-glass danger', 'Disconnect')
    disconnectBtn.type = 'button'
    disconnectBtn.addEventListener('click', () => {
      selectedCableId = null
      runtime.removePatch(patch.id)
    })

    const closeBtn = el('button', 'rig-btn-primary', 'Done')
    closeBtn.type = 'button'
    closeBtn.addEventListener('click', () => {
      selectedCableId = null
      renderCables()
      renderInspector()
    })

    const head = el(
      'div',
      'rig-inspector-head',
      el(
        'div',
        'rig-inspector-route',
        el('span', '', describeSource(patch.from)),
        el('span', 'rig-inspector-arrow', '→'),
        el('span', '', describeTarget(patch.to).label),
        readout,
      ),
      el('div', 'rig-inspector-actions', bypassBtn, disconnectBtn, closeBtn),
    )

    // Weight slider for clean many-to-1 mixing or attenuation
    const currentWeight = patch.weight ?? 1
    const weightVal = el('span', 'rig-param-val', `${formatNumber(currentWeight)}×`)
    const weightSlider = el('input', 'rig-range')
    weightSlider.type = 'range'
    weightSlider.min = '0'
    weightSlider.max = '2'
    weightSlider.step = '0.05'
    weightSlider.value = String(currentWeight)
    weightSlider.setAttribute('aria-label', 'Cable mix weight')
    weightSlider.addEventListener('input', () => {
      const nextWeight = Number(weightSlider.value)
      weightVal.textContent = `${formatNumber(nextWeight)}×`
      suppressInspectorRebuild = true
      try {
        runtime.updatePatch(patch.id, { weight: nextWeight })
      } finally {
        suppressInspectorRebuild = false
      }
    })
    const weightRow = el(
      'div',
      'rig-weight-row',
      el('span', 'rig-add-ops-label', 'Mix Weight'),
      weightSlider,
      weightVal,
    )

    // Active CHOP processor chain
    const opCards = patch.ops.map((op, opIndex) => {
      const preset = getChopPreset(op.op)
      const title = preset ? preset.label : op.op
      const removeOpBtn = el('button', 'rig-op-remove', '×')
      removeOpBtn.type = 'button'
      removeOpBtn.title = `Remove ${title}`
      removeOpBtn.setAttribute('aria-label', `Remove ${title}`)
      removeOpBtn.addEventListener('click', () => {
        const nextOps = patch.ops.filter((_, idx) => idx !== opIndex)
        runtime.updatePatch(patch.id, { ops: nextOps })
      })

      const paramControls: HTMLElement[] = preset
        ? preset.params.map((meta) => renderParamControl(patch, opIndex, op, meta))
        : Object.entries(op.params).map(([k, v]) =>
            el('div', 'rig-param-top', el('span', '', k), el('span', 'rig-param-val', String(v))),
          )

      return el(
        'div',
        'rig-op-card',
        el('div', 'rig-op-head', el('span', 'rig-op-title', title), removeOpBtn),
        ...paramControls,
      )
    })

    const opsContainer = opCards.length > 0 ? el('div', 'rig-ops-list', ...opCards) : null

    // Add CHOP processor pill bar
    const addButtons = RIG_CHOP_PRESETS.map((preset) => {
      const btn = el('button', 'rig-btn-glass', `+ ${preset.shortLabel}`)
      btn.type = 'button'
      btn.title = preset.description
      btn.addEventListener('click', () => {
        const nextOp: RigOpSpec = { op: preset.op as SignalOpId, params: { ...preset.defaults } }
        runtime.updatePatch(patch.id, { ops: [...patch.ops, nextOp] })
      })
      return btn
    })

    const addBar = el('div', 'rig-add-ops', el('span', 'rig-add-ops-label', 'Processors'), ...addButtons)

    inspector.replaceChildren(...(opsContainer ? [head, weightRow, opsContainer, addBar] : [head, weightRow, addBar]))
  }

  function refreshTargets(): void {
    const sources = runtime.listSources()
    const nextSourceKey = sources.map((s) => s.id).join('|')
    let rebuilt = false
    if (nextSourceKey !== sourceKey) {
      sourceKey = nextSourceKey
      buildSourcesList(sources)
      rebuilt = true
    }

    const targets = runtime.listTargets()
    // Ensure targets referenced by existing patches are always visible even if temporarily absent.
    const allTargets = new Set<string>(targets)
    for (const patch of runtime.getRig().patches) allTargets.add(patch.to)
    const sortedTargets = [...allTargets].toSorted()
    const nextTargetKey = sortedTargets.join('|')
    if (nextTargetKey !== targetKey) {
      targetKey = nextTargetKey
      buildTargetsList(sortedTargets)
      rebuilt = true
    }

    if (rebuilt) {
      renderCables()
      renderInspector()
    } else {
      positionCables()
    }
  }

  /**
   * 60 Hz meter & cable luminance update driven strictly by real `SignalBus` telemetry.
   * Performs zero DOM rebuilds.
   */
  function updateMeters(): void {
    const telemetry = runtime.getTelemetry()

    for (const [id, ref] of sourceRefs) {
      const info = telemetry.sources[id]
      const level = info ? normalizeSourceMeter(id, info.value, info.peak) : 0
      const active = info ? info.active : 0
      ref.meterFill.style.transform = `scaleX(${level.toFixed(3)})`
      ref.meterFill.style.opacity = active > 0.01 ? (0.35 + 0.65 * active).toFixed(3) : '0'
      ref.jack.classList.toggle('active', active > 0.05)
    }

    for (const [id, cable] of cableRefs) {
      const info = telemetry.cables[id]
      const isSelected = selectedCableId === id
      if (!cable.enabled) {
        cable.strokePath.setAttribute('stroke', isSelected ? 'rgba(245, 245, 247, 0.45)' : 'rgba(255, 255, 255, 0.12)')
        cable.strokePath.setAttribute('stroke-width', isSelected ? '2.0' : '1.5')
        continue
      }
      const activity = info ? clamp01(info.active) : 0
      const width = isSelected ? Math.max(2.2, 1.6 + 2.0 * activity) : 1.5 + 2.0 * activity
      cable.strokePath.setAttribute('stroke', cableColorForActivity(activity, isSelected))
      cable.strokePath.setAttribute('stroke-width', width.toFixed(2))
    }

    for (const [id, ref] of targetRefs) {
      const info = telemetry.targets[id]
      const value = info ? info.value : 0
      const active = info ? info.active : 0
      ref.valueNode.textContent = formatNumber(value)
      ref.jack.classList.toggle('active', active > 0.05)
    }

    if (inspectorReadoutNode && selectedCableId) {
      const info = telemetry.cables[selectedCableId]
      inspectorReadoutNode.textContent = info ? formatNumber(info.value) : '0.00'
    }
  }

  // Pointer preview cable while arming a connection
  const onPointerMove = (event: PointerEvent): void => {
    if (!armedSource && !armedTarget) {
      previewPath.style.display = 'none'
      return
    }
    const anchorJack = armedSource ? sourceRefs.get(armedSource)?.jack : targetRefs.get(armedTarget!)?.jack
    if (!anchorJack) return
    const p1 = getJackCenter(anchorJack)
    if (!p1) return
    const bayRect = bay.getBoundingClientRect()
    const px = event.clientX - bayRect.left
    const py = event.clientY - bayRect.top
    const d = armedSource ? bezierPath(p1.x, p1.y, px, py) : bezierPath(px, py, p1.x, p1.y)
    previewPath.setAttribute('d', d)
    previewPath.style.display = ''
  }

  const onBayClick = (): void => {
    if (armedSource || armedTarget) {
      clearArm()
    }
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      if (armedSource || armedTarget) {
        clearArm()
      } else if (selectedCableId) {
        selectedCableId = null
        renderCables()
        renderInspector()
      }
    }
  }

  bay.addEventListener('pointermove', onPointerMove)
  bay.addEventListener('click', onBayClick)
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onKeyDown)
  }

  let resizeObserver: ResizeObserver | null = null
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => positionCables())
    resizeObserver.observe(bay)
  }

  const unsubRuntime = runtime.onChange(() => {
    refreshTargets()
    renderCables()
    if (!suppressInspectorRebuild) renderInspector()
    updateMeters()
  })

  // Initial render
  refreshTargets()
  renderCables()
  renderInspector()
  updateMeters()

  // Schedule one post-layout geometry pass so SVG paths align after initial mount paint.
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => positionCables())
  }

  return {
    node,
    refreshTargets,
    updateMeters,
    destroy(): void {
      unsubRuntime()
      resizeObserver?.disconnect()
      bay.removeEventListener('pointermove', onPointerMove)
      bay.removeEventListener('click', onBayClick)
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onKeyDown)
      }
      node.remove()
    },
  }
}
