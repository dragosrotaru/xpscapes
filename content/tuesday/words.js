const dialogue = [
  [17, 18.4, 'BEEP.   BEEP.   BEEP.'],
  [31, 32, 'You done?'],
  [32.5, 33.7, 'With what?', 1],
  [34, 35.5, 'Canada.'],
  [53, 54.3, 'You can’t take that.', 1],
  [54.4, 55, 'Why?'],
  [55, 56, 'Because it’s mine.', 1],
  [56, 57, 'How’d you get it?'],
  [57, 58, 'My grandma gave it to me.', 1],
  [58, 59, 'So it was hers.'],
  [59, 59.6, 'Yes.', 1],
  [59.6, 60.6, 'Then she gave it to you.'],
  [60.6, 61, 'Yes.', 1],
  [61, 62, 'And now I have it.'],
  [62, 63.4, 'That’s not how that works.', 1],
  [64, 66.5, 'Hey! You’re standing in my subconscious, wearing clothes I put on you.', 1],
  [66.5, 68, 'If anybody owns anybody here, I own you.', 1],
  [69, 70.7, 'You think that’s what this is?'],
  [71, 72.3, 'My dream?', 1],
  [75, 75.7, 'Yeah.'],
  [76, 76.6, 'What?', 1],
  [76.7, 77.4, 'Nothing.'],
  [77.5, 78.6, 'No. What?', 1],
  [81, 82, 'You seem pretty sure.'],
  [82, 83, 'I’m asleep.', 1],
  [83, 84, 'Where.'],
  [84, 84.6, 'What?', 1],
  [85, 86, 'Could be my dream.'],
  [86.2, 88.3, 'No way. This is all me. You’re literally made out of me.', 1],
  [89, 90, 'Gross.'],
  [98, 98.8, 'BEEP.'],
  [105, 106, 'Careful.', 1],
  [106, 107, 'With what?'],
  [123, 124, 'Don’t.', 1],
  [124, 125.6, 'I didn’t say anything.'],
  [129, 130.5, 'I know this part.', 1],
  [130.5, 132, 'I don’t know this part.', 1],
  [138, 139.4, 'BEEEEEEEEP.'],
  [140, 140.6, 'beep.'],
  [158, 159.7, 'This yours too?'],
  [161, 162, 'Don’t.', 1],
  [164, 165, 'Don’t what?'],
  [165.2, 166.8, 'Don’t go down there.', 1],
  [168, 169.7, 'Then you go.'],
  [177, 179.7, 'Down is a word I brought with me that doesn’t fit through.', 1],
  [180, 182, 'I descend four of my grandmother.', 1],
  [182, 184.8, 'Then a length of the sound my mom’s ring makes against a wine glass.', 1],
  [189, 190.7, 'See you Thursday.'],
  [191, 191.6, 'BEEP.'],
]
const words = document.querySelector('#words')
export function subtitles(b) {
  const d = dialogue.find(([a, z]) => b >= a && b < z)
  words.textContent = d?.[2] ?? ''
  words.className = d?.[3] ? 'mara' : ''
}

export function speech(bar) {
  const cue = dialogue.find(([start, end, line, mara]) => !mara && bar >= start && bar < end && !/be+p/i.test(line))
  return cue ? bar - cue[0] : -1
}
