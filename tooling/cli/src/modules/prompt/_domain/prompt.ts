import {
  PROMPT_VISIBILITIES,
  type PromptRecord,
  type PromptVisibility,
  type SignedPromptStatement,
} from '../../../deps.ts'
import { wrongUse } from '../../shared/_domain/failure.ts'

export type VerifiedNodePrompt = {
  readonly id: string
  readonly prompt: string
  readonly record: PromptRecord
  readonly statement: SignedPromptStatement
  readonly savedAt: string
}

export function parseVisibilityArg(raw: string | undefined): PromptVisibility {
  if (raw === undefined) return 'private'
  if (!(PROMPT_VISIBILITIES as readonly string[]).includes(raw)) {
    throw wrongUse(`Give --visibility as one of: ${PROMPT_VISIBILITIES.join(', ')}.`)
  }
  return raw as PromptVisibility
}

export function formatPromptCreatedLines(options: {
  readonly id: string
  readonly prompt: string
  readonly record: PromptRecord
  readonly outPath?: string
  readonly nodeOrigin?: string
}): string[] {
  const lines = [
    `Signed prompt ${options.prompt} (visibility: ${options.record.visibility}).`,
    ...(options.record.title ? [`  Title:     ${options.record.title}`] : []),
    `  Statement: ${options.id}`,
    `  Author:    ${options.record.author}`,
    ...(options.record.tags?.length ? [`  Tags:      ${options.record.tags.join(', ')}`] : []),
    ...(options.record.skills?.length ? [`  Skills:    ${options.record.skills.join(', ')}`] : []),
    ...(options.outPath ? [`  Saved:     ${options.outPath}`] : []),
    ...(options.nodeOrigin ? [`  Node:      ${options.nodeOrigin}`] : []),
  ]
  return lines
}

export function formatPromptListLines(origin: string, prompts: readonly VerifiedNodePrompt[]): string[] {
  if (prompts.length === 0) {
    return [`No public venue prompts found on ${origin}.`]
  }
  const lines = [`Found ${prompts.length} ${prompts.length === 1 ? 'prompt' : 'prompts'} on ${origin}:`]
  for (const item of prompts) {
    const title = item.record.title ?? '(untitled)'
    const tags = item.record.tags?.length ? ` [${item.record.tags.join(', ')}]` : ''
    const preview = item.record.text.replace(/\s+/g, ' ').slice(0, 96) + (item.record.text.length > 96 ? '…' : '')
    lines.push(`  ${item.prompt}  ${title}${tags}`)
    lines.push(`    Author: ${item.record.author}`)
    lines.push(`    Text:   ${preview}`)
  }
  return lines
}
