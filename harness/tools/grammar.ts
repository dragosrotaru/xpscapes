/** Export the vocabulary and grammar, or check one local provider response from standard input. */
import { parseArgs } from 'node:util'
import { readScape } from '../content.ts'
import { grammar } from '../src/grammar/grammar.ts'
import { generate, stream } from '../src/grammar/model.ts'

const { values } = parseArgs({
  options: {
    target: { type: 'string', default: 'number' },
    language: { type: 'string' },
    schema: { type: 'boolean' },
    check: { type: 'boolean' },
  },
})
const { target } = values
if (target !== 'number' && target !== 'picture' && target !== 'synth')
  throw Error('Choose --target number, picture or synth.')
if (values.language !== undefined && values.language !== '1' && values.language !== '2')
  throw Error('Choose --language 1 or 2.')
if (values.schema && values.check) throw Error('Use --schema or --check separately.')
const language = values.language === undefined ? readScape().language : values.language === '2' ? 2 : 1
const result = values.check
  ? await generate(
      stream(() => process.stdin),
      '',
      target,
      language,
    )
  : values.schema
    ? grammar(target, language).schema
    : grammar(target, language)
process.stdout.write(JSON.stringify(result, null, 2) + '\n')
