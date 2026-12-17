import { publicIdea } from '../../../../../../packages/scape-core/src/modules/package/_domain/ideas.ts'
import { pack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'

export const origin = 'Open the eye when the room goes quiet.'
export const response = 'What if it opens a page of a book?'
export const poem = 'When the last word left the room,\nthe paper opened its eye.'

export async function writtenReply(idea: string, text: string) {
  if (!text.trim()) throw Error('Write a line for the page.')
  if (!idea.trim()) throw Error('Give the reply an idea.')
  const parent = await publicIdea({ text: origin })
  const answer = await publicIdea({ text: idea, parents: [parent.id] })
  const files = new Map([
    ['book.txt', new TextEncoder().encode(text)],
    [parent.path, parent.bytes],
    [answer.path, answer.bytes],
  ])
  const book = await pack(files)
  return { ...book, idea: answer.id }
}
