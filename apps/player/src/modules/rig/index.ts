/**
 * TouchDesigner-inspired Signal Rig Patchbay & `rig.pal` 60 Hz Runtime module.
 */

export {
  EMPTY_RIG,
  RIG_CHOP_PRESETS,
  RIG_SOURCE_GROUPS,
  addPatch,
  describeSource,
  describeTarget,
  getChopPreset,
  listBuiltInSources,
  makePatchId,
  parseRigPal,
  removePatch,
  serializeRigPal,
  updatePatch,
  type RigChopParamMeta,
  type RigChopPreset,
  type RigDocument,
  type RigOpParamValue,
  type RigOpSpec,
  type RigPatch,
  type RigPatchInput,
  type RigSourceDescriptor,
  type RigSourceGroup,
  type RigSourceGroupId,
} from './_domain/rig-pal.ts'

export {
  RigRuntime,
  type CableTelemetry,
  type PortTelemetry,
  type RigEnv,
  type RigFrame,
  type RigLevelsInput,
  type RigRuntimeOptions,
  type RigTelemetry,
} from './_services/rig-runtime.ts'

export { mountRigPatchbay, type MountRigPatchbayOptions, type RigPatchbayHandle } from './_components/rig-patchbay.ts'
