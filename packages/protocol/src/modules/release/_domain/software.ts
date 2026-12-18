export type SoftwareArtifact = {
  readonly id: string
  readonly platform: string
  readonly filename: string
  readonly sha256: string
  readonly bytes: number
}

export type SoftwareRelease = {
  readonly v: 1
  readonly kind: 'software-release'
  readonly sequence: number
  readonly product: string
  readonly version: string
  readonly issued: string
  readonly artifacts: readonly SoftwareArtifact[]
}

const name = /^[a-z0-9][a-z0-9._-]{0,63}$/
const version = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/
const filename = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,198}[a-zA-Z0-9]$/
const digest = /^sha256:[0-9a-f]{64}$/

function fields(raw: unknown, keys: string[]) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(raw, key))
  )
    throw Error('Unexpected software release fields.')
  return raw as Record<string, unknown>
}

function readArtifact(input: unknown): SoftwareArtifact {
  const {
    id,
    platform,
    filename: file,
    sha256,
    bytes,
  } = fields(input, ['id', 'platform', 'filename', 'sha256', 'bytes'])
  if (
    typeof id !== 'string' ||
    !name.test(id) ||
    typeof platform !== 'string' ||
    !name.test(platform) ||
    typeof file !== 'string' ||
    !filename.test(file) ||
    typeof sha256 !== 'string' ||
    !digest.test(sha256) ||
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0
  )
    throw Error('Invalid software artifact.')
  return { id, platform, filename: file, sha256, bytes }
}

/** Convert the CLI build index. Never copy a command or a download address into the signed file list. */
export function cliArtifact(index: {
  name: string
  version: string
  file: string
  bytes: number
  sha256: string
}): SoftwareArtifact {
  if (
    index.name !== 'xpscapes-cli' ||
    typeof index.version !== 'string' ||
    index.version.length > 80 ||
    !version.test(index.version) ||
    index.file !== 'xpscapes-cli-' + index.version + '.tgz' ||
    typeof index.sha256 !== 'string'
  )
    throw Error('Invalid CLI release name or digest.')
  return readArtifact({
    id: 'cli',
    platform: 'node',
    filename: index.file,
    sha256: 'sha256:' + index.sha256,
    bytes: index.bytes,
  })
}

/** Call only after verifying the enclosing release. The project's name and sequence come from its signed bytes. */
export function readSoftwareFile(
  file: Uint8Array | undefined,
  release: { project: string; sequence: number },
  now: Date,
): SoftwareRelease {
  if (!file || file.byteLength > 65536) throw Error('Missing or oversized statements/software.json.')
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file))
  } catch (cause) {
    throw Error('Malformed statements/software.json.', { cause })
  }
  const {
    v,
    kind,
    sequence,
    product,
    version: tag,
    issued,
    artifacts,
  } = fields(raw, ['v', 'kind', 'sequence', 'product', 'version', 'issued', 'artifacts'])
  if (
    v !== 1 ||
    kind !== 'software-release' ||
    typeof product !== 'string' ||
    !name.test(product) ||
    typeof tag !== 'string' ||
    tag.length > 80 ||
    !version.test(tag)
  )
    throw Error('Invalid software product or version.')
  if (
    release.project !== 'software:' + product ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0 ||
    sequence !== release.sequence
  )
    throw Error('The software description does not match the signed project and sequence.')
  if (
    typeof issued !== 'string' ||
    !Number.isFinite(Date.parse(issued)) ||
    new Date(issued).toISOString() !== issued ||
    !Number.isFinite(now.getTime()) ||
    Date.parse(issued) > now.getTime() + 15 * 60 * 1000
  )
    throw Error('Invalid software issue date. Use a UTC timestamp with milliseconds and check your clock.')
  if (!Array.isArray(artifacts) || !artifacts.length || artifacts.length > 64)
    throw Error('Expected 1 to 64 software artifacts.')
  const files = artifacts.map(readArtifact)
  if (
    new Set(files.map((entry) => entry.id)).size !== files.length ||
    new Set(files.map((entry) => entry.filename.toLowerCase())).size !== files.length
  )
    throw Error('Duplicate software artifact ID or filename.')
  if (product === 'xpscapes-cli') {
    const cli = files.find((entry) => entry.id === 'cli')
    if (!cli || cli.platform !== 'node' || cli.filename !== 'xpscapes-cli-' + tag + '.tgz')
      throw Error('The CLI archive does not match the software version.')
  }
  return { v, kind, sequence, product, version: tag, issued, artifacts: files }
}
