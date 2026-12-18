/** Export the vocabulary and grammar, or check one local provider response from standard input. */
import { parseArgs } from 'node:util'
import { grammar } from '@xpscapes/scape-core/grammar'
import { generate, stream } from '@xpscapes/scape-core/grammar/model'

const { values } = parseArgs({
  options: {
    target: { type: 'string', default: 'number' },
    schema: { type: 'boolean' },
    check: { type: 'boolean' },
  },
})
const { target } = values
if (target !== 'number' && target !== 'picture' && target !== 'synth')
  throw Error('Choose --target number, picture or synth.')
if (values.schema && values.check) throw Error('Use --schema or --check separately.')
const result = values.check
  ? await generate(
      stream(() => process.stdin),
      '',
      target,
    )
  : values.schema
    ? grammar(target).schema
    : grammar(target)
process.stdout.write(JSON.stringify(result, null, 2) + '\n')
