import { readModel } from './mesh-files.ts'

/**
 * Reads one model file off the main thread. A museum scan takes seconds to read and to make lighter,
 * and the picture must not stop for that time.
 */

export type MeshRequest = { buffer: ArrayBuffer; kind: string }
export type MeshReply = { vertices: Float32Array; indices: Uint32Array } | { fault: string }

self.addEventListener('message', (event: MessageEvent<MeshRequest>) => {
  let reply: MeshReply
  try {
    reply = readModel(event.data.buffer, event.data.kind)
  } catch (error) {
    reply = { fault: error instanceof Error ? error.message : String(error) }
  }
  const moved = 'fault' in reply ? [] : [reply.vertices.buffer, reply.indices.buffer]
  self.postMessage(reply, { transfer: moved })
})
