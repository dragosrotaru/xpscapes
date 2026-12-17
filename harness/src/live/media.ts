export const EXTENSION = '.pal'
/** The image, 3D model, sound and video files that are entries, with the type that the browser needs. */
export const FILE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.glb': 'model/gltf-binary',
  '.obj': 'model/obj',
  '.stl': 'model/stl',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}
/** Lower-case words with `/` between them. This also keeps a name inside the folder. */
export const NAME = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/

/** The file reader assigns a type once. A URL can point to a hash or a Blob. */
export type MediaKind = 'image' | 'model' | 'sound' | 'video'
export type Media = { kind: MediaKind; mime: string; url: string }

export function modelFormat(mime: string): 'glb' | 'obj' | 'stl' {
  switch (mime) {
    case 'model/gltf-binary':
      return 'glb'
    case 'model/obj':
      return 'obj'
    case 'model/stl':
      return 'stl'
    default:
      throw new Error('Unknown model type: ' + mime)
  }
}

export function mediaKind(mime: string): MediaKind {
  switch (mime.split('/')[0]) {
    case 'audio':
      return 'sound'
    case 'image':
      return 'image'
    case 'video':
      return 'video'
    case 'model':
      modelFormat(mime)
      return 'model'
    default:
      throw new Error('Unknown media type: ' + mime)
  }
}

export const SVG_PREFIX = 'data:image/svg+xml;base64,'

/** Keep SVG as an image. Do not give it a document URL on the origin of the viewer. */
export function svgImage(bytes: Uint8Array) {
  // Complete triples keep base64 padding in the final block only.
  const block = 3 * 8192
  const chunks = [SVG_PREFIX]
  for (let i = 0; i < bytes.length; i += block) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + block))))
  }
  return chunks.join('')
}
