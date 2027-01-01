export {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_VIEWER_SANDBOX,
  DEFAULT_VIEWER_URL,
  MAX_SCENE_LENGTH,
  MAX_SLUG_LENGTH,
  MAX_TIMEOUT_MS,
  MAX_TITLE_LENGTH,
  MAX_URL_LENGTH,
  MIN_TIMEOUT_MS,
  createInitialViewerState,
  validateManifestDigest,
  validateMountOptions,
  validateNodeOrigin,
  validateNow,
  validateReleaseId,
  validateRemoteUrl,
  validateSandbox,
  validateSceneInput,
  validateSlug,
  validateTimeoutMs,
  validateTitle,
  validateViewerSource,
  validateViewerUrl,
  type MountViewerOptions,
  type NormalizedMountOptions,
  type TrustSource,
  type VerificationSummary,
  type ViewerBytesSource,
  type ViewerNodeSource,
  type ViewerPhase,
  type ViewerSource,
  type ViewerState,
  type ViewerUrlSource,
} from './modules/embed/_domain/config.ts'

export {
  loadVerifiedScape,
  type LoadVerifiedOptions,
  type LoadVerifiedResult,
} from './modules/verify/_services/load-verified.ts'

export { mountScapeViewer, type ScapeViewerHandle } from './modules/embed/_services/mount-viewer.ts'

export {
  VIEWER_ELEMENT_TAG,
  VIEWER_OBSERVED_ATTRIBUTES,
  XpScapesViewerElement,
  defineXpScapesViewer,
  parseViewerElementAttributes,
  type ParsedViewerElementAttributes,
  type ViewerElementAttribute,
  type ViewerErrorEventDetail,
} from './modules/element/_components/xpscapes-viewer-element.ts'
