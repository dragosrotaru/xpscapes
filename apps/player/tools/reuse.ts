import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { MAX_BYTES } from '@xpscapes/scape-core/package'
import { MAX_PROOF } from '@xpscapes/scape-core/proof'
import { borrow, audition } from '@xpscapes/scape-core/reuse'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    pin: { type: 'string' },
    proof: { type: 'string' },
    trust: { type: 'string' },
    saved: { type: 'string' },
    later: { type: 'string', multiple: true },
    save: { type: 'string' },
    into: { type: 'string' },
    preview: { type: 'string' },
  },
})
const [source, entry] = positionals
if (
  !source ||
  !entry ||
  positionals.length !== 2 ||
  (values.pin !== undefined
    ? values.proof !== undefined || values.trust !== undefined || values.saved !== undefined || values.later
    : !values.proof || !values.trust) ||
  (values.preview && !values.into)
)
  throw Error(
    'Give SOURCE.scape ENTRY with --pin DIGEST or --proof FILE --trust FILE [--saved FILE] [--later FILE…]. Use --preview FILE with --into HOST.scape.',
  )

function read(file: string, limit: number) {
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > limit) throw Error('Expected a regular file within the size limit.')
  return readFileSync(file)
}
const json = (file: string) => read(file, MAX_PROOF).toString('utf8')
const part = await borrow(
  read(source, MAX_BYTES),
  entry,
  values.pin !== undefined
    ? { pin: values.pin }
    : {
        proof: json(values.proof!),
        trust: json(values.trust!),
        saved: values.saved ? JSON.parse(json(values.saved)) : undefined,
        // The proofs of the releases after this one in its chain, the next one first.
        ...(values.later ? { later: values.later.map(json) } : {}),
      },
)
const { reference, context, signals, update } = part
const result = { reference, context, signals, update, files: [...part.files.keys()] }
const trial = values.into ? await audition(read(values.into, MAX_BYTES), part) : undefined
const { preview, ...changes } = trial ?? { preview: undefined }
if (values.preview && preview) writeFileSync(values.preview, preview.data, { flag: 'wx' })
if (values.save) writeFileSync(values.save, JSON.stringify(reference, null, 2) + '\n', { flag: 'wx' })
if (update === 'available') process.stderr.write('Update available. Audition the difference before you accept it.\n')
process.stdout.write(JSON.stringify({ ...result, ...changes, preview: preview?.id }, null, 2) + '\n')
