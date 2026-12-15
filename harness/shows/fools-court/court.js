import { frame, strike, hover, celebrate } from './troupe.js'
import { orchestra } from './music.js'
import { acts, keys, compose, answer } from './rules.js'
const $ = (s) => document.querySelector(s)
const play = $('#start'),
  cast = [...document.querySelectorAll('[data-note]')],
  guide = $('#guide'),
  beats = $('#beats')
const music = orchestra(),
  screen = new URLSearchParams(location.search).has('tv'),
  link = new BroadcastChannel('fools-court')
const cheers = [
  'Suspiciously competent.',
  'The king stopped chewing.',
  'Promoted to indoor fool.',
  'A royal toe just tapped.',
  'The lute guild is furious.',
  'One last indignity.',
]
const heckles = ['Send earplugs!', 'A pigeon objects.', 'The gong weeps.', 'Fetch a doctor!']
let screenBeat = 0,
  screenAt = 0
let mode = 'lobby',
  round = 0,
  attempts = 3,
  score = 0,
  notes = [],
  solution = [],
  cursor = 0,
  downbeat = 0,
  muted = false,
  queue = [],
  perfect = 0,
  turnAt = 0,
  timeouts = [],
  pending = false
const act = () => acts[round]
const send = (m) => {
  if (!screen) link.postMessage(m)
}
function headline(top, title, copy, below = '') {
  $('#act').textContent = top
  $('h1').textContent = title
  $('#hint').textContent = copy
  guide.textContent = below
  guide.hidden = !below
}
function hud() {
  $('#score').hidden = false
  $('#score').textContent = '♥ '.repeat(attempts) + '  ·  ' + score + ' pts'
}
function setMode(m) {
  mode = m
  document.body.classList.toggle('running', m !== 'lobby')
  play.hidden = !['lobby', 'won', 'lost'].includes(m)
  if (!play.hidden) play.textContent = m === 'lobby' ? 'Begin audition' : 'Play again'
}
function sync() {
  send({
    kind: 'state',
    beat: (music.now() - downbeat) / act().beat,
    mode,
    round,
    score,
    attempts,
    top: $('#act').textContent,
    title: $('h1').textContent,
    hint: $('#hint').textContent,
    below: guide.textContent,
    dots: [...beats.children].map((o) => o.className),
  })
}
function dots() {
  beats.replaceChildren(...notes.map(() => document.createElement('i')))
}
function mark(i, style) {
  for (const o of beats.children) o.classList.remove('now')
  if (beats.children[i]) beats.children[i].className = style
}
function perform(i, mood) {
  strike(i, mood)
  const key = cast[i]
  clearTimeout(timeouts[i])
  key.classList.remove('lit', 'wrong')
  if (mood !== 'fake') key.classList.add(mood === 'wrong' ? 'wrong' : 'lit')
  timeouts[i] = setTimeout(() => key.classList.remove('lit', 'wrong'), 300)
  send({ kind: 'strike', i, mood })
}
function schedule(at, run) {
  queue.push({ at, run })
  queue.sort((a, b) => a.at - b.at)
}
function announce(repeat = false) {
  const rule = act()
  if (!repeat) notes = compose(rule.size)
  solution = answer(notes, rule)
  cursor = 0
  perfect = 0
  setMode('intro')
  hud()
  dots()
  const title = rule.reverse
    ? 'Backwards!'
    : rule.mirror
      ? 'Mirror court'
      : rule.trick
        ? 'The hiccups'
        : round === 0
          ? 'Watch closely'
          : 'Once more'
  headline(
    'Act ' + (round + 1) + ' of 7',
    repeat ? 'Same tune again' : title,
    rule.hint,
    'Listen first  ·  Then use A S D or tap',
  )
  const beat = rule.beat
  downbeat = music.begin(beat)
  const first = downbeat + 4 * beat
  notes.forEach((i, j) => {
    const at = first + j * beat
    schedule(at - 0.085, () => music.solo(i, at))
    schedule(at, () => {
      if (j === 0) {
        setMode('listen')
        headline('Act ' + (round + 1) + ' of 7', 'Their turn', rule.hint, 'Listen')
      }
      mark(j, 'hit now')
      perform(i, 'demo')
      sync()
    })
    if (rule.trick && j % 2 === 0 && j < notes.length - 1) {
      const t = at + beat * 0.53
      schedule(t - 0.07, () => music.hiccup(t))
      schedule(t, () => perform((i + 1) % 3, 'fake'))
    }
  })
  turnAt = first + (notes.length + 1) * beat
  schedule(turnAt - beat, () => {
    setMode('answer')
    dots()
    mark(0, 'now')
    headline('Act ' + (round + 1) + ' of 7', 'Your turn', rule.hint, 'A  ·  S  ·  D     /     Tap a jester')
    sync()
  })
  for (let i = 0; i < notes.length; i++) {
    const t = turnAt + i * beat
    schedule(t - 0.06, () => music.tick(t))
    schedule(t, () => {
      if (mode === 'answer' && cursor <= i) {
        mark(cursor, 'now')
        sync()
      }
    })
  }
  sync()
}
function finish(win) {
  queue = []
  music.end()
  setMode(win ? 'won' : 'lost')
  beats.replaceChildren()
  headline(
    'Royal verdict  ·  ' + score + ' points',
    win ? 'Royal fool!' : 'Banished!',
    win ? 'The crown is yours. The salary is imaginary.' : 'You have been reassigned to the moat.',
  )
  if (win) {
    celebrate()
    send({ kind: 'confetti' })
  }
  sync()
}
function press(i) {
  if (screen || pending) return
  if (['lobby', 'lost', 'won'].includes(mode)) {
    void music.start().then(() => music.solo(i))
    perform(i, 'free')
    return
  }
  if (mode !== 'answer') return
  const t = music.now()
  if (i !== solution[cursor]) {
    queue = []
    attempts--
    hud()
    mark(cursor, 'miss')
    perform(i, 'wrong')
    setMode('oops')
    music.end()
    music.fail()
    headline(
      'The court objects',
      heckles[(round + attempts) % heckles.length],
      'You played ' + keys[i] + '. The court expected ' + keys[solution[cursor]] + '.',
      attempts ? 'Same phrase coming up' : 'Out of hearts',
    )
    schedule(t + 2.55, () => (attempts ? announce(true) : finish(false)))
    sync()
    return
  }
  music.solo(i)
  perform(i, 'good')
  mark(cursor, 'hit')
  const onBeat = Math.abs(t - (turnAt + cursor * act().beat)) <= 0.18
  perfect += Number(onBeat)
  cursor++
  score += onBeat ? 150 : 100
  hud()
  guide.textContent = onBeat ? 'Right on the beat  +150' : 'In tune  +100'
  if (cursor === solution.length) {
    queue = []
    music.end()
    music.cheer(round === acts.length - 1)
    if (round === acts.length - 1) {
      finish(true)
      return
    }
    setMode('cheer')
    headline(
      'Act ' + (round + 1) + ' passed',
      'Bravo!',
      cheers[round],
      perfect + ' beat bonuses  ·  +' + (cursor * 100 + perfect * 50) + ' points',
    )
    if (perfect === notes.length) {
      celebrate()
      send({ kind: 'confetti' })
    }
    schedule(t + 2.23, () => {
      round++
      announce()
    })
  } else mark(cursor, 'now')
  sync()
}
async function begin() {
  if (screen || pending || play.hidden) return
  pending = true
  try {
    await music.start()
    round = 0
    attempts = 3
    score = 0
    queue = []
    announce()
  } catch (e) {
    $('#error').textContent = e.message
  } finally {
    pending = false
  }
}
play.onclick = begin
cast.forEach((btn, i) => {
  btn.onpointerenter = () => hover(i, true)
  btn.onpointerleave = () => hover(i, false)
  btn.onpointerdown = (e) => {
    if (e.button === 0) {
      e.preventDefault()
      press(i)
    }
  }
  btn.onclick = (e) => {
    if (!e.detail) press(i)
  }
})
function full() {
  if (document.fullscreenElement) document.exitFullscreen()
  else document.documentElement.requestFullscreen()
}
$('#full').onclick = full
$('#audio').onclick = () => {
  muted = !muted
  music.mute(muted)
  $('#waves').setAttribute('d', muted ? 'M16 9l6 6m0-6-6 6' : 'M16 8q4 4 0 8M19 5q7 7 0 14')
  $('#audio').setAttribute('aria-label', muted ? 'Unmute music' : 'Mute music')
}
addEventListener('keydown', (e) => {
  if (e.repeat || e.altKey || e.metaKey || e.ctrlKey) return
  const k = e.key.toUpperCase(),
    i = keys.indexOf(k)
  if (i >= 0) press(i)
  if (k === 'F') full()
  if (k === 'M') $('#audio').click()
  if (e.code === 'Space') {
    e.preventDefault()
    void begin()
  }
})
link.onmessage = ({ data: m }) => {
  if (!screen) {
    if (m.kind === 'hello') sync()
    return
  }
  if (m.kind === 'strike') perform(m.i, m.mood)
  if (m.kind === 'confetti') celebrate()
  if (m.kind === 'state') {
    screenBeat = m.beat
    screenAt = performance.now() / 1000
    round = m.round
    score = m.score
    attempts = m.attempts
    setMode(m.mode)
    headline(m.top, m.title, m.hint, m.below)
    if (mode !== 'lobby') hud()
    notes = m.dots
    dots()
    m.dots.forEach((c, i) => (beats.children[i].className = c))
  }
}
if (screen) {
  document.body.classList.add('tv')
  document.body.onclick = full
  link.postMessage({ kind: 'hello' })
}
function advance() {
  const now = music.now()
  while (queue.length && queue[0].at <= now) queue.shift().run()
}
setInterval(() => {
  if (document.hidden) advance()
}, 30)
function animate(t) {
  const now = music.now()
  advance()
  const beat =
    mode === 'lobby'
      ? t / 710
      : screen
        ? screenBeat + (t / 1000 - screenAt) / act().beat
        : (now - downbeat) / act().beat
  frame(t / 1000, beat, mode === 'won' || mode === 'lost')
  requestAnimationFrame(animate)
}
requestAnimationFrame(animate)
