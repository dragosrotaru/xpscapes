import { registerPlugins } from '../scape-core/src/modules/scape/_domain/plugins.ts'
import { voices } from './synthesis/voices.ts'
import { layers } from './visuals/index.ts'
import { rings } from './rings.ts'

export const { VOICES, LAYERS } = registerPlugins({ voices }, { layers }, rings)
