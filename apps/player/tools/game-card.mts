import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Draws the card of a text game as an SVG file, for the layer `(image game/card)` of a Scape.
 * A game master (a person or an agent) keeps the state of the game in a JSON file and runs this tool after
 * each change. The Scape that plays then shows the new card with no reload.
 *
 *   node apps/player/tools/game-card.mts content/game/state.json content/game/card.svg
 */

/** The state of the game that the card shows. Each field is optional: a card with only a title is valid. */
type State = {
  /** The name of the game, in the top left corner. */
  title?: string
  /** A short line under the title: the day, the place. */
  where?: string
  /** How far the party is, and how far the trail goes, in miles. They draw the trail line. */
  miles?: number
  total?: number
  /** The names of the stops on the trail line, from the start to the end. */
  stops?: string[]
  /** Up to five supplies, each 0 to 100. A value under 25 shows in red. */
  stats?: Record<string, number>
  /** The party. `ok: false` is a person who is sick, hurt or gone. */
  party?: { name: string; ok: boolean; note?: string }[]
  /** One line on what the last choice did. It shows in a banner over the story. */
  result?: string
  /** The story of this turn. The tool breaks it into lines. About 420 characters fit. */
  text?: string
  /** Up to four choices. About 95 characters each fit with three choices, about 65 with four. */
  choices?: string[]
  /** Shown in place of the choices at the end of the game. */
  ending?: string
}

const WIDTH = 1600
const HEIGHT = 900
const INK = '#2b1608'
const RED = '#8a2a12'
const PAPER = '#f0dcae'
const GOLD = '#d98a2b'
const FONT = "Rockwell, 'American Typewriter', Georgia, serif"

function escape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Breaks a text into lines of `width` characters or less, at the spaces. No more than `most` lines. */
function wrap(text: string, width: number, most: number): string[] {
  const rows: string[] = []
  let line = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      rows.push(line)
      line = word
    } else {
      line = line ? `${line} ${word}` : word
    }
  }
  if (line) rows.push(line)
  if (rows.length > most) {
    rows.length = most
    rows[most - 1] = `${rows[most - 1]!.slice(0, width - 1)}…`
  }
  return rows
}

function lines(x: number, y: number, size: number, rows: string[], more = ''): string {
  const spans = rows.map((row, i) => `<tspan x="${x}" dy="${i === 0 ? 0 : size * 1.28}">${escape(row)}</tspan>`)
  return `<text x="${x}" y="${y}" font-size="${size}" ${more}>${spans.join('')}</text>`
}

function draw(state: State): string {
  const out: string[] = []
  const stats = Object.entries(state.stats ?? {}).slice(0, 5)
  const party = (state.party ?? []).slice(0, 6)

  // The top band: the title, the trail line, the supplies.
  out.push(
    `<rect x="24" y="20" width="${WIDTH - 48}" height="150" rx="14" fill="${INK}" fill-opacity="0.82" stroke="${GOLD}" stroke-width="3"/>`,
  )
  out.push(
    `<text x="54" y="78" font-size="46" font-weight="bold" fill="${PAPER}" letter-spacing="3">${escape((state.title ?? '').toUpperCase())}</text>`,
  )
  out.push(`<text x="56" y="122" font-size="27" fill="${GOLD}">${escape(state.where ?? '')}</text>`)
  party.forEach((person, i) => {
    const text = `${person.ok ? '●' : '✕'} ${person.name}${person.note ? ` (${person.note})` : ''}`
    out.push(
      `<text x="${56 + i * 175}" y="156" font-size="20" fill="${person.ok ? PAPER : '#e0633a'}">${escape(text)}</text>`,
    )
  })

  // The trail line, with one mark for each stop and a wagon where the party is.
  if (state.total && state.total > 0) {
    const [left, right, y] = [700, 1010, 78]
    const done = Math.min(1, Math.max(0, (state.miles ?? 0) / state.total))
    out.push(
      `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="${PAPER}" stroke-opacity="0.4" stroke-width="6" stroke-linecap="round" stroke-dasharray="2 14"/>`,
    )
    out.push(
      `<line x1="${left}" y1="${y}" x2="${left + (right - left) * done}" y2="${y}" stroke="${GOLD}" stroke-width="6" stroke-linecap="round"/>`,
    )
    const stops = state.stops ?? []
    stops.forEach((stop, i) => {
      const x = left + ((right - left) * i) / Math.max(1, stops.length - 1)
      out.push(`<circle cx="${x}" cy="${y}" r="7" fill="${PAPER}"/>`)
      if (i === 0 || i === stops.length - 1) {
        // The names of the two ends go outside the line, so the wagon does not cover them.
        const [at, anchor] = i === 0 ? [left - 16, 'end'] : [right + 16, 'start']
        out.push(
          `<text x="${at}" y="${y + 6}" font-size="18" fill="${PAPER}" text-anchor="${anchor}">${escape(stop)}</text>`,
        )
      }
    })
    const wagon = left + (right - left) * done
    out.push(
      `<g transform="translate(${wagon} ${y})"><path d="M-22 -8 h44 v-16 q-22 -14 -44 0 z" fill="${PAPER}"/><rect x="-24" y="-8" width="48" height="8" fill="${GOLD}"/><circle cx="-13" cy="5" r="8" fill="none" stroke="${PAPER}" stroke-width="3"/><circle cx="13" cy="5" r="8" fill="none" stroke="${PAPER}" stroke-width="3"/></g>`,
    )
    out.push(
      `<text x="${(left + right) / 2}" y="${y + 42}" font-size="22" fill="${PAPER}" text-anchor="middle">${Math.round(state.miles ?? 0)} of ${Math.round(state.total)} miles</text>`,
    )
  }

  // The supplies: one bar for each.
  stats.forEach(([name, value], i) => {
    const x = 1150
    const y = 46 + i * 26
    const amount = Math.min(100, Math.max(0, value))
    out.push(`<text x="${x}" y="${y + 6}" font-size="20" fill="${PAPER}">${escape(name)}</text>`)
    out.push(`<rect x="${x + 110}" y="${y - 9}" width="250" height="16" rx="8" fill="${PAPER}" fill-opacity="0.2"/>`)
    out.push(
      `<rect x="${x + 110}" y="${y - 9}" width="${amount * 2.5}" height="16" rx="8" fill="${amount < 25 ? '#e0452a' : GOLD}"/>`,
    )
    out.push(`<text x="${x + 372}" y="${y + 6}" font-size="20" fill="${PAPER}">${Math.round(amount)}</text>`)
  })

  // The paper at the bottom: the story on the left, the choices on the right.
  const top = 500
  out.push(
    `<rect x="24" y="${top}" width="${WIDTH - 48}" height="${HEIGHT - top - 20}" rx="14" fill="${PAPER}" fill-opacity="0.93" stroke="${INK}" stroke-width="4"/>`,
  )
  out.push(
    `<rect x="36" y="${top + 12}" width="${WIDTH - 72}" height="${HEIGHT - top - 44}" rx="8" fill="none" stroke="${INK}" stroke-opacity="0.5" stroke-width="1.5"/>`,
  )
  if (state.result) {
    out.push(
      `<rect x="64" y="${top - 34}" width="${Math.min(1470, 60 + state.result.length * 14.5)}" height="50" rx="8" fill="${RED}"/>`,
    )
    out.push(
      `<text x="88" y="${top}" font-size="26" fill="${PAPER}" font-style="italic">${escape(state.result.slice(0, 96))}</text>`,
    )
  }
  out.push(lines(70, top + 74, 31, wrap(state.text ?? '', 54, 8), `fill="${INK}"`))
  out.push(
    `<line x1="990" y1="${top + 36}" x2="990" y2="${HEIGHT - 56}" stroke="${INK}" stroke-opacity="0.35" stroke-width="2"/>`,
  )
  if (state.ending) {
    out.push(lines(1030, top + 100, 44, wrap(state.ending, 21, 5), `fill="${RED}" font-weight="bold"`))
  } else {
    const choices = (state.choices ?? []).slice(0, 4)
    const step = choices.length > 3 ? 84 : 108
    choices.forEach((choice, i) => {
      const y = top + 70 + i * step
      out.push(`<circle cx="1046" cy="${y - 9}" r="23" fill="${RED}"/>`)
      out.push(
        `<text x="1046" y="${y}" font-size="28" font-weight="bold" fill="${PAPER}" text-anchor="middle">${'ABCD'[i]}</text>`,
      )
      out.push(lines(1086, y, 25, wrap(choice, 34, choices.length > 3 ? 2 : 3), `fill="${INK}"`))
    })
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT}">\n${out.join('\n')}\n</svg>\n`
}

const [statePath, cardPath] = process.argv.slice(2)
if (!statePath || !cardPath) {
  process.stderr.write('Use: node apps/player/tools/game-card.mts <state.json> <card.svg>\n')
  process.exit(1)
}
const state = JSON.parse(readFileSync(statePath, 'utf8')) as State
mkdirSync(dirname(cardPath), { recursive: true })
writeFileSync(cardPath, draw(state))
process.stdout.write(`Wrote ${cardPath}\n`)
