import { registerPlugins } from '../scape-core/src/modules/scape/_domain/plugins.ts'
import { voices } from './synthesis/voices.ts'
import { layers } from './visuals/index.ts'
import { rings } from './rings.ts'

const ringsLayer = {
  layers: {
    rings: {
      ...rings.layers!.rings!,
      capability: 'layer/rings@1',
      fallback: { mode: 'empty-rgba' as const },
    },
  },
}

export const { VOICES, LAYERS } = registerPlugins({ voices }, { layers }, ringsLayer)

export * from './signals/index.ts'
