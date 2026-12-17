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
