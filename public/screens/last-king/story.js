// A choice gives the next scene, plus any facts that persist in the journal.
const go = (label, id, changes = {}) => ({ label, id, changes })
const hall = () => go('Return to the nave', 'hall')
const page = (art, speaker, text, options, title = '', wide = false) => ({ art, speaker, text, options, title, wide })
const clerk = (text, options) => page('usher', 'Basil  ·  Clerk of Departures', text, options)
const nun = (text, options) => page('vespers', 'Sister Linnet  ·  Keeper of the bell', text, options)
const cook = (text, options) => page('chef', 'Pell  ·  Royal confectioner', text, options)
const banquet = (text, options) => page('feast', 'The high table', text, options, '', true)
const vault = (text, options) => page('child', 'The privy archive', text, options)
const chair = (text, options) => page('throne', 'The vacant seat', text, options, '', true)
const end = (art, n, title, text) => ({
  ...page(
    art,
    'Ending ' + n + ' of IV',
    text,
    [go('Return to the nave', 'rewind'), go('Begin another life', 'new')],
    title,
    art !== 'crown',
  ),
  ending: n,
})
export const stations = [
  { id: 'kitchen', name: 'The kitchens', x: -3.5, z: 4.5 },
  { id: 'belfry', name: 'The belfry', x: 3.5, z: 0 },
  { id: 'archive', name: 'The archive', x: -3.5, z: -6 },
  { id: 'doors', name: 'The high table', x: 0, z: -14.8 },
]
export function journal(s) {
  const notes = []
  if (s.service === 'paid') notes.push('I took the king’s penny. By law I am a servant of the Crown.')
  if (s.service === 'guest') notes.push('I refused the king’s penny. I am the only guest at the funeral.')
  if (s.service === 'clerk') notes.push('Basil entered me in the register as a considerable expense.')
  if (s.law) notes.push('The first fool who makes the court laugh at the king’s expense must take his place.')
  if (s.promise) notes.push('I promised Linnet I would let her hear her brother’s voice again.')
  if (s.pear) notes.push('Pell gave me the king’s supper. There is a little crown on its head.')
  if (s.recipe) notes.push('As a boy the king played the pear. His sister played the knife.')
  if (s.toy) notes.push('A wooden fool bows twice when you pull its string. There is a letter inside.')
  if (s.letter) notes.push('The last joke is signed by the king himself. He wanted his sister to deliver it.')
  if (s.sister) notes.push('Linnet is the king’s sister. She has been waiting to finish their play.')
  if (s.forged) notes.push('I put my own name on the king’s joke.')
  if (s.dinner) notes.push('The doors have closed. The court is waiting for an answer.')
  return notes
}
export function scene(id, s) {
  switch (id) {
    case 'gate':
      return page(
        'gate',
        'The city of Veyr  ·  Year 303 of mourning',
        'The invitation found you three days after your own funeral. It was addressed to the only person in the city still in possession of a face.',
        [go('Break the seal', 'seal')],
        'The summons',
        true,
      )
    case 'seal':
      return page(
        'gate',
        'By order of His Late Majesty',
        '“Your presence is requested at the end of my funeral. Come as you are. If you have already been buried, please accept my apologies for the short notice.”',
        [go('Follow the mourners', 'procession')],
        '',
        true,
      )
    case 'procession':
      return page(
        'line',
        'The ninth procession',
        'The bishop wears bells. So does the man who sweeps up after the horses. One by one they file past an open coffin and bow to a dent in the satin.',
        [go('Look inside the coffin', 'coffin'), go('Present your invitation', 'register')],
        '',
        true,
      )
    case 'coffin':
      return page(
        'line',
        'A small irregularity',
        'There is a receipt under the pillow. One body, returned in good order. The signature at the bottom is yours.',
        [go('Take the receipt to the clerk', 'register', { receipt: true })],
        '',
        true,
      )
    case 'register':
      return clerk(
        '“Name? Oh, never mind. You’re the one with the mouth.”\n\nHe turns a ledger toward you. Every name on the page is written in the same careful hand.',
        [
          go('“How long has he been dead?”', 'years'),
          ...(s.receipt ? [go('“Why did I sign for a body?”', 'body')] : []),
          go('“How long does a king reign?”', 'penny'),
        ],
      )
    case 'body':
      return clerk(
        '“We had to borrow yours to get the invitation through. The post is very strict about the living.” He smooths a crease in your sleeve. “There. Practically as you left it.”',
        [go('Look at his ledger', 'years')],
      )
    case 'years':
      return clerk(
        '“Three hundred and three years on Friday. We ordered a cake for the centenary. It has become a place of worship.”\n\nHe waits for you to stop smiling.',
        [go('“What happens if I laugh?”', 'rule')],
      )
    case 'rule':
      return clerk(
        '“Nothing at all. The difficulty is making everybody else laugh. The first fool who makes this court laugh at His Majesty’s expense must take his place.”',
        [go('“And how long does the next king reign?”', 'penny', { law: true })],
      )
    case 'penny':
      return clerk(
        '“Until someone else is funny.”\n\nHe offers you a brass penny. “A day’s wages. Everyone on the payroll wears a mask. You may collect yours after supper.”',
        [
          go('Take the penny.', 'admit', { service: 'paid' }),
          go('“I was invited. I’m a guest.”', 'admit', { service: 'guest' }),
          go('“Put me down as an expense.”', 'admit', { service: 'clerk' }),
        ],
      )
    case 'admit':
      return clerk(
        {
          paid: 'He bites the penny before handing it over. “For your protection.”',
          guest: '“A guest.” He tastes the word. “I’ll have to draw a new column.”',
          clerk: 'He rules a red line beneath the words HORSE FEED and enters your name.',
        }[s.service] + '\n\n“The supper doors are at the far end. There’s time to look around. There always is.”',
        [go('Enter the nave', 'hall')],
      )
    case 'kitchen':
      return cook(
        s.pear
          ? '“Has he travelled well?” Pell examines the fruit for bruises.'
          : '“His Majesty likes his pears poached in claret, with a little cinnamon. His Majesty also likes to be asked if he would prefer an apple. He never would.”',
        [
          ...(!s.recipe ? [go('“Why is it wearing a crown?”', 'play')] : []),
          ...(!s.pear ? [go('Offer to carry the dish.', 'carry')] : []),
          hall(),
        ],
      )
    case 'play':
      return cook(
        '“The prince and his little sister had a theatre made of a bedsheet. She played the knife. He played a pear who had been told he was the king.”\n\n“Best thing he ever did.”',
        [go('“How did it end?”', 'knife', { recipe: true })],
      )
    case 'knife':
      return cook(
        '“The knife asked him what he wanted to be when he grew up. I never heard the answer. My father always sent me out to fetch the cream.”',
        [...(!s.pear ? [go('“I’ll carry the dish.”', 'carry')] : []), hall()],
      )
    case 'carry':
      return cook(
        s.service === 'paid'
          ? '“Kitchen staff at last.” He ties a napkin round your arm and hands you the plate.'
          : '“Hold him by the bottom. You can’t imagine the paperwork if his head comes off.”',
        [go('Take the crowned pear.', 'hall', { pear: true })],
      )
    case 'belfry':
      return nun(
        s.sister
          ? '“I have tried to remember the sound of him laughing. These days I can only remember the sound of the room.”'
          : '“Please don’t touch the bell. It has only one note left. I’ve been saving it for the end.”',
        [
          ...(!s.law ? [go('“What will end the funeral?”', 'toll')] : []),
          ...(!s.promise ? [go('“Who are you waiting for?”', 'waiting')] : []),
          ...((s.recipe || s.letter) && !s.sister ? [go('“Were you the knife?”', 'sister')] : []),
          hall(),
        ],
      )
    case 'toll':
      return nun(
        '“The first fool who makes us laugh at the king’s expense will succeed him. We all thought it would take an afternoon.”\n\nShe rubs a bright spot on the bronze with her thumb.',
        [
          go('“Who are you waiting for?”', 'waiting', { law: true }),
          go('Leave the bell alone.', 'hall', { law: true }),
        ],
      )
    case 'waiting':
      return nun(
        '“My brother. He went into that room wearing a paper crown. When he came out, it was gold. Nobody would let me speak to him again.”',
        [go('“If I find his words, I’ll bring them to you.”', 'belfry', { promise: true }), hall()],
      )
    case 'sister':
      return nun(
        'She looks over your shoulder. For a second she is a little girl hiding behind a bedsheet.\n\n“Tell me you found his last line. I’ve been holding my cue for three hundred years.”',
        [go('Ask her to join you at supper.', 'hall', { sister: true, promise: true })],
      )
    case 'archive':
      return vault(
        s.letter
          ? 'The seal lies in pieces beside the little theatre.'
          : s.toy
            ? 'The fool waits in the posture of a man looking for a lost button.'
            : 'A thousand porcelain faces line the shelves. One shelf is empty. The brass plate beneath it bears your name. On the desk, a little wooden fool has a string in his back.',
        [
          ...(!s.toy ? [go('Pull the string.', 'bow')] : []),
          ...(s.toy && !s.letter ? [go('Open the letter.', 'letter')] : []),
          ...(!s.receipt ? [go('Read the register of faces.', 'faces')] : []),
          hall(),
        ],
      )
    case 'faces':
      return vault(
        'Every mask was issued on the same day. Cause of death, in every case, is given as “continued employment.” Your row has a date, but no signature.',
        [go('Close the book.', 'archive', { receipt: true })],
      )
    case 'bow':
      return vault(
        'The fool bows once to the room. Then he turns around and bows very gravely to his own backside. A folded scrap slips out of his coat.',
        [go('Unfold the scrap.', 'letter', { toy: true }), go('Put it back.', 'hall', { toy: true })],
      )
    case 'letter':
      return vault(
        '“Linnet, I was frightened you would laugh if I told you I didn’t want to be king. That was stupid of me. Making you laugh was the one thing I was good at.”',
        [go('Turn the page.', 'signature')],
      )
    case 'signature':
      return vault(
        '“One last performance. You ask the question. I’ve written the answer on the back. Make sure they know who wrote it.”\n\nThe ink is still wet beneath his name.',
        [
          go('Keep the signature intact.', 'hall', { letter: true, toy: true }),
          go('Sign your own name over his.', 'hall', { letter: true, toy: true, forged: true }),
        ],
      )
    case 'doors':
      return page(
        'line',
        'The supper doors',
        'A man in a fool’s cap takes your coat. Behind him, a second man waits to take your place. Once you enter, the doors will close.',
        [go('Take your seat.', 'feast', { dinner: true }), go('Stay in the nave.', 'hall')],
        '',
        true,
      )
    case 'feast':
      return banquet(
        'Somebody drops a spoon. Every face turns toward you. A woman at your elbow whispers, “Good God. You’ve come as yourself.”',
        [
          ...(s.pear ? [go('Set the crowned pear before them.', 'serve')] : []),
          go('“I thought this was a funeral.”', 'toast'),
          ...(s.service === 'guest' ? [go('Ask for your coat.', 'leave')] : []),
          ...(s.service === 'paid' ? [go('Collect the mask you were promised.', 'mask')] : []),
        ],
      )
    case 'toast':
      return banquet(
        '“It is.” The bishop rises. “And by ancient custom, the last arrival says a few words about the deceased.”\n\n“Only an unmasked mouth may speak for the dead.” Under the table, somebody takes your hand.',
        [
          ...(s.pear ? [go('Present the king’s supper.', 'serve')] : []),
          go('“He’d have loved this. He was very fond of being late.”', 'laugh'),
          go('Say nothing.', 'silence'),
          ...(s.service === 'clerk' ? [go('Ask Basil to read the latest expense.', 'expense')] : []),
        ],
      )
    case 'expense':
      return banquet(
        '“Two sacks of oats. One bale of hay. One human being, condition fair.” A snort escapes the bishop. It travels round the table like a lit fuse.',
        [go('Follow the laughter.', 'laugh')],
      )
    case 'serve':
      return banquet(
        'You turn the pear to face its subjects. The bishop bows. So does the woman beside him. A hundred people wait for a piece of fruit to speak.',
        [
          ...(s.sister ? [go('Give Linnet her cue.', 'cue')] : []),
          go('Bite off the crown.', 'laugh'),
          go('Leave the pear in charge.', 'silence'),
        ],
      )
    case 'cue':
      return banquet(
        '“Your Majesty,” says Linnet, in a voice that has not aged a day. “What would you like to be when you grow up?”',
        [
          ...(s.letter ? [go('Read the answer on the back.', 'answer')] : []),
          go('“An apple.”', 'laugh'),
          go('Let the question hang.', 'silence'),
        ],
      )
    case 'answer':
      return banquet(
        '“Left on the tree a little longer.”\n\nLinnet lets out a small, startled laugh. Tears run down the inside of her mask. Then the whole room breaks open.',
        [go('Give the bishop the signed page.', 'verdict'), go('Take a bow yourself.', 'laugh')],
      )
    case 'verdict':
      return chair(
        s.forged
          ? 'The bishop holds up your signature. “The author, by his own admission.” Linnet lets go of your hand.'
          : '“The author succeeds the king,” says the bishop. He reads the signature again. “Oh.”\n\nFor the first time in three centuries, the king has succeeded himself.',
        [s.forged ? go('Approach the throne.', 'laugh') : go('Let Linnet ring the bell.', 'free')],
      )
    case 'laugh':
      return chair(
        'The laughter is real. It is the most beautiful thing you have ever heard. Then the knives begin tapping on the table. A crown is lowered toward your head.',
        [go('Accept the crown.', 'king'), go('Ask for a mask instead.', 'mask')],
      )
    case 'silence':
      return chair(
        'Nobody laughs. The bishop sits. Outside, another night begins. The clerk has laid two things on your chair. A porcelain face and a stamped envelope.',
        [go('Put on the face.', 'mask'), go('Read the address.', 'leave')],
      )
    case 'leave':
      return page(
        'gate',
        'The return address',
        'The envelope is addressed to you, three days after your funeral. The clerk holds out his stamp. “I can give you another go, if you like.”',
        [go('Send the invitation.', 'loop'), go('Stay and take a mask.', 'mask')],
        '',
        true,
      )
    case 'free':
      return end(
        'dawn',
        'I',
        'A little longer',
        'The bell gives up its last note. Outside, people are trying out their faces in the morning light. Linnet plants a pip from the pear in the churchyard. You stay to see what grows.',
      )
    case 'king':
      return end(
        'crown',
        'II',
        'Long live the king',
        'The crown fits perfectly. A child at the foot of the steps asks how long you’ll be here. You tell her it should only take an afternoon.',
      )
    case 'mask':
      return end(
        'line',
        'III',
        'Permanent staff',
        'The porcelain is warm. You take your place between a bishop and a man with a broom. Someone drops a spoon. You turn with the others.',
      )
    case 'loop':
      return end(
        'gate',
        'IV',
        'Return to sender',
        'The invitation finds you three days after your own funeral. This time you recognise the handwriting.',
      )
    default:
      throw Error('Unknown scene ' + id)
  }
}
