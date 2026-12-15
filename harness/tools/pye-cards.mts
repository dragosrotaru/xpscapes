/**
 * Draws the text cards of the show `prove-you-exist`: the chapter titles and the screens of the game show.
 * Each card is an SVG of 1536 by 864 with a clear background, so `(zoom 2 (image card/<name>))` fills the screen.
 * The words come from the novel "Prove You Exist".
 *
 *   node harness/tools/pye-cards.mts harness/shows/prove-you-exist/card
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const W = 1536
const H = 864

const SERIF = "Didot, 'Bodoni 72', serif"
const ITALIC = "Baskerville, 'Bodoni 72', serif"
const SHOW = "'Futura Condensed ExtraBold', 'Futura-CondensedExtraBold', 'Avenir Next Condensed', Impact, sans-serif"
const HAND = "'Bradley Hand', Noteworthy, cursive"
const MONO = "Menlo, 'Courier New', monospace"

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

type Line = {
  text: string
  y: number
  size: number
  font?: string
  x?: number
  fill?: string
  spacing?: number
  weight?: string | number
  italic?: boolean
  anchor?: 'start' | 'middle' | 'end'
  glow?: boolean
  stretch?: string
}

function line(l: Line): string {
  const attrs = [
    `x="${l.x ?? W / 2}"`,
    `y="${l.y}"`,
    `font-family="${l.font ?? SHOW}"`,
    `font-size="${l.size}"`,
    `fill="${l.fill ?? '#fff'}"`,
    `text-anchor="${l.anchor ?? 'middle'}"`,
    `letter-spacing="${l.spacing ?? 0}"`,
    l.weight === undefined ? '' : `font-weight="${l.weight}"`,
    l.italic ? 'font-style="italic"' : '',
    l.stretch ? `font-stretch="${l.stretch}"` : '',
    l.glow ? 'filter="url(#glow)"' : '',
  ]
  return `<text ${attrs.filter(Boolean).join(' ')}>${esc(l.text)}</text>`
}

const DEFS = `<defs>
  <filter id="glow" x="-20%" y="-50%" width="140%" height="200%">
    <feGaussianBlur in="SourceGraphic" stdDeviation="7" result="blur"/>
    <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="soft"><feGaussianBlur stdDeviation="2"/></filter>
</defs>`

function svg(body: string, width = W, height = H): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
${DEFS}
${body}
</svg>
`
}

/** A chapter title: the number in small spaced capitals, the title, a thin rule and one line of the chapter. */
function chapter(number: string, title: string, quote: string, titleSize = 150): string {
  return svg(
    [
      line({ text: number, y: 300, size: 30, font: SERIF, spacing: 18 }),
      line({ text: title, y: 300 + 40 + titleSize * 0.8, size: titleSize, font: SERIF, spacing: 8 }),
      `<rect x="${W / 2 - 90}" y="${390 + titleSize * 0.8}" width="180" height="2" fill="#fff" opacity="0.7"/>`,
      line({ text: quote, y: 470 + titleSize * 0.8, size: 38, font: ITALIC, italic: true, fill: '#f3ece2' }),
    ].join('\n'),
  )
}

/** A screen of the game show: lines of bold condensed capitals with a glow. */
function screen(lines: Line[]): string {
  return svg(lines.map((l) => line({ glow: true, ...l })).join('\n'))
}

const cards: Record<string, string> = {
  // TUESDAY
  'ch1-tuesday': chapter(
    'CHAPTER ONE',
    'TUESDAY',
    'The first time I meet Host, he is driving a forklift through the temple of Aphrodite.',
  ),
  journal: svg(
    `<g transform="rotate(-4 768 432)">
${['FORKLIFT.', 'TEMPLE.', 'HOST.', 'PASSAGE.', 'THURSDAY.']
  .map((word, i) =>
    line({ text: word, x: 560, y: 230 + i * 105, size: 84, font: HAND, anchor: 'start', fill: '#f6f0e6' }),
  )
  .join('\n')}
<path d="M555 678 C 700 672, 860 684, 1000 676" stroke="#f6f0e6" stroke-width="5" fill="none" stroke-linecap="round"/>
<path d="M565 696 C 710 690, 850 700, 990 694" stroke="#f6f0e6" stroke-width="4" fill="none" stroke-linecap="round"/>
</g>`,
  ),

  // APOPHENIA
  'ch2-apophenia': chapter('CHAPTER TWO', 'APOPHENIA', 'Science has clarified nothing.'),
  metadata: svg(
    [
      `<rect x="420" y="250" width="696" height="300" rx="14" fill="#0b0b10" fill-opacity="0.72" stroke="#fff" stroke-opacity="0.35"/>`,
      line({ text: 'DEVICE: —', x: 470, y: 340, size: 44, font: MONO, anchor: 'start' }),
      line({ text: 'LOCATION: —', x: 470, y: 420, size: 44, font: MONO, anchor: 'start' }),
      line({ text: 'CREATION DATE: THURSDAY', x: 470, y: 500, size: 44, font: MONO, anchor: 'start', fill: '#ffd36b' }),
    ].join('\n'),
  ),

  // DELIVERED
  'ch3-delivered': chapter('CHAPTER THREE', 'DELIVERED', 'A thick cream envelope with no stamp.'),
  invitation: svg(
    `<g transform="rotate(2 768 432)">
<rect x="418" y="92" width="700" height="680" fill="#efe6d2"/>
<rect x="440" y="114" width="656" height="636" fill="none" stroke="#6b5a3a" stroke-width="2"/>
${[
  { text: 'CONQUEST', y: 250, size: 80, spacing: 8 },
  { text: 'ONE CONTESTANT', y: 350, size: 34, spacing: 5 },
  { text: 'ONE HOST', y: 410, size: 34, spacing: 5 },
  { text: 'SIX ROUNDS', y: 470, size: 34, spacing: 5 },
  { text: 'WINNER KEEPS THE WORLD', y: 560, size: 32, spacing: 3 },
  { text: 'TONIGHT.', y: 680, size: 30, spacing: 8 },
]
  .map((l) => line({ ...l, x: 768, font: SERIF, fill: '#1d150b' }))
  .join('\n')}
</g>`,
  ),
  polaroid: svg(
    `<g>
<path fill-rule="evenodd" fill="#f4f1ea" d="M478 60 H1058 V820 H478 Z M512 94 V640 H1024 V94 Z"/>
${line({ text: 'TOLD YOU THURSDAY.', y: 742, size: 42, font: HAND, fill: '#1a1a1a' })}
</g>`,
  ),

  // NOTHING TO DECLARE
  'ch4-declare': chapter('CHAPTER FOUR', 'NOTHING TO DECLARE', '“Anything to declare?”', 100),
  billboard: screen([
    { text: 'YOU DESERVE', y: 400, size: 190, spacing: 6 },
    { text: 'TO BE SEEN.', y: 600, size: 190, spacing: 6 },
  ]),

  // TALENT
  'ch5-talent': chapter('CHAPTER FIVE', 'TALENT', 'i’m here'),
  'talent-hold': svg(
    `<g transform="rotate(-2 768 432)">
<rect x="468" y="268" width="600" height="328" fill="#f7f7f2"/>
${line({ text: 'TALENT', y: 410, size: 130, fill: '#111', spacing: 8 })}
${line({ text: 'HOLD', y: 540, size: 130, fill: '#111', spacing: 8 })}
</g>`,
  ),

  // VERIFIED: round one
  'round-one': screen([
    { text: 'ROUND ONE', y: 330, size: 80, spacing: 30, fill: '#ffe8f6' },
    { text: 'PROVE YOU EXIST', y: 520, size: 170, spacing: 4 },
  ]),
  score: screen([
    { text: 'MARA', x: 300, y: 380, size: 110, anchor: 'start', spacing: 6 },
    { text: 'REAL', x: 300, y: 470, size: 60, anchor: 'start', spacing: 14, fill: '#9ff5ff' },
    { text: '%', x: 940, y: 530, size: 190, anchor: 'start' },
    { text: 'VERIFICATION THRESHOLD: 51%', y: 760, size: 54, spacing: 6, fill: '#ffd6ee' },
  ]),
  mara: svg(
    [
      line({ text: 'SELECT YOUR MARA', y: 140, size: 96, spacing: 10, glow: true }),
      ...['THE MYSTIC', 'THE SKEPTIC', 'THE GRIFTER', 'THE GOOD FEMINIST', 'THE COOL GIRL'].map((name, i) =>
        line({ text: name, x: (W / 5) * (i + 0.5), y: 780, size: name.length > 12 ? 31 : 42, spacing: 1, glow: true }),
      ),
    ].join('\n'),
  ),
  headline: svg(
    [
      `<rect x="0" y="640" width="${W}" height="120" fill="#c8102e"/>`,
      `<rect x="0" y="760" width="${W}" height="44" fill="#111"/>`,
      line({ text: 'MARA APPEARS WITH CONTROVERSIAL COMEDIAN', y: 722, size: 64, spacing: 2 }),
      line({ text: 'ASSOCIATION: HOST     PROXIMITY: 6FT (1.8M IN CANADIAN)', y: 792, size: 28, font: MONO }),
    ].join('\n'),
  ),
  verified: svg(
    `<g transform="rotate(-8 768 432)">
<rect x="368" y="292" width="800" height="280" rx="26" fill="none" stroke="#7dffb2" stroke-width="16"/>
${line({ text: 'VERIFIED', y: 495, size: 170, fill: '#7dffb2', spacing: 12, glow: true })}
</g>`,
  ),

  // AFTERCARE
  'ch7-aftercare': chapter('CHAPTER SEVEN', 'AFTERCARE', '“Keep it going, please.”'),
  signs: svg(
    ['APPLAUD', 'LAUGH', 'ENCOURAGE', 'ACT NATURALLY']
      .map((word, i) => {
        const x = 96 + i * 348
        return `<rect x="${x}" y="372" width="300" height="120" rx="10" fill="#3a0008" stroke="#ff3347" stroke-width="5"/>
${line({ text: word, x: x + 150, y: 450, size: word.length > 9 ? 28 : word.length > 6 ? 36 : 44, spacing: 2, fill: '#ffd9dd', glow: true })}`
      })
      .join('\n'),
  ),

  // HOME: round two
  'round-two': svg(
    [
      line({ text: 'ROUND TWO', y: 300, size: 80, spacing: 30, fill: '#fff1f8', glow: true }),
      `<path d="M560 420 L768 300 L976 420" stroke="#fff" stroke-width="14" fill="none" stroke-linejoin="round" filter="url(#glow)"/>`,
      line({ text: 'HOME', y: 600, size: 230, spacing: 20, glow: true }),
    ].join('\n'),
  ),
  house: screen([
    { text: 'WOULD YOU WANT TO STAY IN THIS HOME?', y: 170, size: 58, spacing: 2 },
    { text: 'HOUSE', x: 300, y: 470, size: 90, anchor: 'start', spacing: 6, fill: '#ffe6f2' },
    { text: '%', x: 940, y: 530, size: 190, anchor: 'start' },
    { text: 'HOUSE MUST FINISH AT 51% OR HIGHER', y: 760, size: 50, spacing: 5, fill: '#c9fff0' },
  ]),
  'sweet-home': svg(
    line({ text: 'HOME SWEET HOME!', y: 470, size: 116, font: HAND, fill: '#ffd1e6', glow: true, weight: 'bold' }),
  ),

  // PRIMARY AUTHORITY
  'ch9-authority': chapter('CHAPTER NINE', 'PRIMARY AUTHORITY', 'By 4:15, HOME is already becoming garbage.', 104),
  vacancy: svg(
    [
      line({ text: 'HUMANITY HAS A VACANCY.', y: 250, size: 92, font: SERIF, spacing: 6, glow: true }),
      line({ text: 'GOD IS DEAD.', y: 470, size: 150, font: SERIF, spacing: 10, glow: true }),
      line({ text: 'PLEASE CHOOSE A REPLACEMENT.', y: 670, size: 74, font: SERIF, spacing: 6, glow: true }),
    ].join('\n'),
  ),
  authorities: svg(
    [
      line({ text: 'SELECT PRIMARY AUTHORITY', y: 120, size: 50, spacing: 12, fill: '#ffe3b0', glow: true }),
      ...['SELF', 'LOVE', 'REASON', 'MARKET', 'TRANSCENDENCE', 'OTHER'].map((word, i) =>
        line({ text: word, y: 225 + i * 108, size: 78, spacing: 8, font: SERIF }),
      ),
    ].join('\n'),
  ),
  certified: screen([
    { text: 'PRIMARY AUTHORITY:', y: 360, size: 70, spacing: 10, fill: '#ffe3b0' },
    { text: 'CONQUEST', y: 560, size: 220, spacing: 14 },
    { text: 'CERTIFIED', y: 700, size: 60, spacing: 30, fill: '#ffe3b0' },
  ]),

  // OFF AIR
  'ch10-offair': chapter('CHAPTER TEN', 'OFF AIR', 'Somebody is pounding into my door.'),
  live: svg(
    [
      `<rect x="60" y="56" width="430" height="72" rx="10" fill="#d0021b"/>`,
      `<circle cx="104" cy="92" r="14" fill="#fff"/>`,
      line({ text: 'CONQUEST LIVE', x: 134, y: 110, size: 46, anchor: 'start', spacing: 3 }),
      line({ text: '184,809 WATCHING', x: 1476, y: 108, size: 44, anchor: 'end', font: MONO }),
      `<rect x="1006" y="430" width="480" height="380" rx="12" fill="#000" fill-opacity="0.6"/>`,
      ...[
        ['weepingangel33', 'where is mara'],
        ['mike_042', 'HOST???'],
        ['governmentcheeze', 'why am I watching this'],
      ].flatMap(([who, what], i) => [
        line({ text: who!, x: 1030, y: 490 + i * 110, size: 28, font: MONO, anchor: 'start', fill: '#9fe7ff' }),
        line({ text: what!, x: 1030, y: 532 + i * 110, size: 32, font: MONO, anchor: 'start' }),
      ]),
    ].join('\n'),
  ),

  // JUST CAUSE
  'ch11-justcause': chapter('CHAPTER ELEVEN', 'JUST CAUSE', '“Welcome to American justice.”'),
  sentence: screen([
    { text: 'SENTENCE FIRST.', y: 380, size: 180, spacing: 6 },
    { text: 'TRIAL SECOND.', y: 590, size: 180, spacing: 6 },
  ]),
  verdicts: svg(
    [
      ...['FORGIVE.', 'PUNISH.', 'DESTROY.'].map((word, i) =>
        line({ text: word, x: (W / 3) * (i + 0.5), y: 470, size: 104, spacing: 4, glow: true }),
      ),
      line({ text: 'NO REVISED VERDICTS.', y: 720, size: 46, spacing: 16, fill: '#ffb3b3', glow: true }),
    ].join('\n'),
  ),
  locked: svg(
    `<g transform="rotate(6 768 432)">
<rect x="248" y="302" width="1040" height="260" fill="none" stroke="#ff2b2b" stroke-width="18"/>
${line({ text: 'VERDICTS LOCKED.', y: 476, size: 104, fill: '#ff2b2b', spacing: 8 })}
</g>`,
  ),

  // HUMAN RESOURCES
  'ch12-resources': chapter(
    'CHAPTER TWELVE',
    'HUMAN RESOURCES',
    'The production phone vibrates against my pillow.',
    104,
  ),
  alerts: svg(
    [
      line({ text: 'UNAUTHORIZED REST DETECTED.', y: 250, size: 60, font: MONO, fill: '#ff9b9b' }),
      line({ text: 'COVERAGE TRANSFER COMPLETE.', y: 480, size: 60, font: MONO }),
      line({ text: 'HOST — REST AUTHORIZED.', y: 640, size: 60, font: MONO, fill: '#b8e6ff' }),
    ].join('\n'),
  ),

  // FREE TO PLAY
  'ch13-freeplay': chapter('CHAPTER THIRTEEN', 'FREE TO PLAY', 'UNAUTHORISED REST DETECTED.', 140),
  upward: screen([
    { text: 'CREATOR PARTNERSHIP CAMPAIGN', y: 250, size: 54, spacing: 8, fill: '#ffe08a' },
    { text: 'UPWARD MOBILITY', y: 460, size: 150, spacing: 4 },
    { text: 'PARTNERSHIP APPROVED   ·   ESTATE +250', y: 640, size: 54, spacing: 6, fill: '#ffe08a' },
  ]),
  'grand-opening': screen([
    { text: 'GRAND OPENING', y: 360, size: 160, spacing: 6 },
    { text: 'AUDIENCE EVENT', y: 520, size: 90, spacing: 24, fill: '#ffe08a' },
    { text: 'WINNER KEEPS THE WORLD', y: 700, size: 56, spacing: 14 },
  ]),

  // The end: the temple again
  title: svg(
    [
      line({ text: 'PROVE YOU EXIST', y: 470, size: 112, font: SERIF, spacing: 10 }),
      `<rect x="${W / 2 - 120}" y="530" width="240" height="2" fill="#fff" opacity="0.7"/>`,
      line({ text: '0/6', y: 640, size: 60, font: HAND, fill: '#f6f0e6' }),
    ].join('\n'),
  ),
}

/**
 * The digits 0 to 9 in one column, for a score that the picture writes: each digit is one tenth of the
 * height. `(move 0 n (zoom z (image card/digits)))` picks a digit, and a fade on `y` hides the others.
 */
const DIGIT_W = 110
const DIGIT_H = 150
cards.digits = svg(
  Array.from({ length: 10 }, (_, d) =>
    line({ text: String(d), x: DIGIT_W / 2, y: d * DIGIT_H + DIGIT_H * 0.86, size: 172, glow: false }),
  ).join('\n'),
  DIGIT_W,
  DIGIT_H * 10,
)

const out = process.argv[2]
if (!out) {
  process.stderr.write('Give the folder for the cards.\n')
  process.exit(1)
}
mkdirSync(out, { recursive: true })
for (const [name, text] of Object.entries(cards)) writeFileSync(join(out, `${name}.svg`), text)
process.stdout.write(`${Object.keys(cards).length} cards in ${out}\n`)
