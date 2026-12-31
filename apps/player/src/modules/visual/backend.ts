import type { ShaderTarget } from '@xpscapes/scape-core/lisp/compile'

/** Maximum canvas pixel width by default (supports full native 4K UHD/DCI displays without forced downscaling). */
export const MAX_WIDTH = 4096

export type RendererBackend = 'webgpu' | 'webgl2'

export type RendererOptions = {
  /** Optional cap on canvas pixel width (e.g. 1920 or 1280 for constrained GPUs). Omit for native resolution. */
  maxWidth?: number
}

/** External pixel source accepted by both WebGPU `copyExternalImageToTexture` and WebGL 2 `texSubImage3D`. */
export type TextureSource = OffscreenCanvas | HTMLCanvasElement | HTMLVideoElement | HTMLImageElement | ImageBitmap

export type WebGl2TextureSlot = {
  texture: WebGLTexture
  width: number
  height: number
  frames: number
  aspect: number
}

export function resolveMaxWidth(options?: RendererOptions): number {
  const raw = options?.maxWidth
  return raw !== undefined && Number.isFinite(raw) ? Math.max(160, Math.min(MAX_WIDTH, Math.round(raw))) : MAX_WIDTH
}

/** Shared backend-agnostic surface consumed by `picture.ts` and media stores (`ImageStore`, `VideoStore`, `TextStore`). */
export interface VisualRendererBase {
  readonly target: ShaderTarget
  readonly backend: RendererBackend
  readonly lost: Promise<string>
  load(picture: string, fadeSeconds: number): Promise<void>
  fit(): [number, number]
  draw(uniforms: Float32Array, dt: number, before?: (context: unknown) => void): void
  /** Allocates an empty sRGB 2D texture array (`width × height × frames`) in slot `index` and updates `u.img`. */
  allocateTextureArray(index: number, width: number, height: number, frames: number, aspect: number): void
  /** Uploads a single external pixel source into layer `frame` of slot `index` (top-left origin, premultiplied alpha). */
  updateTextureFrame(index: number, frame: number, source: TextureSource, width?: number, height?: number): void
  /** Allocates an sRGB 2D texture array in slot `index` and uploads every frame source in order. */
  uploadTextureArray(
    index: number,
    width: number,
    height: number,
    sources: readonly TextureSource[],
    aspect: number,
  ): void
  /** Releases any texture bound to slot `index` and restores the 1×1 transparent placeholder. */
  clearTexture(index: number): void
}

export interface WebGpuVisualRenderer extends VisualRendererBase {
  readonly target: 'wgsl'
  readonly backend: 'webgpu'
  readonly device: GPUDevice
  setImage(index: number, image: { texture: GPUTexture; aspect: number; frames: number } | null): void
}

export interface WebGl2VisualRenderer extends VisualRendererBase {
  readonly target: 'glsl'
  readonly backend: 'webgl2'
  readonly gl: WebGL2RenderingContext
  setTexture(index: number, image: WebGl2TextureSlot | null): void
}

export type VisualRenderer = WebGpuVisualRenderer | WebGl2VisualRenderer
