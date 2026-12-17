import { callTool, tools, validate, type Story } from '../_domain/tools.ts'

type Tool = (typeof tools)[number] & {
  annotations: { readOnlyHint: boolean; untrustedContentHint: boolean }
  execute: (args?: unknown, client?: { signal?: AbortSignal }) => Promise<Story | string>
}
export type Registry = {
  registerTool: (tool: Tool, options: { signal: AbortSignal }) => Promise<void> | void
}

export function webMCP(page: unknown = globalThis.document): Registry | undefined {
  const context = (page as { modelContext?: Registry } | undefined)?.modelContext
  return typeof context?.registerTool === 'function' ? context : undefined
}

// Only an explicit opt-in supplies a snapshot. No callback can commit a proposal.
export async function registerDraftTools(
  context: Registry,
  shared: Story | undefined,
  propose: (draft: Story) => void,
  session: AbortController,
) {
  const { signal } = session
  signal.throwIfAborted()
  let draft = shared && validate(shared)
  let ready = false
  try {
    await Promise.all(
      tools.map(async (tool) => {
        const read = tool.name === 'scape_read'
        await context.registerTool(
          {
            ...tool,
            description:
              read && !shared ? 'Reading is disabled. Start a separate draft with scape_create.' : tool.description,
            annotations: { readOnlyHint: read, untrustedContentHint: read },
            async execute(args = {}, client) {
              signal.throwIfAborted()
              client?.signal?.throwIfAborted()
              if (!ready) throw Error('The tools are not ready yet.')
              if (read && !shared) throw Error('No permission to read the story.')
              if (!draft && tool.name !== 'scape_create') throw Error('Start a draft with scape_create.')
              const next = draft ? callTool(draft, tool.name, args) : validate(args)
              if (read) return next
              draft = next
              propose(validate(next))
              return 'Draft ready for review.'
            },
          },
          { signal },
        )
      }),
    )
    signal.throwIfAborted()
    ready = true
  } catch (error) {
    session.abort()
    throw error
  }
}
