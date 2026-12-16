const $ = (id) => document.getElementById(id),
  form = $('reply'),
  input = $('input'),
  transcript = $('transcript'),
  room = $('room')
let count = 0,
  stage = 0,
  voiceOn = true,
  captions = true,
  voices = [],
  selectedVoice = localStorage.getItem('lastbroadcast-voice') || '',
  busy = false
const memory = { gaveName: false, askedSignal: false, saidNo: false, trust: 0 }
const chapters = [
  {
    lines: [
      'You came. I told the woman at the counter you would. She said, ‘Milo, you don’t know anybody.’ Which was rude, because I was standing right there.',
      'I’ve got the back room until the mall cops make their second lap. Sit down. Don’t sit on the red X. It’s not a trap. It’s a measurement.',
    ],
  },
  {
    lines: [
      'Okay, before you ask, yes, the radio said your name. Not your whole name. The one I called you when we were fourteen and stole that traffic cone.',
      'No, I’m not telling you what the name was. You have to tell me. I need to know if the voice was using the old file or the new one.',
    ],
  },
  {
    lines: [
      'That’s what I thought. The tape has a blank where your answer should be. Three seconds of room tone. Then the mall makes the sound the elevator made the night we got locked in.',
      'You remember the elevator. You remember me saying there was somebody in the ceiling. You remember me being wrong about the ceiling.',
    ],
  },
  {
    lines: [
      'I found the cassette behind the mirror. My voice is on it. Your voice is on it. Then there’s another voice that sounds exactly like me, except it says the thing I didn’t say.',
      'The message is for you. I’m not going to play it until you tell me what you said in the elevator. I’ve been carrying the wrong version for twenty-two years.',
    ],
  },
  {
    lines: [
      'There. That’s the part I couldn’t remember. The tape doesn’t prove the mall is alive. It proves I let you take the blame for the voice in the ceiling.',
      'I thought if we called it a ghost, it wouldn’t be my brother. I think I made the ghost out of the part of me that knew.',
      'Listen. They’re announcing closing time. This place has been closed since 2009.',
    ],
  },
]
const pools = {
  signal: [
    'The station number is our birthday. Not the date. The frequency. You can divide it by the number of letters in your old nickname and get the hour the elevator stopped.',
    'It says 103.7. The radio dial in the car was broken at 103.7. You used to tap it twice and call it the emergency channel. I thought you were making it up.',
    'It’s the old mall frequency. They used it for the maintenance radios. They shut it down. You can still hear the automatic doors breathe if you tune between stations.',
  ],
  why: [
    'Because I heard the tape and recognized the room before I recognized my own voice. That’s an ugly way to learn a thing about yourself.',
    'Because everybody else says I’m remembering it wrong. You were there. You get to tell me which part I’m lying about.',
    'Because the voice knew about the cone. The cone was not in any photograph. We buried it under the old fountain. We swore.',
  ],
  mall: [
    'The mall is mostly empty except for a tax lawyer, a church that meets in the old Foot Locker, and a guy selling phone cases from a kiosk that has no power. So, thriving.',
    'You can hear the roof expand when the sun goes down. It sounds like a crowd taking a breath together.',
    'At night the directories light up. Every store name is replaced by a first name. I’ve only checked the directory once. I’m trying to be normal about it.',
  ],
  memory: [
    'The elevator stopped between floors. You made me tell you a joke so you wouldn’t hear the scratching. I told the one about the priest, the horse, and the fax machine. You laughed so hard you peed a little.',
    'You said, ‘If it asks your name, give it mine.’ I thought you were being brave. I think you were making sure it took you first.',
    'We were fourteen. You had that orange coat. I had a Walkman with no batteries. I still have the coat. I don’t know why I kept it.',
  ],
  distrust: [
    'Good. Don’t. I once sold a man a bag of dryer lint because he said he could smell the government. I need witnesses with standards.',
    'Smart. I’m working with one cassette, two coffees, and what may be the afterimage of a pretzel. Skepticism is the only equipment I own.',
    'You always did this. You’d let me build the whole fort and then ask if we had a permit. I hated it. It kept us alive.',
  ],
  comfort: [
    'You can’t fix it by being kind, which is inconvenient because kindness is what you’re good at.',
    'Yeah. I missed you too. There. Horrible. I said it. We can go back to the thing with the cursed mall radio.',
    'Don’t do the voice you use when you’re trying to make me feel like a person. I already am one. I think. Give me a second.',
  ],
  default: [
    'That sounds like something you’d say right before we did something we both agreed was a bad idea.',
    'Hold on. Say that again, but pretend you’re explaining it to a man who once got banned from a Sears for trying to return a dream.',
    'I hear you. I’m not sure I understand yet. Keep going. I’m very good at keeping going.',
    'That’s a real answer. I was hoping for one of those.',
    'Do you remember the smell of that elevator? Wet wool and electrical dust. I can still get there if I close my eyes.',
  ],
}
function pick(a) {
  return a[Math.floor(Math.random() * a.length)]
}
function category(t) {
  const x = t.toLowerCase()
  if (/radio|signal|frequency|station|static|broadcast/.test(x)) return 'signal'
  if (/why|reason|called|need me|me\?/.test(x)) return 'why'
  if (/mall|store|shop|place|building|here/.test(x)) return 'mall'
  if (/remember|memory|elevator|fourteen|14|child|kid|cone|orange coat/.test(x)) return 'memory'
  if (/bullshit|crazy|lie|fake|wrong|proof|believe|real/.test(x)) return 'distrust'
  if (/sorry|miss|love|friend|care|okay|ok|fine/.test(x)) return 'comfort'
  return 'default'
}
function add(who, text) {
  const row = document.createElement('article')
  row.className = 'line ' + (who === 'MILO' ? 'milo' : 'you')
  const name = document.createElement('div')
  name.className = 'who'
  name.textContent = who
  const p = document.createElement('p')
  p.textContent = text
  row.append(name, p)
  transcript.append(row)
  transcript.scrollTop = transcript.scrollHeight
  return row
}
let poseTimer
function pose(index) {
  document.querySelectorAll('.pose').forEach((im, i) => im.classList.toggle('visible', i === index))
}
function animateTalk() {
  clearInterval(poseTimer)
  room.classList.add('talking')
  let frame = 1
  pose(frame)
  poseTimer = setInterval(() => {
    frame = frame === 1 ? 3 : 1
    pose(frame)
  }, 520)
}
function endTalk() {
  clearInterval(poseTimer)
  room.classList.remove('talking')
  pose(2)
  setTimeout(() => pose(0), 1800)
}
function speak(text) {
  if (!voiceOn || !('speechSynthesis' in window)) return
  speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  const v =
    voices.find((v) => v.name === selectedVoice) ||
    voices.find((v) => /^Samantha$|Alex|Daniel|Eddy \(English \(US\)\)/i.test(v.name)) ||
    voices.find((v) => v.lang === 'en-US') ||
    voices.find((v) => v.lang.startsWith('en'))
  if (v) u.voice = v
  u.rate = 0.97
  u.pitch = 0.98
  u.volume = 1
  u.onstart = () => {
    room.classList.add('speaking')
    animateTalk()
  }
  u.onend = u.onerror = () => {
    room.classList.remove('speaking')
    endTalk()
  }
  speechSynthesis.speak(u)
}
function say(text) {
  animateTalk()
  const row = add('MILO', text)
  row.classList.add('typing')
  setTimeout(() => {
    row.classList.remove('typing')
    speak(text)
  }, 420)
}
function respond(text) {
  const c = category(text)
  if (/no|don't|dont|never|not going|can't|cannot/i.test(text)) memory.saidNo = true
  if (c === 'signal') memory.askedSignal = true
  if (/my name is|call me/i.test(text)) memory.gaveName = true
  if (stage === 0) {
    stage = 1
    say(pick(chapters[1].lines))
    return
  }
  if (stage === 1) {
    stage = 2
    const reply = memory.askedSignal ? chapters[2].lines[0] : pick(pools[c])
    say(reply)
    return
  }
  if (stage === 2) {
    stage = 3
    say(
      memory.saidNo
        ? 'There was also a second voice. It said, ‘No.’ I used to think that was you. I might have needed it to be you.'
        : chapters[3].lines[0],
    )
    return
  }
  if (stage === 3) {
    stage = 4
    say(chapters[3].lines[1])
    return
  }
  if (stage === 4) {
    stage = 5
    say(chapters[4].lines[0] + '\n\n' + chapters[4].lines[1])
    return
  }
  if (stage >= 5) {
    if (c === 'memory')
      say(
        'The exact words. I can hear them now. I told myself I forgot so I wouldn’t have to decide whether to forgive you. Which is a very efficient way to be an asshole for twenty-two years.',
      )
    else if (c === 'distrust')
      say(
        'You’re right. I have no proof. I have a recording, a memory, and a vending machine that refunded me in Canadian coins. I’m asking you because the recording knows what you know.',
      )
    else if (c === 'comfort')
      say(
        'We were idiots together before the world got weird. I don’t know if that’s a kind of family, but I have a key to your old apartment I should probably give back.',
      )
    else say(pick(pools[c]))
  }
}
form.addEventListener('submit', (e) => {
  e.preventDefault()
  if (busy) return
  const text = input.value.trim()
  if (!text) return
  busy = true
  add('YOU', text)
  input.value = ''
  setTimeout(() => {
    respond(text)
    busy = false
  }, 380)
})
$('enter').onclick = () => {
  startGroove()
  speechSynthesis?.cancel()
  $('intro').hidden = true
  $('conversation').hidden = false
  room.classList.remove('intro')
  say(chapters[0].lines[0])
  setTimeout(() => say(chapters[0].lines[1]), 2400)
  input.focus()
}
$('audio').onclick = () => {
  voiceOn = !voiceOn
  $('audio').textContent = voiceOn ? 'SOUND ON' : 'SOUND OFF'
  if (!voiceOn) speechSynthesis?.cancel()
  else speechSynthesis?.resume()
}
$('captions').onclick = () => {
  $('captions').textContent = captions ? 'CAPTIONS OFF' : 'CAPTIONS ON'
  captions = !captions
  document.body.classList.toggle('nocaptions', !captions)
}
$('voice').onclick = () => {
  if (!voices.length) {
    speechSynthesis?.getVoices()
    return
  }
  const usable = voices.filter((v) => v.lang.startsWith('en'))
  let i = usable.findIndex((v) => v.name === selectedVoice)
  selectedVoice = usable[(i + 1) % usable.length]?.name || ''
  localStorage.setItem('lastbroadcast-voice', selectedVoice)
  $('voice').textContent = 'VOICE · ' + (usable[(i + 1) % usable.length]?.name || 'DEFAULT').toUpperCase()
  if (stage) speak('You changed my voice. That’s either intimate or extremely rude.')
}
if ('speechSynthesis' in window) {
  voices = speechSynthesis.getVoices()
  speechSynthesis.onvoiceschanged = () => (voices = speechSynthesis.getVoices())
}

let grooveTimer, grooveCtx
function startGroove() {
  if (grooveCtx) return
  try {
    grooveCtx = new AudioContext()
    grooveCtx.resume()
    const out = grooveCtx.createGain()
    out.gain.value = 0.13
    out.connect(grooveCtx.destination)
    let beat = 0
    grooveTimer = setInterval(() => {
      if (!grooveCtx) return
      const t = grooveCtx.currentTime
      const roots = [110, 130.81, 146.83, 123.47]
      const root = roots[Math.floor(beat / 8) % roots.length]
      if (beat % 2 === 0) {
        const f = root * (beat % 8 === 4 ? 1.5 : 1)
        const o = grooveCtx.createOscillator(),
          g = grooveCtx.createGain()
        o.type = 'triangle'
        o.frequency.value = f
        g.gain.setValueAtTime(0.0001, t)
        g.gain.exponentialRampToValueAtTime(0.12, t + 0.012)
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.36)
        o.connect(g).connect(out)
        o.start(t)
        o.stop(t + 0.38)
      }
      if (beat % 4 === 0) {
        ;[2, 3, 4].forEach((n, i) => {
          const o = grooveCtx.createOscillator(),
            g = grooveCtx.createGain()
          o.type = 'sine'
          o.frequency.value = root * 2 ** (n / 12)
          g.gain.setValueAtTime(0.0001, t)
          g.gain.linearRampToValueAtTime(0.027 / (i + 1), t + 0.018)
          g.gain.exponentialRampToValueAtTime(0.0001, t + 0.8)
          o.connect(g).connect(out)
          o.start(t)
          o.stop(t + 0.82)
        })
      }
      if (beat % 4 === 2) {
        const n = grooveCtx.createBufferSource(),
          b = grooveCtx.createBuffer(1, grooveCtx.sampleRate * 0.045, grooveCtx.sampleRate),
          d = b.getChannelData(0)
        for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length)
        n.buffer = b
        const f = grooveCtx.createBiquadFilter(),
          g = grooveCtx.createGain()
        f.type = 'lowpass'
        f.frequency.value = 900
        g.gain.value = 0.025
        n.connect(f).connect(g).connect(out)
        n.start(t)
      }
      beat++
    }, 300)
  } catch {}
}
