/** Optional real inference drill. Use synthetic prompts with the installed on-device model only. */
import { strictEqual } from 'node:assert'
import { appleModel } from '@xpscapes/scape-core/grammar/apple'
import { generate } from '@xpscapes/scape-core/grammar/model'

const cases = [
  ['synth', 'Make a pure sine wave at level 0.5.', '(synth (osc sine :level 0.5))'],
  ['picture', 'Make the mist layer follow the kick. Use kick as its amount.', '(stack (mist kick))'],
  ['number', 'Apply the sin operation to the bars signal.', '(sin bars)'],
] as const
const model = appleModel()
for (const [target, prompt, expected] of cases) {
  const result = await generate(model, prompt, target, 2)
  process.stdout.write(JSON.stringify({ model: 'SystemLanguageModel.default', prompt, ...result }) + '\n')
  strictEqual(result.source, expected)
}
