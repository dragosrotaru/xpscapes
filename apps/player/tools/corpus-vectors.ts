/** Export deterministic 15-branch .pal corpus test vectors + adversarial canonicalization cases (E1). */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ROOT } from '@xpscapes/scape-core/scape/content'
import { parse } from '@xpscapes/scape-core/lisp/parse'

interface CorpusEntry {
  branch: string
  path: string
  sha256: string
  bytes: number
}

interface AdversarialVector {
  id: string
  category: string
  source: string
  validLang1: boolean
  validLang2: boolean
  notes: string
}

const ADVERSARIAL_VECTORS: AdversarialVector[] = [
  {
    id: 'sci-tiny-neg-exp',
    category: 'scientific',
    source: '1e-7',
    validLang1: true,
    validLang2: true,
    notes: 'Lang 1 reads as symbol; Lang 2 reads as number 0.0000001.',
  },
  {
    id: 'sci-large-pos-exp',
    category: 'scientific',
    source: '1e+21',
    validLang1: true,
    validLang2: true,
    notes: 'Lang 1 reads as symbol; Lang 2 reads as number 1e21.',
  },
  {
    id: 'sci-signed-decimal',
    category: 'scientific',
    source: '-2.5E-4',
    validLang1: true,
    validLang2: true,
    notes: 'Uppercase E with negative mantissa and negative exponent.',
  },
  {
    id: 'sci-in-list',
    category: 'scientific',
    source: '(gain :floor 1e-6 :peak 2.5e1)',
    validLang1: true,
    validLang2: true,
    notes: 'Scientific numbers inside a keyword call expression.',
  },
  {
    id: 'num-zero',
    category: 'numeric-equivalence',
    source: '0',
    validLang1: true,
    validLang2: true,
    notes: 'Canonical zero baseline.',
  },
  {
    id: 'num-neg-zero',
    category: 'numeric-equivalence',
    source: '-0.0',
    validLang1: true,
    validLang2: true,
    notes: 'Negative zero normalization trap in CBOR/S-exp/IEEE-754.',
  },
  {
    id: 'num-leading-zero',
    category: 'numeric-equivalence',
    source: '01',
    validLang1: true,
    validLang2: true,
    notes: 'Leading zero integer vs 1 vs 1.0.',
  },
  {
    id: 'num-trailing-zero-float',
    category: 'numeric-equivalence',
    source: '1.0',
    validLang1: true,
    validLang2: true,
    notes: 'Integer-valued float vs int (dCBOR collision trap).',
  },
  {
    id: 'num-high-precision',
    category: 'numeric-equivalence',
    source: '0.123456789',
    validLang1: true,
    validLang2: true,
    notes: 'Exceeds showNumber 3-decimal rounding in Lang 1.',
  },
  {
    id: 'num-sub-thousandth',
    category: 'numeric-equivalence',
    source: '0.0004',
    validLang1: true,
    validLang2: true,
    notes: 'Rounds to 0 under 3-decimal printer; must round-trip losslessly in Lang 2.',
  },
  {
    id: 'str-plain',
    category: 'string-escapes',
    source: '"hello world"',
    validLang1: true,
    validLang2: true,
    notes: 'Basic string literal.',
  },
  {
    id: 'str-empty',
    category: 'string-escapes',
    source: '""',
    validLang1: true,
    validLang2: true,
    notes: 'Empty string literal.',
  },
  {
    id: 'str-escaped-quote',
    category: 'string-escapes',
    source: '(note "say \\"hi\\" now")',
    validLang1: true,
    validLang2: true,
    notes:
      'Lang 1 lacks escapes and silently splits into 4 tokens (M3 quote-injection hazard); Lang 2 parses 2 tokens.',
  },
  {
    id: 'str-escaped-backslash-newline',
    category: 'string-escapes',
    source: '(note "line1\\nline2\\\\end")',
    validLang1: true,
    validLang2: true,
    notes: 'Lang 1 preserves literal backslashes; Lang 2 decodes \\n and \\\\.',
  },
  {
    id: 'sym-vs-str-distinct',
    category: 'symbol-vs-string',
    source: '(pair abc "abc" :abc)',
    validLang1: true,
    validLang2: true,
    notes: 'Symbol, string and keyword must NOT collide under canonical encoding (RFC 9804 trap).',
  },
  {
    id: 'sym-dot-rest',
    category: 'symbol-vs-string',
    source: '(0 . . . 4 . . .)',
    validLang1: true,
    validLang2: true,
    notes: 'Step pattern dots must remain symbols, never floats.',
  },
  {
    id: 'unicode-nfc-vs-nfd',
    category: 'unicode',
    source: '(title "caf\u00e9" "cafe\u0301")',
    validLang1: true,
    validLang2: true,
    notes: 'Precomposed NFC vs decomposed NFD UTF-8 byte sequence handling.',
  },
  {
    id: 'unicode-emoji-cjk',
    category: 'unicode',
    source: '(label "\u97f3\u697d \u2014 \ud83c\udfb5")',
    validLang1: true,
    validLang2: true,
    notes: 'Multi-byte UTF-8 and surrogate-pair astral code points.',
  },
  {
    id: 'comments-and-whitespace',
    category: 'comments',
    source: '; leading comment\n(define x ; inline\n  42)\n',
    validLang1: true,
    validLang2: true,
    notes: 'Comments and whitespace stripped by AST canonicalization but preserved in raw sha256.',
  },
  {
    id: 'empty-list',
    category: 'comments',
    source: '()',
    validLang1: true,
    validLang2: true,
    notes: 'Empty list form.',
  },
  {
    id: 'invalid-unclosed-list',
    category: 'invalid',
    source: '(osc sine :level 0.5',
    validLang1: false,
    validLang2: false,
    notes: 'Missing closing parenthesis must reject.',
  },
  {
    id: 'invalid-extra-close',
    category: 'invalid',
    source: '(osc sine))',
    validLang1: false,
    validLang2: false,
    notes: 'Trailing closing parenthesis must reject.',
  },
  {
    id: 'invalid-unterminated-string',
    category: 'invalid',
    source: '(scape "unterminated)',
    validLang1: false,
    validLang2: false,
    notes: 'Unterminated string literal must reject.',
  },
  {
    id: 'invalid-multiple-top-level',
    category: 'invalid',
    source: '1 2',
    validLang1: false,
    validLang2: false,
    notes: 'Multiple top-level forms must reject.',
  },
]

const refs = execFileSync(
  'git',
  ['for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/remotes/origin/scape/'],
  { cwd: ROOT, encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .filter(Boolean)
  .toSorted()

const branches: Record<string, string> = {}
const blobMap = new Map<string, string>()
const entries: CorpusEntry[] = []

for (const line of refs) {
  const [branch, head] = line.split(' ')
  branches[branch!] = head!
  const files = execFileSync('git', ['ls-tree', '-r', '-z', '--name-only', head!, '--', 'scape.pal', 'content'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((f) => f.toLowerCase().endsWith('.pal'))
    .toSorted()

  for (const path of files) {
    const source = execFileSync('git', ['show', `${head}:${path}`], { cwd: ROOT, encoding: 'utf8' })
    // Validate every real corpus entry parses cleanly under language 1.
    parse(source)
    const sha256 = createHash('sha256').update(source, 'utf8').digest('hex')
    if (!blobMap.has(sha256)) blobMap.set(sha256, source)
    entries.push({
      branch: branch!,
      path,
      sha256,
      bytes: Buffer.byteLength(source, 'utf8'),
    })
  }
}

const sortedBlobs: Record<string, string> = {}
for (const key of [...blobMap.keys()].toSorted()) sortedBlobs[key] = blobMap.get(key)!

const outPath = join(ROOT, 'packages', 'scape-core', 'test-vectors', 'pal-corpus-v1.json')
const payload = {
  version: 1 as const,
  branchCount: refs.length,
  entryCount: entries.length,
  uniqueBlobCount: blobMap.size,
  branches,
  blobs: sortedBlobs,
  entries,
  adversarial: ADVERSARIAL_VECTORS,
}
if (process.argv.includes('--verify')) {
  const existing = JSON.parse(readFileSync(outPath, 'utf8')) as typeof payload
  const pinnedBranches = Object.entries(existing.branches).toSorted(([a], [b]) => a.localeCompare(b))
  const expectedEntries: CorpusEntry[] = []
  for (const [branch, commit] of pinnedBranches) {
    const files = execFileSync('git', ['ls-tree', '-r', '-z', '--name-only', commit, '--', 'scape.pal', 'content'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\0')
      .filter((f) => f.toLowerCase().endsWith('.pal'))
      .toSorted()
    for (const path of files) {
      const source = execFileSync('git', ['show', `${commit}:${path}`], { cwd: ROOT, encoding: 'utf8' })
      const sha256 = createHash('sha256').update(source, 'utf8').digest('hex')
      if (existing.blobs[sha256] !== source) throw Error(`Blob content mismatch for ${branch}:${path} (${commit})`)
      expectedEntries.push({ branch, path, sha256, bytes: Buffer.byteLength(source, 'utf8') })
    }
  }
  if (JSON.stringify(expectedEntries) !== JSON.stringify(existing.entries))
    throw Error('Pinned branch entries do not match pal-corpus-v1.json')
  process.stdout.write(
    JSON.stringify({ ok: true, verifiedBranches: pinnedBranches.length, verifiedEntries: expectedEntries.length }) +
      '\n',
  )
} else {
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n')
  process.stdout.write(
    JSON.stringify(
      {
        wrote: outPath,
        branchCount: payload.branchCount,
        entryCount: payload.entryCount,
        uniqueBlobCount: payload.uniqueBlobCount,
        adversarialCount: payload.adversarial.length,
      },
      null,
      2,
    ) + '\n',
  )
}
