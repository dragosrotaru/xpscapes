/**
 * Browser-safe exports for the Studio DMX lighting module.
 * Server-side UDP bridge lives in `./_server/bridge.ts` (Node only).
 */
export { EMPTY_DMX_PATCH, describeDmxPatch, isDmxPatchEmpty } from './_domain/default-patch.ts'

export {
  DmxSender,
  type DmxRemoteConfig,
  type DmxRemoteProtocol,
  type DmxRemoteStatus,
  type DmxSenderOptions,
  type DmxSenderStats,
} from './_services/sender.ts'

export {
  createDmxPanel,
  drawDmxMonitor,
  type DmxMonitorState,
  type DmxPanelControls,
  type DmxPanelHandle,
  type DmxPanelOptions,
} from './_components/panel.ts'
